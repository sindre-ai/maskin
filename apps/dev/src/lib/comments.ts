import type { Database, Transaction } from '@maskin/db'
import {
	events,
	actors,
	forYouWithdrawals,
	subscriptions,
	workspaceMembers,
} from '@maskin/db/schema'
import type { CommentDecision } from '@maskin/shared'
import { and, eq, inArray, lt, sql } from 'drizzle-orm'
import { mirrorCommentIntoChat } from '../services/object-chat-sync'
import { recordCardWithNoAnswer } from './decision-record'
import { recordEventReturning } from './events/record-event'

export interface PostCommentInput {
	workspaceId: string
	actorId: string
	entityId: string
	entityType?: string
	content: string
	mentions?: string[]
	parentEventId?: number
	attachmentFileIds?: string[]
	metadata?: unknown
	/**
	 * Structured decision block (see `commentDecisionSchema`). Validated by the
	 * caller before it gets here; stored alongside the body so the For You feed
	 * can render its options as real buttons.
	 */
	decision?: CommentDecision
	attention?: number
	/**
	 * The session the author was running when it posted, from X-Maskin-Session-Id.
	 * A claim, not proof: CommentDispatcher checks it against the author before it
	 * links a session started by an @mention. Stored under its own key (not in the
	 * client-supplied metadata) so a request body cannot write it. Leave unset for
	 * the helper-return comment, which must not wake a session that has a link.
	 */
	authorSessionId?: string
	/**
	 * Fingerprint of the email an approval card showed when a person answered it (see
	 * `providers/gmail/approval-hash.ts`). Set by the server for a person's reply, never
	 * taken from the request body.
	 */
	approvedSendHash?: string
	/**
	 * The pending YouTube action this card asks about (see `lib/youtube/actions.ts`). Set only by
	 * the server when it draws a card from a stored action, never taken from a request body, so
	 * an agent cannot post a card that a person's tap would approve. The card stands on its own
	 * for as long as the action lives, so it does not retire the author's other cards.
	 */
	youtubeActionId?: string
	/** The hash of the request the card showed, so a tap is checked against what the person saw. */
	youtubePayloadHash?: string
	/**
	 * Marks the card as the gate card of one held call (see `lib/pilot-hold.ts`). Set only by the
	 * server, never taken from a request body. Each held call has its own card, so this card does
	 * not retire the author's other cards and later cards do not retire it.
	 */
	flowGateCard?: boolean
}

export interface PostCommentResult {
	comment: typeof events.$inferSelect
	/**
	 * Mention ids from the request that matched no member of the workspace. Callers
	 * surface these back to the client — an agent posting over MCP typically
	 * transcribed a UUID out of its system prompt and fumbled a character, and
	 * silently dropping the mention means the human it was trying to reach is
	 * never notified.
	 */
	unresolvedMentions: string[]
}

const SUPERSEDED_CARD_REASON = 'Replaced by a newer card from the same author'

/**
 * Retires the agent's earlier decision cards on the same object, the same way a withdrawal does,
 * so a new card replaces the old one instead of sitting next to it. Cards by other authors or on
 * other objects are untouched, and a card with `drafts` is still one card. A person's cards are
 * never retired this way.
 */
async function withdrawSupersededCards(
	tx: Transaction,
	input: { workspaceId: string; actorId: string; entityId: string; newCommentId: number },
): Promise<number[]> {
	const earlier = await tx
		.select({ id: events.id })
		.from(events)
		.innerJoin(actors, eq(actors.id, events.actorId))
		.where(
			and(
				eq(events.workspaceId, input.workspaceId),
				eq(events.actorId, input.actorId),
				eq(events.action, 'commented'),
				eq(events.entityType, 'object'),
				eq(events.entityId, input.entityId),
				lt(events.id, input.newCommentId),
				eq(actors.type, 'agent'),
				sql`${events.data}->'decision' IS NOT NULL`,
				// A card drawn from a held YouTube action lives as long as the action does.
				sql`${events.data}->'youtube_action_id' IS NULL`,
				// So does the card of a held call: one card per call, each stays until it is answered.
				sql`${events.data}->'flow_gate_card' IS NULL`,
			),
		)
	if (earlier.length === 0) return []
	const withdrawn = await tx
		.insert(forYouWithdrawals)
		.values(
			earlier.map((row) => ({
				sourceCommentId: row.id,
				workspaceId: input.workspaceId,
				withdrawnBy: input.actorId,
				reason: SUPERSEDED_CARD_REASON,
			})),
		)
		// An earlier card that was already withdrawn keeps its first reason.
		.onConflictDoNothing()
		.returning({ id: forYouWithdrawals.sourceCommentId })
	return withdrawn.map((row) => Number(row.id))
}

/**
 * The caller's own comment metadata without a `via` key. The tool mark is set by the server on the
 * event itself (see request-via.ts); a `via` sent inside metadata would sit next to the real one
 * and an agent reading the comment could take it for the real mark.
 */
export function stripViaFromCommentMetadata(metadata: unknown): unknown {
	if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return metadata
	const { via: _via, ...rest } = metadata as Record<string, unknown>
	return rest
}

/**
 * Core comment-creation logic: insert the `commented` event and auto-subscribe
 * the commenter + mentions. Shared by `POST /api/events` and any backend code
 * that needs to post a comment programmatically.
 *
 * Does NOT create notifications or spawn agent sessions — the `comment_posted`
 * subscriber in `trigger-runner.ts` (`CommentDispatcher`) is the single code
 * path that owns comment→dispatch and reads the `commented` event off the
 * `PgNotifyBridge` after this transaction commits.
 */
export async function postComment(
	db: Database | Transaction,
	input: PostCommentInput,
): Promise<PostCommentResult> {
	const entityType = input.entityType ?? 'object'

	let supersededCardIds: number[] = []
	const result = await db.transaction(async (tx) => {
		const comment = await recordEventReturning(tx, {
			workspaceId: input.workspaceId,
			actorId: input.actorId,
			action: 'commented',
			entityType,
			entityId: input.entityId,
			data: {
				content: input.content,
				mentions: input.mentions,
				parentEventId: input.parentEventId,
				attachmentFileIds: input.attachmentFileIds,
				metadata: stripViaFromCommentMetadata(input.metadata),
				decision: input.decision,
				attention: input.attention,
				...(input.authorSessionId ? { authorSessionId: input.authorSessionId } : {}),
				...(input.approvedSendHash ? { approved_send_hash: input.approvedSendHash } : {}),
				...(input.youtubeActionId ? { youtube_action_id: input.youtubeActionId } : {}),
				...(input.youtubePayloadHash ? { youtube_payload_hash: input.youtubePayloadHash } : {}),
				...(input.flowGateCard ? { flow_gate_card: true } : {}),
			},
		})

		if (
			input.decision &&
			entityType === 'object' &&
			!input.youtubeActionId &&
			!input.flowGateCard
		) {
			supersededCardIds = await withdrawSupersededCards(tx, {
				workspaceId: input.workspaceId,
				actorId: input.actorId,
				entityId: input.entityId,
				newCommentId: Number(comment.id),
			})
		}

		// Mention ids come straight off the request body, so they can reference
		// actors that never existed, were deleted since the client rendered the
		// composer, or belong to another workspace. Resolve them against this
		// workspace's members here so callers can surface unresolved ids back to
		// the client, so the auto-subscribe below never tries to insert an unknown
		// id into `subscriptions.actor_id` (which would violate its FK and abort
		// the whole comment), and so an actor from another workspace is never
		// subscribed to this object.
		let existingMentionedIds: string[] = []
		let unresolvedMentions: string[] = []

		if (input.mentions?.length) {
			const mentionedActors = await tx
				.select({ id: workspaceMembers.actorId })
				.from(workspaceMembers)
				.where(
					and(
						eq(workspaceMembers.workspaceId, input.workspaceId),
						inArray(workspaceMembers.actorId, input.mentions),
					),
				)

			existingMentionedIds = mentionedActors.map((a) => a.id)
			const existingSet = new Set(existingMentionedIds)
			unresolvedMentions = Array.from(new Set(input.mentions)).filter((id) => !existingSet.has(id))
		}

		// Auto-subscribe the commenter — anyone who comments on an entity starts
		// watching it for future activity (Slack-channel-style). On conflict we
		// keep the existing source so author/manual subscriptions are never
		// downgraded to 'commenter'.
		await tx
			.insert(subscriptions)
			.values({
				workspaceId: input.workspaceId,
				actorId: input.actorId,
				entityType,
				entityId: input.entityId,
				source: 'commenter',
			})
			.onConflictDoNothing({
				target: [subscriptions.actorId, subscriptions.entityType, subscriptions.entityId],
			})

		// Auto-subscribe @-mentioned actors so the comment reaches their For You
		// page even if they weren't already subscribed.
		if (existingMentionedIds.length > 0) {
			const uniqueMentioned = Array.from(new Set(existingMentionedIds)).filter(
				(id) => id !== input.actorId,
			)
			if (uniqueMentioned.length > 0) {
				await tx
					.insert(subscriptions)
					.values(
						uniqueMentioned.map((mentionedActorId) => ({
							workspaceId: input.workspaceId,
							actorId: mentionedActorId,
							entityType,
							entityId: input.entityId,
							source: 'mentioned' as const,
						})),
					)
					.onConflictDoNothing({
						target: [subscriptions.actorId, subscriptions.entityType, subscriptions.entityId],
					})
			}
		}

		if (entityType === 'object') {
			await mirrorCommentIntoChat(tx, {
				id: comment.id,
				actorId: comment.actorId,
				createdAt: comment.createdAt,
				data: comment.data,
				workspaceId: input.workspaceId,
				entityId: input.entityId,
			})
		}

		return { comment, unresolvedMentions }
	})

	// A card an agent replaced with a newer one ended with no answer (unless it already has a
	// record). Written after the comment has committed, and it never fails the comment.
	for (const commentId of supersededCardIds) {
		await recordCardWithNoAnswer(db as Database, {
			workspaceId: input.workspaceId,
			commentId,
			reason: 'withdrawn',
			deciderId: input.actorId,
			deciderType: 'agent',
		})
	}
	return result
}
