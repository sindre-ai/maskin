import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	actors,
	conversationParticipants,
	conversations,
	installedLoops,
	messageReactions,
	messageThreadReads,
	messages,
	objects,
	sessions,
	workspaceMembers,
} from '@maskin/db/schema'
import {
	DIRECT_CHAT_MAX_PARTICIPANTS,
	type MessageLinkPreview,
	type MessageQuestion,
	type MessageQuestionAnswered,
	addConversationParticipantsSchema,
	addReactionSchema,
	answerQuestionCardSchema,
	conversationListQuerySchema,
	createConversationSchema,
	editMessageSchema,
	markThreadReadSchema,
	messageLinkPreviewSchema,
	messageQuerySchema,
	normalizeTags,
	postMessageSchema,
	removeReactionQuerySchema,
	setLinkPreviewRemovedSchema,
	stripServerOwnedMetadata,
	teamKeyOfTags,
	threadListQuerySchema,
	updateConversationParticipantStateSchema,
	updateConversationSchema,
} from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import {
	type SQL,
	and,
	desc,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	lt,
	ne,
	not,
	or,
	sql,
} from 'drizzle-orm'
import { actorTagsSql } from '../lib/actor-tags-sql'
import {
	resolveChatTagClient,
	trackMessageEditedWithTags,
	trackMessageSentTagged,
} from '../lib/analytics/chat-tag-events'
import { CLIENT_SOURCE_HEADER } from '../lib/analytics/knowledge-events'
import {
	maybeTrackOnboardingChorePicked,
	maybeTrackOnboardingJobStarted,
	maybeTrackOnboardingSecondMessage,
} from '../lib/analytics/onboarding-events'
import { trackIntroReply, trackWelcomeReply } from '../lib/analytics/onboarding-funnel'
import { linkFilesToConversation } from '../lib/conversation-file-links'
import { createApiError, formatZodError } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { refuseRawSecret } from '../lib/integrations/raw-secret-backstop'
import { saveLinkPreviews } from '../lib/link-preview/save-previews'
import { evictListReadsFor } from '../lib/list-read-cache'
import { logger } from '../lib/logger'
import {
	conversationDetailResponseSchema,
	conversationListItemResponseSchema,
	conversationParticipantResponseSchema,
	conversationParticipantStateResponseSchema,
	errorSchema,
	idParamSchema,
	messageResponseSchema,
	messageWithSpawnedSessionsSchema,
	postMessageResponseSchema,
	spawnedSessionResponseSchema,
	threadListItemSchema,
	workspaceIdHeader,
} from '../lib/openapi-schemas'
import { type AfterCommit, ownerDbFor, runAfterCommit } from '../lib/request-scope'
import { withViaMetadata } from '../lib/request-via'
import { serialize } from '../lib/serialize'
import { serializeMessage } from '../lib/serialize-message'
import { forgetConversationParticipants } from '../lib/session-frame-cache'
import { assertSessionModelAllowed } from '../lib/session-model'
import { findUnknownActorIds } from '../lib/unknown-actor-ids'
import { assertWorkspaceWriterRole, getWorkspaceRole } from '../lib/workspace-auth'
import {
	type ChatErrorReason,
	loadChatsWithOpenAsk,
	loadLastPersonMessageIds,
	readFailedTurn,
} from '../services/chat-attention'
import { wakeAgentFromCard } from '../services/chat-card-wake'
import { loadLatestSnippets, loadWorkingByConversation } from '../services/chat-list-rows'
import { visibleInDefaultListCondition } from '../services/chat-list-visibility'
import { reportChatReply } from '../services/chat-reply-tracking'
import { shareEditNote, shareReplyDigest } from '../services/chat-session-context'
import {
	attachedFileIds,
	insertConversationMessage,
	mirrorAsObjectComment,
} from '../services/conversation-messages'
import { evaluateAndRespond } from '../services/conversation-responder'
import { maybeGenerateConversationTitle } from '../services/conversation-titler'
import {
	directChatTitleForViewer,
	ensureHumanDirectChats,
	findOrCreateDirectChat,
} from '../services/direct-chat'
import { loadReactionsByMessage } from '../services/message-reactions'
import {
	listCallerThreadRootIds,
	loadThreadSummaries,
	loadUnreadThreadReplyCounts,
} from '../services/message-threads'
import { importObjectComments } from '../services/object-chat-sync'
import type { SessionManager } from '../services/session-manager'
import {
	anchorSpawnedSessionsToMessage,
	loadPendingSpawnedSessions,
	loadSpawnedSessionsByMessage,
} from '../services/spawned-sessions'
import { wakeCustomerSuccessHook } from '../services/support-chat-wake'
import {
	isSupportRelayActor,
	loadSupportChatSides,
	supportChatSide,
} from '../services/support-relay'
import {
	type RoutedThreadReply,
	routeThreadReplyToSubSession,
} from '../services/thread-reply-routing'
import { resolveReplyThreadRootId, resolveTurnMessageId } from '../services/turn-origin'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		sessionManager: SessionManager
		storageProvider: StorageProvider
		maskinSessionId?: string
		workspaceRole?: string
		/** The owner connection and the after-commit queue when the request runs on the runtime login; see lib/request-scope.ts. */
		systemDb?: Database
		afterCommit?: AfterCommit
	}
}

const app = new OpenAPIHono<Env>({
	defaultHook: (result, c) => {
		if (!result.success) {
			return c.json(
				createApiError(
					'VALIDATION_ERROR',
					'Request validation failed',
					formatZodError(result.error),
				),
				400,
			)
		}
		return undefined
	},
})

type ParticipantRow = {
	conversationId: string
	actorId: string
	actorName: string
	actorType: string
	joinedAt: Date | null
	addedBy: string | null
}

/**
 * True while the caller has the chat on Later: they set it, and no message has arrived since.
 * Reads the caller's own participant row (the joined one), so another person's mark is never seen.
 */
const laterActive = sql`(${conversationParticipants.laterAt} IS NOT NULL AND ${conversationParticipants.laterAt} >= ${conversations.lastMessageAt})`

/**
 * True while the chat holds a message from someone else after the caller's read mark. Table names
 * (not Drizzle column refs) inside the correlated subquery: interpolating column objects renders
 * unqualified and silently binds to the inner `messages` alias for names both tables share (see
 * known-pitfalls.md's correlated-subquery entry). Reads the caller's own participant row, so it
 * only works in a query that joins conversation_participants for the caller.
 */
const hasUnreadFor = (callerId: string) => sql`EXISTS (
	SELECT 1 FROM messages m
	WHERE m.conversation_id = conversations.id
		AND m.actor_id != ${callerId}
		AND m.id > COALESCE(conversation_participants.last_read_message_id, 0)
)`

async function loadParticipantsByConversation(
	db: Database,
	conversationIds: string[],
): Promise<Map<string, ParticipantRow[]>> {
	if (conversationIds.length === 0) return new Map()
	const rows = await db
		.select({
			conversationId: conversationParticipants.conversationId,
			actorId: actors.id,
			actorName: actors.name,
			actorType: actors.type,
			joinedAt: conversationParticipants.joinedAt,
			addedBy: conversationParticipants.addedBy,
		})
		.from(conversationParticipants)
		.innerJoin(actors, eq(actors.id, conversationParticipants.actorId))
		.where(
			and(
				inArray(conversationParticipants.conversationId, conversationIds),
				isNull(conversationParticipants.leftAt),
			),
		)

	const byConversation = new Map<string, ParticipantRow[]>()
	for (const row of rows) {
		const list = byConversation.get(row.conversationId) ?? []
		list.push(row)
		byConversation.set(row.conversationId, list)
	}
	return byConversation
}

/** Batch version of isWorkspaceMember (workspace-auth.ts) for validating many actor ids at once. */
async function loadWorkspaceMemberIds(
	db: Database,
	workspaceId: string,
	actorIds: string[],
): Promise<Set<string>> {
	if (actorIds.length === 0) return new Set()
	const rows = await db
		.select({ actorId: workspaceMembers.actorId })
		.from(workspaceMembers)
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				inArray(workspaceMembers.actorId, actorIds),
			),
		)
	return new Set(rows.map((r) => r.actorId))
}

/**
 * Error body for actor ids that are not workspace members. An id that matches
 * no actor is named as unknown (a typo), apart from a real actor outside the
 * workspace, so a bad id is not mistaken for a broken account. Pass the owner
 * connection (systemDb) when there is one: on the runtime login the request's
 * own db cannot see an actor of another workspace, and this reads existence only.
 */
async function notMemberError(
	db: Database,
	invalid: string[],
	field: string,
	notMemberMessage: string,
) {
	const unknown = await findUnknownActorIds(db, invalid)
	const unknownIds = invalid.filter((id) => unknown.has(id))
	return createApiError(
		'BAD_REQUEST',
		unknownIds.length > 0 ? `Unknown actor id: ${unknownIds.join(', ')}` : notMemberMessage,
		invalid.map((id) => ({
			field,
			message: unknown.has(id) ? `Unknown actor id: ${id}` : `Not a member: ${id}`,
		})),
	)
}

async function loadUnreadCounts(
	db: Database,
	callerId: string,
	conversationIds: string[],
): Promise<Map<string, number>> {
	if (conversationIds.length === 0) return new Map()
	const rows = await db
		.select({
			conversationId: messages.conversationId,
			unreadCount: sql<number>`count(*)::int`,
		})
		.from(messages)
		.innerJoin(
			conversationParticipants,
			and(
				eq(conversationParticipants.conversationId, messages.conversationId),
				eq(conversationParticipants.actorId, callerId),
			),
		)
		.where(
			and(
				inArray(messages.conversationId, conversationIds),
				ne(messages.actorId, callerId),
				sql`${messages.id} > COALESCE(${conversationParticipants.lastReadMessageId}, 0)`,
			),
		)
		.groupBy(messages.conversationId)
	return new Map(rows.map((r) => [r.conversationId, r.unreadCount]))
}

/**
 * Inserts (or re-activates, via onConflictDoUpdate) active participant rows.
 * Re-adding a previously-removed participant clears leftAt but deliberately
 * keeps their prior pinned/archived/lastReadMessageId — see schema comment on
 * conversation_participants. Shared by the explicit add-participants route and
 * the @mention auto-join path in postMessageRoute.
 */
async function addParticipantsToConversation(
	db: Database,
	conversationId: string,
	actorIds: string[],
	addedBy: string,
): Promise<void> {
	// A DM that gains a third person is a group chat from then on. Dropping the
	// marker frees the pair to get a fresh DM instead of messages landing in the group.
	const [marked] = await db
		.select({ key: conversations.directPairKey })
		.from(conversations)
		.where(eq(conversations.id, conversationId))
		.limit(1)
	if (marked?.key && actorIds.some((id) => !marked.key?.includes(id))) {
		await db
			.update(conversations)
			.set({ directPairKey: null, updatedAt: new Date() })
			.where(eq(conversations.id, conversationId))
	}
	for (const actorId of actorIds) {
		await db
			.insert(conversationParticipants)
			.values({ conversationId, actorId, addedBy })
			.onConflictDoUpdate({
				target: [conversationParticipants.conversationId, conversationParticipants.actorId],
				set: { leftAt: null, addedBy, updatedAt: new Date() },
			})
	}
}

/**
 * Splits tagged actor ids into those who still need to join the conversation and those that
 * are neither in it nor workspace members. The unresolved ones wake nobody and are reported
 * back, so a mistyped UUID does not fail silently.
 */
async function resolveMentionedActors(
	db: Database,
	workspaceId: string,
	conversationId: string,
	mentionedIds: string[],
): Promise<{ toAdd: string[]; unresolved: string[] }> {
	if (mentionedIds.length === 0) return { toAdd: [], unresolved: [] }
	const activeParticipants = await loadParticipantsByConversation(db, [conversationId])
	const activeIds = new Set((activeParticipants.get(conversationId) ?? []).map((p) => p.actorId))
	const notYetJoined = mentionedIds.filter((actorId) => !activeIds.has(actorId))
	if (notYetJoined.length === 0) return { toAdd: [], unresolved: [] }
	const memberIds = await loadWorkspaceMemberIds(db, workspaceId, notYetJoined)
	return {
		toAdd: notYetJoined.filter((actorId) => memberIds.has(actorId)),
		unresolved: Array.from(new Set(notYetJoined.filter((actorId) => !memberIds.has(actorId)))),
	}
}

/**
 * Refuses a model named on a message when this workspace cannot run it for an agent the message
 * would wake: the agents it tags, or every agent in the chat when it tags nobody. Throws a 400
 * with the reason in plain words, so the message is never posted and nothing starts.
 */
async function assertModelForWokenAgents(
	db: Database,
	ctx: { workspaceId: string; conversationId: string; mentions?: string[]; model: string },
): Promise<void> {
	const participants = (await loadParticipantsByConversation(db, [ctx.conversationId])).get(
		ctx.conversationId,
	)
	const agentIds = new Set(
		(participants ?? []).filter((p) => p.actorType === 'agent').map((p) => p.actorId),
	)
	const targets = ctx.mentions?.length ? Array.from(new Set(ctx.mentions)) : Array.from(agentIds)
	for (const agentId of targets) {
		await assertSessionModelAllowed(db, {
			workspaceId: ctx.workspaceId,
			agentId,
			model: ctx.model,
		})
	}
}

/** Pulls tagged workspace members into the conversation so they are candidates for the very message that tagged them. */
async function joinMentionedActors(
	db: Database,
	ctx: { workspaceId: string; conversationId: string; callerId: string; toAdd: string[] },
): Promise<void> {
	if (ctx.toAdd.length === 0) return
	await addParticipantsToConversation(db, ctx.conversationId, ctx.toAdd, ctx.callerId)
	await recordEvent(db, {
		workspaceId: ctx.workspaceId,
		actorId: ctx.callerId,
		action: 'conversation_participant_added',
		entityType: 'conversation',
		entityId: ctx.conversationId,
		data: { added_actor_ids: ctx.toAdd, via: 'mention' },
	})
}

/**
 * The customer's copy of a support chat holds only people (and the one relay actor): no agent can
 * be added to it, by hand or by an @mention. Splits the ids into those that may join and the
 * agents that may not. Any other chat, and our own copy, allow everyone.
 */
async function splitAgentsOutOfCustomerCopy(
	db: Database,
	conversationId: string,
	actorIds: string[],
): Promise<{ allowed: string[]; refused: string[] }> {
	if (actorIds.length === 0) return { allowed: [], refused: [] }
	if ((await supportChatSide(db, conversationId)) !== 'customer') {
		return { allowed: actorIds, refused: [] }
	}
	const agents = await db
		.select({ id: actors.id })
		.from(actors)
		.where(and(inArray(actors.id, actorIds), ne(actors.type, 'human')))
	const refused = new Set(agents.map((a) => a.id))
	return {
		allowed: actorIds.filter((id) => !refused.has(id)),
		refused: actorIds.filter((id) => refused.has(id)),
	}
}

/** Load a conversation and verify the caller is an active (non-left) participant. */
async function loadConversationWithAuth(db: Database, conversationId: string, callerId: string) {
	const [row] = await db
		.select({
			conversation: conversations,
			participant: conversationParticipants,
		})
		.from(conversations)
		.innerJoin(
			conversationParticipants,
			and(
				eq(conversationParticipants.conversationId, conversations.id),
				eq(conversationParticipants.actorId, callerId),
				isNull(conversationParticipants.leftAt),
			),
		)
		.where(and(eq(conversations.id, conversationId), isNull(conversations.deletedAt)))
		.limit(1)
	return row ?? null
}

/** Column set behind every message response, joined to its author's name and type. */
const messageColumns = {
	id: messages.id,
	conversationId: messages.conversationId,
	actorId: messages.actorId,
	actorName: actors.name,
	actorType: actors.type,
	kind: messages.kind,
	content: messages.content,
	metadata: messages.metadata,
	sessionId: messages.sessionId,
	createdAt: messages.createdAt,
	editedAt: messages.editedAt,
	deletedAt: messages.deletedAt,
	threadRootId: messages.threadRootId,
	threadAlsoInChannel: messages.threadAlsoInChannel,
}

// The chat that already exists for a subject, if any.
async function findSubjectConversation(
	db: Database,
	workspaceId: string,
	subject: { type: 'object' | 'loop'; id: string },
) {
	const [row] = await db
		.select()
		.from(conversations)
		.where(
			and(
				eq(conversations.workspaceId, workspaceId),
				eq(conversations.subjectType, subject.type),
				eq(conversations.subjectId, subject.id),
				isNull(conversations.deletedAt),
			),
		)
		.limit(1)
	return row
}

// Asking for a subject's chat again puts the asker (and anyone they named) in
// it: new people are added, people who left come back.
async function joinSubjectConversation(
	db: Database,
	conversation: typeof conversations.$inferSelect,
	participantIds: string[],
	callerId: string,
) {
	await db
		.insert(conversationParticipants)
		.values(
			participantIds.map((actorId) => ({
				conversationId: conversation.id,
				actorId,
				addedBy: callerId,
			})),
		)
		.onConflictDoUpdate({
			target: [conversationParticipants.conversationId, conversationParticipants.actorId],
			set: { leftAt: null, updatedAt: new Date() },
		})
	await recordEvent(db, {
		workspaceId: conversation.workspaceId,
		actorId: callerId,
		action: 'conversation_participant_added',
		entityType: 'conversation',
		entityId: conversation.id,
		data: { added_actor_ids: participantIds },
	})
	return conversationDetailForCaller(db, conversation, callerId)
}

// The installed flow a chat belongs to, or null. The web chat header reads this to show the Flow chip.
function loopIdFor(conversation: { subjectType: string | null; subjectId: string | null }) {
	return conversation.subjectType === 'loop' ? conversation.subjectId : null
}

// The conversation as the caller sees it: their own pin, archive and read state.
async function conversationDetailForCaller(
	db: Database,
	conversation: typeof conversations.$inferSelect,
	callerId: string,
) {
	const [mine] = await db
		.select()
		.from(conversationParticipants)
		.where(
			and(
				eq(conversationParticipants.conversationId, conversation.id),
				eq(conversationParticipants.actorId, callerId),
			),
		)
	const participants = (await loadParticipantsByConversation(db, [conversation.id])).get(
		conversation.id,
	)
	return {
		...serialize(conversation),
		loop_id: loopIdFor(conversation),
		title: directChatTitleForViewer(conversation, participants ?? [], callerId),
		pinned: mine?.pinned ?? false,
		archived: mine?.archived ?? false,
		muted: mine?.mutedAt != null,
		unread_count: 0,
		unread_thread_replies: 0,
		last_read_message_id: mine?.lastReadMessageId ?? null,
		participants: participants ?? [],
	} as z.infer<typeof conversationDetailResponseSchema>
}

// POST / - Create conversation
const createConversationRoute = createRoute({
	method: 'post',
	path: '/',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Create a conversation with one or more human/agent participants',
	request: {
		headers: workspaceIdHeader,
		body: { content: { 'application/json': { schema: createConversationSchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: conversationDetailResponseSchema } },
			description:
				'The existing chat: the chat for this subject (new participants were added to it), or the existing direct message when direct is set',
		},
		201: {
			content: { 'application/json': { schema: conversationDetailResponseSchema } },
			description: 'Conversation created',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
	},
})

app.openapi(createConversationRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const sessionManager = c.get('sessionManager')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const body = c.req.valid('json')

	// A model named on the first message: refused here for every agent it would wake, so the chat
	// is never created with a message that cannot start.
	if (body.initial_message_metadata?.model) {
		const woken = body.initial_message_metadata.mentions?.length
			? body.initial_message_metadata.mentions
			: body.participant_actor_ids
		for (const agentId of new Set(woken)) {
			await assertSessionModelAllowed(db, {
				workspaceId,
				agentId,
				model: body.initial_message_metadata.model,
			})
		}
	}

	if (body.initial_message) {
		const secretRefusal = await refuseRawSecret(db, {
			content: body.initial_message,
			workspaceId,
			actorId: callerId,
			actorType: c.get('actorType'),
			entityType: 'workspace',
			entityId: workspaceId,
		})
		if (secretRefusal) return c.json(secretRefusal, 400)
	}

	// Every participant (including the creator, deduped) must already be a
	// workspace member — conversations don't extend membership, they're
	// scoped within it. isWorkspaceMember (workspace-auth.ts) checks one
	// actor at a time; batch it here since we may be validating dozens.
	const participantIds = Array.from(new Set([...body.participant_actor_ids, callerId]))
	const memberIds = await loadWorkspaceMemberIds(db, workspaceId, participantIds)
	const invalid = participantIds.filter((id) => !memberIds.has(id))
	if (invalid.length > 0) {
		return c.json(
			await notMemberError(
				c.get('systemDb') ?? db,
				invalid,
				'participant_actor_ids',
				'One or more participants are not members of this workspace',
			),
			400,
		)
	}

	// The other side of a direct message: exactly one person or agent besides the caller.
	const directOtherId = body.direct ? participantIds.find((id) => id !== callerId) : undefined
	if (body.direct && (body.subject || participantIds.length !== 2 || !directOtherId)) {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				'A direct message is with exactly one other participant and has no subject',
				[
					{
						field: 'direct',
						message: 'Name one participant besides yourself and leave out subject',
					},
				],
			),
			400,
		)
	}

	if (body.subject) {
		const { type, id } = body.subject
		const [target] =
			type === 'object'
				? await db
						.select({ id: objects.id })
						.from(objects)
						.where(and(eq(objects.id, id), eq(objects.workspaceId, workspaceId)))
						.limit(1)
				: await db
						.select({ id: installedLoops.id })
						.from(installedLoops)
						.where(and(eq(installedLoops.id, id), eq(installedLoops.workspaceId, workspaceId)))
						.limit(1)
		if (!target) {
			return c.json(
				createApiError('BAD_REQUEST', 'The subject was not found in this workspace', [
					{ field: 'subject', message: `No ${type} with id ${id}` },
				]),
				400,
			)
		}

		const existing = await findSubjectConversation(db, workspaceId, body.subject)
		if (existing)
			return c.json(await joinSubjectConversation(db, existing, participantIds, callerId), 200)
	}

	let txResult: Awaited<ReturnType<typeof createInTransaction>>
	try {
		txResult = await createInTransaction()
	} catch (err) {
		// Two people opened the same subject at once; the unique index let one
		// win. Join the winner's chat instead of failing.
		const existing = body.subject
			? await findSubjectConversation(db, workspaceId, body.subject)
			: undefined
		if (!existing) throw err
		return c.json(await joinSubjectConversation(db, existing, participantIds, callerId), 200)
	}
	const { conversation, initialMessage, reused } = txResult
	if (body.subject?.type === 'object') {
		await importObjectComments(db, {
			conversationId: conversation.id,
			workspaceId,
			objectId: body.subject.id,
			actorId: callerId,
		})
	}

	async function createInTransaction() {
		return db.transaction(async (tx) => {
			let created: typeof conversations.$inferSelect | undefined
			let reused = false
			if (directOtherId) {
				// The pair's DM: found, or created once under the pair's lock. The lock is
				// held to the end of this transaction, so the first message below lands
				// before a concurrent caller looks for the chat.
				const direct = await findOrCreateDirectChat(tx, {
					workspaceId,
					humanId: callerId,
					agentId: directOtherId,
					title: body.title,
					createdBy: callerId,
				})
				reused = !direct.created
				;[created] = await tx
					.select()
					.from(conversations)
					.where(eq(conversations.id, direct.id))
					.limit(1)
			} else {
				;[created] = await tx
					.insert(conversations)
					.values({
						workspaceId,
						title: body.title,
						createdBy: callerId,
						subjectType: body.subject?.type ?? null,
						subjectId: body.subject?.id ?? null,
					})
					.returning()
			}
			if (!created) throw new Error('Failed to create conversation')

			// findOrCreateDirectChat added the participants and recorded the event itself.
			if (!directOtherId) {
				await tx.insert(conversationParticipants).values(
					participantIds.map((actorId) => ({
						conversationId: created.id,
						actorId,
						addedBy: callerId,
					})),
				)
			}

			let initialMessage: typeof messages.$inferSelect | undefined
			if (body.initial_message !== undefined) {
				const [msg] = await tx
					.insert(messages)
					.values({
						conversationId: created.id,
						actorId: callerId,
						content: body.initial_message,
						metadata: withViaMetadata(
							stripServerOwnedMetadata(body.initial_message_metadata) ?? null,
						),
					})
					.returning()
				initialMessage = msg
				await tx
					.update(conversations)
					.set({ lastMessageAt: msg?.createdAt ?? new Date(), updatedAt: new Date() })
					.where(eq(conversations.id, created.id))
			}

			if (!directOtherId) {
				await recordEvent(tx, {
					workspaceId,
					actorId: callerId,
					action: 'conversation_created',
					entityType: 'conversation',
					entityId: created.id,
					data: {
						participant_actor_ids: participantIds,
						...(body.subject ? { subject: body.subject } : {}),
					},
				})
			}

			return { conversation: created, initialMessage, reused }
		})
	}

	if (initialMessage) {
		// The first message can carry files too: link them to the new chat like any later message.
		await linkFilesToConversation(db, {
			workspaceId,
			conversationId: conversation.id,
			fileIds: attachedFileIds(initialMessage.metadata),
			createdBy: callerId,
			metadata: { messageId: initialMessage.id },
		})
		await mirrorAsObjectComment(db, {
			conversationId: conversation.id,
			workspaceId,
			actorId: callerId,
			content: initialMessage.content,
			mentions: body.initial_message_metadata?.mentions,
			messageId: initialMessage.id,
		})
		// Background work starts after the request's transaction has committed and reads on the
		// owner connection: the request's own db is closed by then (lib/request-scope.ts).
		const backgroundDb = c.get('systemDb') ?? db
		const initialMessageId = initialMessage.id
		runAfterCommit(c.get('afterCommit'), () =>
			evaluateAndRespond({
				db: backgroundDb,
				sessionManager,
				workspaceId,
				conversationId: conversation.id,
				messageId: initialMessageId,
			}).catch((err: unknown) =>
				logger.error('Conversation responder failed', {
					conversationId: conversation.id,
					messageId: initialMessageId,
					error: String(err),
				}),
			),
		)
		// Independent of the responder, not chained to it: a slow or failing
		// agent reply must not delay the title replacing its placeholder.
		runAfterCommit(c.get('afterCommit'), () =>
			maybeGenerateConversationTitle({
				db: backgroundDb,
				workspaceId,
				conversationId: conversation.id,
			}).catch((err: unknown) =>
				logger.error('Conversation auto-title failed', {
					conversationId: conversation.id,
					error: String(err),
				}),
			),
		)
	}

	if (reused) return c.json(await conversationDetailForCaller(db, conversation, callerId), 200)

	const participantsByConversation = await loadParticipantsByConversation(db, [conversation.id])
	const createdParticipants = participantsByConversation.get(conversation.id) ?? []
	return c.json(
		{
			...serialize(conversation),
			loop_id: loopIdFor(conversation),
			title: directChatTitleForViewer(conversation, createdParticipants, callerId),
			pinned: false,
			archived: false,
			muted: false,
			unread_count: 0,
			unread_thread_replies: 0,
			last_read_message_id: null,
			participants: createdParticipants,
		} as z.infer<typeof conversationDetailResponseSchema>,
		201,
	)
}) as RouteHandler<typeof createConversationRoute, Env>)

// GET / - List caller's active conversations
const listConversationsRoute = createRoute({
	method: 'get',
	path: '/',
	tags: ['Conversations'],
	summary: "List the caller's conversations",
	request: { headers: workspaceIdHeader, query: conversationListQuerySchema },
	responses: {
		200: {
			content: {
				'application/json': {
					schema: z.object({
						conversations: z.array(conversationListItemResponseSchema),
						has_more: z.boolean(),
					}),
				},
			},
			description: 'List of conversations',
		},
	},
})

app.openapi(listConversationsRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const query = c.req.valid('query')

	// Every pair of people has a direct message, like an agent has with each person.
	// They are made here, on the plain first page of the list, so they appear for
	// both people without a hook on every way a member can join a workspace.
	if (query.offset === 0 && !query.archived && !query.subject_type && !query.subject_id) {
		await ensureHumanDirectChats(db, { workspaceId, actorId: callerId })
	}

	const conditions = [
		eq(conversations.workspaceId, workspaceId),
		isNull(conversations.deletedAt),
		eq(conversationParticipants.actorId, callerId),
		isNull(conversationParticipants.leftAt),
		eq(conversationParticipants.archived, query.archived),
	]
	if (query.pinned !== undefined) conditions.push(eq(conversationParticipants.pinned, query.pinned))
	if (query.subject_type) conditions.push(eq(conversations.subjectType, query.subject_type))
	if (query.subject_id) conditions.push(eq(conversations.subjectId, query.subject_id))
	if (query.updated_after) {
		conditions.push(gt(conversations.lastMessageAt, new Date(query.updated_after)))
	}
	if (query.has_human) {
		// Literal, table-qualified SQL for the same reason as the unread_only subquery below.
		conditions.push(
			sql`EXISTS (
				SELECT 1 FROM conversation_participants cp
				INNER JOIN actors a ON a.id = cp.actor_id
				WHERE cp.conversation_id = conversations.id
					AND cp.left_at IS NULL
					AND a.type = 'human'
			)`,
		)
	}
	if (query.team?.length) {
		// A team is an agent's first tag. The tags are few and sit on the actors, so the agents of the
		// selected teams are found here with the shared rule and the filter is a plain id match.
		const wanted = new Set(query.team.map((t) => t.toLowerCase()))
		const agents = await db
			.select({ id: actors.id, tags: actorTagsSql })
			.from(actors)
			.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
			.where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(actors.type, 'agent')))
		const teamAgentIds = agents
			.filter((a) => {
				const key = teamKeyOfTags(a.tags)
				return key !== undefined && wanted.has(key)
			})
			.map((a) => a.id)
		conditions.push(
			teamAgentIds.length === 0
				? sql`false`
				: sql`EXISTS (
					SELECT 1 FROM conversation_participants cpt
					WHERE cpt.conversation_id = conversations.id
						AND cpt.left_at IS NULL
						AND cpt.actor_id IN (${sql.join(
							teamAgentIds.map((id) => sql`${id}`),
							sql`, `,
						)})
				)`,
		)
	}
	if (query.type?.length) {
		// The same rule as chatType in the shared package. Literal, table-qualified SQL, and the count
		// has its own alias because the outer query already joins the caller's participant row.
		const hasSubject = sql`(conversations.subject_type IS NOT NULL OR conversations.subject_id IS NOT NULL)`
		const activeCount = sql`(
			SELECT count(*) FROM conversation_participants cpn
			WHERE cpn.conversation_id = conversations.id AND cpn.left_at IS NULL
		)`
		const typeConditions: SQL[] = []
		if (query.type.includes('topic')) typeConditions.push(hasSubject)
		if (query.type.includes('direct')) {
			typeConditions.push(
				sql`(NOT ${hasSubject} AND ${activeCount} <= ${DIRECT_CHAT_MAX_PARTICIPANTS})`,
			)
		}
		if (query.type.includes('group')) {
			typeConditions.push(
				sql`(NOT ${hasSubject} AND ${activeCount} > ${DIRECT_CHAT_MAX_PARTICIPANTS})`,
			)
		}
		conditions.push(or(...typeConditions) as SQL)
	}
	const hasUnread = hasUnreadFor(callerId)
	// Later: ended by the next message, which moves last_message_at past the mark. Compared in SQL so
	// the filter and the flag on each row can never disagree. Only the caller's own row is read.
	if (query.later) {
		conditions.push(laterActive)
	} else if (!query.archived && !query.subject_type && !query.subject_id) {
		conditions.push(not(laterActive))
	}
	// Our copy of a customer's support chat shows only once it holds a message, so a customer who
	// never writes adds nothing to the list. Literal, table-qualified SQL like the subqueries above.
	conditions.push(
		sql`NOT EXISTS (
			SELECT 1 FROM support_relay_pairs srp
			WHERE srp.internal_conversation_id = conversations.id
				AND NOT EXISTS (
					SELECT 1 FROM messages sm
					WHERE sm.conversation_id = conversations.id AND sm.kind = 'message'
				)
		)`,
	)
	if (query.external) {
		conditions.push(
			sql`EXISTS (
				SELECT 1 FROM support_relay_pairs srx
				WHERE srx.customer_conversation_id = conversations.id
					OR srx.internal_conversation_id = conversations.id
			)`,
		)
	}
	if (query.unread_only) conditions.push(hasUnread)
	if (query.hide_quiet) conditions.push(visibleInDefaultListCondition(hasUnread))
	if (query.scope) {
		const isPriority = or(
			isNotNull(conversations.directPairKey),
			eq(conversationParticipants.pinned, true),
			hasUnread,
		) as SQL
		conditions.push(query.scope === 'priority' ? isPriority : not(isPriority))
	}

	const rows = await db
		.select({
			conversation: conversations,
			participant: conversationParticipants,
			onLater: sql<boolean>`${laterActive}`.mapWith(Boolean),
		})
		.from(conversations)
		.innerJoin(
			conversationParticipants,
			eq(conversationParticipants.conversationId, conversations.id),
		)
		.where(and(...conditions))
		.orderBy(
			...(query.sort === 'activity'
				? [desc(conversations.lastMessageAt), desc(conversations.id)]
				: [desc(conversationParticipants.pinned), desc(conversations.lastMessageAt)]),
		)
		.limit(query.limit + 1)
		.offset(query.offset)

	const hasMore = rows.length > query.limit
	const page = rows.slice(0, query.limit)
	const conversationIds = page.map((r) => r.conversation.id)

	// Done (archived) and Later chats never need the caller, so their messages are not read for it.
	const attentionIds = page
		.filter((r) => !r.participant.archived && !r.onLater)
		.map((r) => r.conversation.id)

	const [
		participantsByConversation,
		unreadRows,
		snippetByConversation,
		workingByConversation,
		openAskChats,
		unreadThreadReplies,
		externalByConversation,
	] = await Promise.all([
		loadParticipantsByConversation(db, conversationIds),
		conversationIds.length === 0
			? Promise.resolve([])
			: db
					.select({
						conversationId: messages.conversationId,
						unreadCount: sql<number>`count(*)::int`,
					})
					.from(messages)
					.innerJoin(
						conversationParticipants,
						and(
							eq(conversationParticipants.conversationId, messages.conversationId),
							eq(conversationParticipants.actorId, callerId),
						),
					)
					.where(
						and(
							inArray(messages.conversationId, conversationIds),
							ne(messages.actorId, callerId),
							sql`${messages.id} > COALESCE(${conversationParticipants.lastReadMessageId}, 0)`,
						),
					)
					.groupBy(messages.conversationId),
		loadLatestSnippets(db, conversationIds),
		loadWorkingByConversation(db, conversationIds),
		loadChatsWithOpenAsk(db, callerId, attentionIds),
		loadUnreadThreadReplyCounts(db, callerId, conversationIds),
		loadSupportChatSides(db, conversationIds),
	])

	// A last turn that failed: the reason from the notice itself, and the caller's last message so
	// Retry can run the retry route on it. Only chats whose newest message is such a notice.
	const failedByConversation = new Map<string, { reason: ChatErrorReason }>()
	for (const id of conversationIds) {
		const failed = readFailedTurn(snippetByConversation.get(id))
		if (failed) failedByConversation.set(id, failed)
	}
	const lastPersonMessageIds = await loadLastPersonMessageIds(db, [...failedByConversation.keys()])

	const unreadByConversation = new Map(unreadRows.map((r) => [r.conversationId, r.unreadCount]))

	return c.json({
		conversations: page.map((r) => ({
			...serialize(r.conversation),
			loop_id: loopIdFor(r.conversation),
			title: directChatTitleForViewer(
				r.conversation,
				participantsByConversation.get(r.conversation.id) ?? [],
				callerId,
			),
			pinned: r.participant.pinned,
			archived: r.participant.archived,
			muted: r.participant.mutedAt != null,
			unread_count: unreadByConversation.get(r.conversation.id) ?? 0,
			unread_thread_replies: unreadThreadReplies.get(r.conversation.id) ?? 0,
			snippet: snippetByConversation.get(r.conversation.id)?.snippet ?? null,
			snippet_actor_id: snippetByConversation.get(r.conversation.id)?.snippetActorId ?? null,
			snippet_actor_name: snippetByConversation.get(r.conversation.id)?.snippetActorName ?? null,
			snippet_is_caller: snippetByConversation.get(r.conversation.id)?.snippetActorId === callerId,
			participants: participantsByConversation.get(r.conversation.id) ?? [],
			working_actor_ids: (workingByConversation.get(r.conversation.id) ?? []).map(
				(w) => w.agent_id,
			),
			working: workingByConversation.get(r.conversation.id) ?? [],
			needs_you:
				!r.participant.archived &&
				!r.onLater &&
				(openAskChats.has(r.conversation.id) || failedByConversation.has(r.conversation.id)),
			later: r.onLater,
			external: externalByConversation.get(r.conversation.id) ?? null,
			error: failedByConversation.has(r.conversation.id)
				? {
						reason: failedByConversation.get(r.conversation.id)?.reason ?? 'other',
						last_person_message_id: lastPersonMessageIds.get(r.conversation.id) ?? null,
					}
				: null,
		})) as z.infer<typeof conversationListItemResponseSchema>[],
		has_more: hasMore,
	})
}) as RouteHandler<typeof listConversationsRoute, Env>)

// GET /threads - Threads the caller is in, across their conversations
const listThreadsRoute = createRoute({
	method: 'get',
	path: '/threads',
	tags: ['Conversations'],
	summary: 'List threads the caller started or replied in, most recently active first',
	request: { headers: workspaceIdHeader, query: threadListQuerySchema },
	responses: {
		200: {
			content: {
				'application/json': { schema: z.object({ threads: z.array(threadListItemSchema) }) },
			},
			description: 'Threads',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(listThreadsRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { limit, conversation_id: conversationId } = c.req.valid('query')

	// "Threads for this chat": only a chat the caller is in. Asked about any other, the answer is the
	// same as for a chat that does not exist.
	if (conversationId) {
		const chat = await loadConversationWithAuth(db, conversationId, callerId)
		if (!chat || chat.conversation.workspaceId !== workspaceId) {
			return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404) as never
		}
	}

	const rootIds = await listCallerThreadRootIds(db, {
		callerId,
		workspaceId,
		limit,
		conversationId,
	})
	if (rootIds.length === 0) return c.json({ threads: [] })

	const roots = await db
		.select({ ...messageColumns, conversationTitle: conversations.title })
		.from(messages)
		.innerJoin(actors, eq(actors.id, messages.actorId))
		.innerJoin(conversations, eq(conversations.id, messages.conversationId))
		.where(inArray(messages.id, rootIds))
	const summaries = await loadThreadSummaries(db, callerId, roots)

	const lastReplyIds = [...summaries.values()].map((s) => s.lastReplyId)
	const lastReplies =
		lastReplyIds.length === 0
			? []
			: await db
					.select(messageColumns)
					.from(messages)
					.innerJoin(actors, eq(actors.id, messages.actorId))
					.where(inArray(messages.id, lastReplyIds))
	const replyById = new Map(lastReplies.map((m) => [m.id, m]))
	const rootById = new Map(roots.map((r) => [r.id, r]))

	return c.json({
		threads: rootIds.flatMap((id) => {
			const root = rootById.get(id)
			const thread = summaries.get(id)
			if (!root || !thread) return []
			const { conversationTitle, ...rootMessage } = root
			const reply = replyById.get(thread.lastReplyId)
			return [
				{
					conversationId: root.conversationId,
					conversationTitle,
					root: serializeMessage(rootMessage),
					thread,
					lastReply: reply ? serializeMessage(reply) : null,
				},
			]
		}),
	}) as never
}) as RouteHandler<typeof listThreadsRoute, Env>)

// PUT /:id/messages/:messageId/thread/read - Advance the caller's thread read cursor
const markThreadReadRoute = createRoute({
	method: 'put',
	path: '/{id}/messages/{messageId}/thread/read',
	tags: ['Conversations'],
	summary: 'Mark a thread read up to a reply (advance-only)',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), messageId: z.coerce.number().int().positive() }),
		body: { content: { 'application/json': { schema: markThreadReadSchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: z.object({ last_read_message_id: z.number() }) } },
			description: 'Cursor after the update',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(markThreadReadRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id, messageId } = c.req.valid('param')
	const { last_read_message_id: lastRead } = c.req.valid('json')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}
	const [root] = await db
		.select({ id: messages.id })
		.from(messages)
		.where(
			and(
				eq(messages.id, messageId),
				eq(messages.conversationId, id),
				isNull(messages.threadRootId),
			),
		)
		.limit(1)
	if (!root) return c.json(createApiError('NOT_FOUND', 'Thread not found'), 404)

	const [cursor] = await db
		.insert(messageThreadReads)
		.values({ actorId: callerId, rootMessageId: messageId, lastReadMessageId: lastRead })
		.onConflictDoUpdate({
			target: [messageThreadReads.actorId, messageThreadReads.rootMessageId],
			set: {
				lastReadMessageId: sql`GREATEST(${messageThreadReads.lastReadMessageId}, ${lastRead})`,
				updatedAt: new Date(),
			},
		})
		.returning({ lastReadMessageId: messageThreadReads.lastReadMessageId })
	return c.json({ last_read_message_id: cursor?.lastReadMessageId ?? lastRead }, 200)
}) as RouteHandler<typeof markThreadReadRoute, Env>)

// GET /counts - The real totals behind the Unread and Archived tabs
const conversationCountsResponseSchema = z.object({
	// Chats with a message the caller has not read, out of Archived and Later: what the Unread tab lists.
	unread: z.number().int().nonnegative(),
	// Chats the caller archived: what the Archived tab lists.
	archived: z.number().int().nonnegative(),
})

const conversationCountsRoute = createRoute({
	method: 'get',
	path: '/counts',
	tags: ['Conversations'],
	summary: "Count the caller's unread and archived chats",
	request: { headers: workspaceIdHeader },
	responses: {
		200: {
			content: { 'application/json': { schema: conversationCountsResponseSchema } },
			description: "Counts over all of the caller's chats, not only the loaded page",
		},
	},
})

app.openapi(conversationCountsRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')

	const mine = [
		eq(conversations.workspaceId, workspaceId),
		isNull(conversations.deletedAt),
		eq(conversationParticipants.actorId, callerId),
		isNull(conversationParticipants.leftAt),
	]
	const count = (...extra: SQL[]) =>
		db
			.select({ n: sql<number>`count(*)::int` })
			.from(conversations)
			.innerJoin(
				conversationParticipants,
				eq(conversationParticipants.conversationId, conversations.id),
			)
			.where(and(...mine, ...extra))
	// The Unread tab is the default list narrowed to unread chats, so it leaves out Archived and
	// Later in the same SQL as the list. The Archived tab counts every archived chat.
	const [unreadRows, archivedRows] = await Promise.all([
		count(eq(conversationParticipants.archived, false), not(laterActive), hasUnreadFor(callerId)),
		count(eq(conversationParticipants.archived, true)),
	])
	return c.json({ unread: unreadRows[0]?.n ?? 0, archived: archivedRows[0]?.n ?? 0 })
}) as RouteHandler<typeof conversationCountsRoute, Env>)

// How long a deleted chat can be restored.
const CHAT_RESTORE_DAYS = 30
const chatRestoreCutoff = () => new Date(Date.now() - CHAT_RESTORE_DAYS * 24 * 60 * 60 * 1000)

const isAdminRole = (role: string | null) => role === 'owner' || role === 'admin'

// GET /deleted - Chats deleted in the last 30 days, for an admin to restore
const listDeletedConversationsRoute = createRoute({
	method: 'get',
	path: '/deleted',
	tags: ['Conversations'],
	summary: 'List chats deleted in the last 30 days (owner or admin)',
	request: { headers: workspaceIdHeader },
	responses: {
		200: {
			content: {
				'application/json': {
					schema: z.object({
						conversations: z.array(
							z.object({
								id: z.string().uuid(),
								title: z.string(),
								created_by: z.string().uuid(),
								deleted_at: z.string(),
								deleted_by: z.string().uuid().nullable(),
								restorable_until: z.string(),
							}),
						),
					}),
				},
			},
			description: 'Deleted chats, newest first',
		},
		403: { content: { 'application/json': { schema: errorSchema } }, description: 'Not an admin' },
	},
})

app.openapi(listDeletedConversationsRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	if (!isAdminRole(await getWorkspaceRole(db, callerId, workspaceId))) {
		return c.json(
			createApiError('FORBIDDEN', 'Only a workspace owner or admin can see deleted chats'),
			403,
		)
	}
	const rows = await db
		.select()
		.from(conversations)
		.where(
			and(
				eq(conversations.workspaceId, workspaceId),
				isNotNull(conversations.deletedAt),
				gt(conversations.deletedAt, chatRestoreCutoff()),
			),
		)
		.orderBy(desc(conversations.deletedAt))
		.limit(100)
	return c.json({
		conversations: rows.map((r) => {
			const deletedAt = r.deletedAt ?? new Date()
			return {
				id: r.id,
				title: r.title,
				created_by: r.createdBy,
				deleted_at: deletedAt.toISOString(),
				deleted_by: r.deletedBy,
				restorable_until: new Date(
					deletedAt.getTime() + CHAT_RESTORE_DAYS * 24 * 60 * 60 * 1000,
				).toISOString(),
			}
		}),
	})
}) as RouteHandler<typeof listDeletedConversationsRoute, Env>)

// GET /:id - Conversation detail
const getConversationRoute = createRoute({
	method: 'get',
	path: '/{id}',
	tags: ['Conversations'],
	summary: 'Get a conversation (participants-only)',
	request: { headers: workspaceIdHeader, params: idParamSchema },
	responses: {
		200: {
			content: { 'application/json': { schema: conversationDetailResponseSchema } },
			description: 'Conversation detail',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(getConversationRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const [
		participantsByConversation,
		unreadByConversation,
		unreadThreadReplies,
		externalByConversation,
	] = await Promise.all([
		loadParticipantsByConversation(db, [id]),
		loadUnreadCounts(db, callerId, [id]),
		loadUnreadThreadReplyCounts(db, callerId, [id]),
		loadSupportChatSides(db, [id]),
	])
	return c.json({
		...serialize(row.conversation),
		loop_id: loopIdFor(row.conversation),
		title: directChatTitleForViewer(
			row.conversation,
			participantsByConversation.get(id) ?? [],
			callerId,
		),
		pinned: row.participant.pinned,
		archived: row.participant.archived,
		muted: row.participant.mutedAt != null,
		unread_count: unreadByConversation.get(id) ?? 0,
		unread_thread_replies: unreadThreadReplies.get(id) ?? 0,
		last_read_message_id: row.participant.lastReadMessageId ?? null,
		participants: participantsByConversation.get(id) ?? [],
		external: externalByConversation.get(id) ?? null,
	} as z.infer<typeof conversationDetailResponseSchema>)
}) as RouteHandler<typeof getConversationRoute, Env>)

// GET /:id/files - Files attached to the chat's messages
const CHAT_FILES_CAP = 50

const chatFilesQuerySchema = z.object({
	// Mime type or a prefix of one, e.g. "video" or "video/mp4".
	type: z.string().trim().min(1).max(255).optional(),
	// Only files attached by this actor's messages.
	uploaded_by: z.string().uuid().optional(),
})

const chatFilesResponseSchema = z.object({
	files: z.array(
		z.object({
			id: z.string().uuid(),
			name: z.string(),
			mime_type: z.string(),
			size_bytes: z.number().int().nonnegative(),
			uploaded_by: z.string().uuid(),
			uploaded_by_name: z.string(),
			message_id: z.number().int(),
			uploaded_at: z.string(),
		}),
	),
	total: z.number().int().nonnegative(),
	omitted: z.number().int().nonnegative(),
})

const listChatFilesRoute = createRoute({
	method: 'get',
	path: '/{id}/files',
	tags: ['Conversations'],
	summary: 'List the files attached to messages in a conversation (participants-only)',
	request: { headers: workspaceIdHeader, params: idParamSchema, query: chatFilesQuerySchema },
	responses: {
		200: {
			content: { 'application/json': { schema: chatFilesResponseSchema } },
			description: 'The 50 newest files, with the count of the rest',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(listChatFilesRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')
	const query = c.req.valid('query')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	// Reads the attachments straight from the message data, so it covers every old chat with no
	// backfill. A file attached twice is listed once, at its first message. A file that no longer
	// exists has no row to join and is left out: nobody can fetch it.
	const typeFilter = query.type
		? sql`AND f.mime_type ILIKE ${`${query.type.replace(/[\\%_]/g, '\\$&')}%`}`
		: sql``
	const uploaderFilter = query.uploaded_by ? sql`AND m.actor_id = ${query.uploaded_by}` : sql``
	const rows = await db.execute<{
		id: string
		name: string
		mime_type: string
		size_bytes: string | number
		uploaded_by: string
		uploaded_by_name: string
		message_id: string | number
		uploaded_at: Date | string
		total: string | number
	}>(sql`
		SELECT *, count(*) OVER () AS total FROM (
			SELECT DISTINCT ON (f.id)
				f.id,
				f.name,
				f.mime_type,
				f.size_bytes,
				m.actor_id AS uploaded_by,
				a.name AS uploaded_by_name,
				m.id AS message_id,
				m.created_at AS uploaded_at
			FROM messages m
			CROSS JOIN LATERAL jsonb_array_elements(
				CASE WHEN jsonb_typeof(m.metadata -> 'attachments') = 'array'
					THEN m.metadata -> 'attachments' ELSE '[]'::jsonb END
			) AS att
			JOIN files f ON f.id::text = att ->> 'file_id' AND f.workspace_id = ${workspaceId}
			JOIN actors a ON a.id = m.actor_id
			WHERE m.conversation_id = ${id}
				AND m.deleted_at IS NULL
				${typeFilter}
				${uploaderFilter}
			ORDER BY f.id, m.id
		) uploads
		ORDER BY uploaded_at DESC, id
		LIMIT ${CHAT_FILES_CAP}
	`)

	const list = Array.from(rows)
	const total = list.length > 0 ? Number(list[0]?.total) : 0
	return c.json(
		{
			files: list.map((r) => ({
				id: r.id,
				name: r.name,
				mime_type: r.mime_type,
				size_bytes: Number(r.size_bytes),
				uploaded_by: r.uploaded_by,
				uploaded_by_name: r.uploaded_by_name,
				message_id: Number(r.message_id),
				uploaded_at: new Date(r.uploaded_at).toISOString(),
			})),
			total,
			omitted: Math.max(0, total - list.length),
		},
		200,
	)
}) as RouteHandler<typeof listChatFilesRoute, Env>)

// PATCH /:id - Rename
const updateConversationRoute = createRoute({
	method: 'patch',
	path: '/{id}',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Rename a conversation, change its tags, or pin a message',
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
		body: { content: { 'application/json': { schema: updateConversationSchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: conversationDetailResponseSchema } },
			description: 'Conversation updated',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Conversation or message not found',
		},
	},
})

app.openapi(updateConversationRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')
	const body = c.req.valid('json')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const tags = body.tags === undefined ? undefined : normalizeTags(body.tags)

	// Pin: one live message of this chat, or null to unpin. Checked here so a pin can never point
	// into another chat, at a deleted message, or at a message nobody in this chat can read.
	if (body.pinned_message_id != null) {
		const [target] = await db
			.select({ id: messages.id })
			.from(messages)
			.where(
				and(
					eq(messages.id, body.pinned_message_id),
					eq(messages.conversationId, id),
					isNull(messages.deletedAt),
					// A hidden nudge or a helper's result is not something a person reads.
					sql`(${messages.metadata}->>'helper_return') IS NULL AND coalesce(${messages.metadata}->>'hidden_from_chat', 'false') <> 'true'`,
				),
			)
			.limit(1)
		if (!target) {
			return c.json(createApiError('NOT_FOUND', 'Message not found in this conversation'), 404)
		}
	}

	const [updated] = await db
		.update(conversations)
		.set({
			...(body.pinned_message_id !== undefined && { pinnedMessageId: body.pinned_message_id }),
			// A human rename permanently opts the conversation out of auto-titling
			// (conversation-titler.ts) — otherwise the refinement pass would
			// overwrite whatever they just typed. A tags-only change leaves the title alone.
			...(body.title !== undefined && { title: body.title, titleAutoState: 'manual' }),
			...(tags !== undefined && { tags }),
			updatedAt: new Date(),
		})
		.where(eq(conversations.id, id))
		.returning()
	if (!updated) return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)

	await recordEvent(db, {
		workspaceId,
		actorId: callerId,
		action: 'conversation_updated',
		entityType: 'conversation',
		entityId: id,
		data: {
			...(body.title !== undefined && { title: body.title }),
			...(tags !== undefined && { tags }),
			...(body.pinned_message_id !== undefined && { pinned_message_id: body.pinned_message_id }),
		},
	})

	const [participantsByConversation, unreadByConversation, unreadThreadReplies] = await Promise.all(
		[
			loadParticipantsByConversation(db, [id]),
			loadUnreadCounts(db, callerId, [id]),
			loadUnreadThreadReplyCounts(db, callerId, [id]),
		],
	)
	return c.json({
		...serialize(updated),
		loop_id: loopIdFor(updated),
		pinned: row.participant.pinned,
		archived: row.participant.archived,
		muted: row.participant.mutedAt != null,
		unread_count: unreadByConversation.get(id) ?? 0,
		unread_thread_replies: unreadThreadReplies.get(id) ?? 0,
		last_read_message_id: row.participant.lastReadMessageId ?? null,
		participants: participantsByConversation.get(id) ?? [],
	} as z.infer<typeof conversationDetailResponseSchema>)
}) as RouteHandler<typeof updateConversationRoute, Env>)

// POST /:id/participants - Add participant(s)
const addParticipantsRoute = createRoute({
	method: 'post',
	path: '/{id}/participants',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Add participants to a conversation',
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
		body: { content: { 'application/json': { schema: addConversationParticipantsSchema } } },
	},
	responses: {
		200: {
			content: {
				'application/json': { schema: z.array(conversationParticipantResponseSchema) },
			},
			description: 'Updated participant list (state omitted — see GET /:id)',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(addParticipantsRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')
	const body = c.req.valid('json')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const memberIds = await loadWorkspaceMemberIds(db, workspaceId, body.actor_ids)
	const invalid = body.actor_ids.filter((actorId) => !memberIds.has(actorId))
	if (invalid.length > 0) {
		return c.json(
			await notMemberError(
				c.get('systemDb') ?? db,
				invalid,
				'actor_ids',
				'One or more actors are not members of this workspace',
			),
			400,
		)
	}

	const { refused } = await splitAgentsOutOfCustomerCopy(db, id, body.actor_ids)
	if (refused.length > 0) {
		return c.json(
			createApiError('BAD_REQUEST', 'Agents cannot be added to a chat with an outside workspace'),
			400,
		)
	}

	await addParticipantsToConversation(db, id, body.actor_ids, callerId)

	await recordEvent(db, {
		workspaceId,
		actorId: callerId,
		action: 'conversation_participant_added',
		entityType: 'conversation',
		entityId: id,
		data: { added_actor_ids: body.actor_ids },
	})

	const participantsByConversation = await loadParticipantsByConversation(db, [id])
	return c.json(participantsByConversation.get(id) ?? [])
}) as RouteHandler<typeof addParticipantsRoute, Env>)

// DELETE /:id/participants/:actorId - Remove / leave
const removeParticipantRoute = createRoute({
	method: 'delete',
	path: '/{id}/participants/{actorId}',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Remove a participant from a conversation (or leave, if self)',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), actorId: z.string().uuid() }),
	},
	responses: {
		204: { description: 'Removed' },
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Not permitted to remove this participant',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(removeParticipantRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id, actorId } = c.req.valid('param')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	// Only self-removal (leaving) or the conversation creator removing someone
	// else is allowed — a regular participant may not evict another.
	if (callerId !== actorId && row.conversation.createdBy !== callerId) {
		return c.json(
			createApiError('FORBIDDEN', 'Only the conversation creator can remove other participants'),
			403,
		)
	}

	// The relay actor of a support chat carries the other side's text and never leaves.
	if (await isSupportRelayActor(db, actorId)) {
		return c.json(createApiError('FORBIDDEN', 'This participant cannot be removed'), 403)
	}

	const removed = await db
		.update(conversationParticipants)
		.set({ leftAt: new Date(), updatedAt: new Date() })
		.where(
			and(
				eq(conversationParticipants.conversationId, id),
				eq(conversationParticipants.actorId, actorId),
				isNull(conversationParticipants.leftAt),
			),
		)
		.returning({ actorId: conversationParticipants.actorId })

	if (removed.length > 0) {
		// The removed member's cached chat lists still show this chat; the cache clears the caller's own.
		evictListReadsFor(actorId)
		forgetConversationParticipants(id)
		await recordEvent(db, {
			workspaceId,
			actorId: callerId,
			action: 'conversation_participant_removed',
			entityType: 'conversation',
			entityId: id,
			data: { removed_actor_id: actorId },
		})
	}

	return c.body(null, 204)
}) as RouteHandler<typeof removeParticipantRoute, Env>)

// GET /:id/messages - Paginated history
const listMessagesRoute = createRoute({
	method: 'get',
	path: '/{id}/messages',
	tags: ['Conversations'],
	summary: 'List messages in a conversation, newest-first',
	request: { headers: workspaceIdHeader, params: idParamSchema, query: messageQuerySchema },
	responses: {
		200: {
			content: {
				'application/json': {
					schema: z.object({
						messages: z.array(messageWithSpawnedSessionsSchema),
						has_more: z.boolean(),
						pending_handoffs: z.array(spawnedSessionResponseSchema).optional(),
					}),
				},
			},
			description: 'Messages',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(listMessagesRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')
	const query = c.req.valid('query')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const conditions = [eq(messages.conversationId, id)]
	if (query.before_id) conditions.push(lt(messages.id, query.before_id))
	if (query.after_id) conditions.push(gt(messages.id, query.after_id))
	if (query.thread_root_id) conditions.push(eq(messages.threadRootId, query.thread_root_id))

	const rows = await db
		.select(messageColumns)
		.from(messages)
		.innerJoin(actors, eq(actors.id, messages.actorId))
		.where(and(...conditions))
		.orderBy(desc(messages.id))
		.limit(query.limit + 1)

	const hasMore = rows.length > query.limit
	const page = rows.slice(0, query.limit)

	// Participant-scoped delegation strip. `loadSpawnedSessionsByMessage` returns
	// empty buckets for a caller who is not a participant, so a non-member sees the
	// message list with no sub-agent prompts attached.
	const spawned = await loadSpawnedSessionsByMessage(db, {
		conversationId: id,
		workspaceId,
		messageIds: page.map((m) => m.id),
		actorId: callerId,
	})

	const reactions = await loadReactionsByMessage(
		db,
		callerId,
		page.map((m) => m.id),
	)

	const summaries = await loadThreadSummaries(
		db,
		callerId,
		page.filter((m) => m.threadRootId === null),
	)

	// Handoffs no message carries yet ride on the newest page only.
	const pendingHandoffs = query.before_id
		? undefined
		: await loadPendingSpawnedSessions(db, {
				conversationId: id,
				workspaceId,
				actorId: callerId,
			})

	return c.json({
		messages: page.map(
			(m) =>
				({
					...serializeMessage(m),
					spawned_sessions: spawned.get(m.id) ?? [],
					reactions: reactions.get(m.id) ?? [],
					thread: summaries.get(m.id) ?? null,
				}) as z.infer<typeof messageWithSpawnedSessionsSchema>,
		),
		has_more: hasMore,
		...(pendingHandoffs ? { pending_handoffs: pendingHandoffs } : {}),
	})
}) as RouteHandler<typeof listMessagesRoute, Env>)

// POST /:id/messages - Post a message
const postMessageRoute = createRoute({
	method: 'post',
	path: '/{id}/messages',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Post a message to a conversation',
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
		body: { content: { 'application/json': { schema: postMessageSchema } } },
	},
	responses: {
		201: {
			content: { 'application/json': { schema: postMessageResponseSchema } },
			description: 'Message posted',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Body contains a raw secret (RAW_SECRET_DETECTED)',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(postMessageRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const sessionManager = c.get('sessionManager')
	const callerId = c.get('actorId')
	const callerType = c.get('actorType')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')
	const body = c.req.valid('json')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	// Keychain backstop; see refuseRawSecret.
	const secretRefusal = await refuseRawSecret(db, {
		content: body.content,
		workspaceId,
		actorId: callerId,
		actorType: callerType,
		entityType: 'conversation',
		entityId: id,
	})
	if (secretRefusal) return c.json(secretRefusal, 400)

	// Stamp session_id only when the caller is the agent that ran that
	// session, for this same conversation — otherwise silently drop it
	// rather than 400, since a stray/mismatched id here is almost always a
	// stale client, not a hostile one.
	let sessionId: string | null = null
	if (body.session_id && callerType === 'agent') {
		const [ownSession] = await db
			.select({ id: sessions.id })
			.from(sessions)
			.where(
				and(
					eq(sessions.id, body.session_id),
					eq(sessions.actorId, callerId),
					eq(sessions.workspaceId, workspaceId),
					eq(sessions.conversationId, id),
				),
			)
			.limit(1)
		if (ownSession) {
			sessionId = body.session_id
		}
	}

	const [caller] = await db
		.select({ name: actors.name, type: actors.type })
		.from(actors)
		.where(eq(actors.id, callerId))
		.limit(1)

	// An agent posting mid-turn answers where the human is talking: in the thread the turn's message
	// sits in, if any, as the end-of-turn reply does. Only for the agent's own session in
	// this chat (a verified sessionId), so humans and other callers post exactly as before.
	// An explicit thread_root_id wins, top_level opts out.
	// A thread session answers in its own thread; any other session follows the message that
	// started the turn.
	let turnThreadRootId: number | null = null
	let sessionThreadRootId: number | null = null
	let turnMessageId: number | null = null
	if (sessionId && callerType === 'agent') {
		turnMessageId = await resolveTurnMessageId(db, sessionId)
		const placed = await resolveReplyThreadRootId(db, {
			sessionId,
			turnMessageId,
			conversationId: id,
		})
		sessionThreadRootId = placed.sessionThreadRootId
		if (body.thread_root_id === undefined && body.top_level !== true) {
			// Only a thread a person already started is continued. A turn started by a top-level
			// message posts to the main timeline: agents do not start threads on their own.
			turnThreadRootId = placed.threadRootId
		}
	}

	// A thread reply must hang off a top-level message of this same conversation:
	// threads are one level deep, so a reply to a reply is rejected rather than
	// silently re-rooted.
	if (body.thread_root_id !== undefined) {
		const [root] = await db
			.select({ id: messages.id })
			.from(messages)
			.where(
				and(
					eq(messages.id, body.thread_root_id),
					eq(messages.conversationId, id),
					isNull(messages.threadRootId),
				),
			)
			.limit(1)
		if (!root) {
			return c.json(createApiError('NOT_FOUND', 'Thread root message not found'), 404)
		}
	}

	// An answer or a dismissal names the question it closes. That has to be a question card in this
	// chat that is still open, so a stale card (or a made-up id) cannot close a different one.
	const answeredQuestionId = body.metadata?.question_answer?.question_message_id
	if (answeredQuestionId !== undefined) {
		const [card] = await db
			.select({ stamped: sql<boolean>`(${messages.metadata} -> 'question_answered') IS NOT NULL` })
			.from(messages)
			.where(
				and(
					eq(messages.id, answeredQuestionId),
					eq(messages.conversationId, id),
					isNull(messages.deletedAt),
					sql`(${messages.metadata} -> 'question') IS NOT NULL`,
				),
			)
			.limit(1)
		if (!card) {
			return c.json(createApiError('NOT_FOUND', 'Question not found in this chat'), 404)
		}
		const [alreadyAnswered] = await db
			.select({ id: messages.id })
			.from(messages)
			.where(
				and(
					eq(messages.conversationId, id),
					sql`${messages.metadata}->'question_answer'->>'question_message_id' = ${String(answeredQuestionId)}`,
				),
			)
			.limit(1)
		if (card.stamped || alreadyAnswered) {
			return c.json(
				createApiError('CONFLICT', 'This question has already been answered'),
				409,
			) as never
		}
	}

	// `source` / `final_output` are backend-owned markers for auto-posted
	// end-of-turn output. A client (or an agent via the MCP tool) must not be
	// able to claim them — the frontend reconciles its optimistic bubble
	// against `source`, so a forged one would strand that bubble forever.
	const metadata = withViaMetadata(stripServerOwnedMetadata(body.metadata, { callerType }) ?? null)

	// A model named for the session this message starts: refused here, in plain words, for every
	// agent it would wake, before the message exists.
	if (metadata?.model) {
		await assertModelForWokenAgents(db, {
			workspaceId,
			conversationId: id,
			mentions: metadata.mentions,
			model: metadata.model,
		})
	}

	const created = await insertConversationMessage(db, {
		conversationId: id,
		workspaceId,
		actorId: callerId,
		content: body.content,
		metadata,
		sessionId,
		threadRootId: body.thread_root_id ?? turnThreadRootId,
		threadAlsoInChannel: body.thread_root_id !== undefined && body.also_in_channel === true,
		// A customer's message copied into our support chat wakes Customer Success (insert alone never wakes).
		// The copy is already committed (written on the owner connection), so the wake uses it too: the
		// request's own transaction ends before Customer Success starts.
		onCopiedToTeam: wakeCustomerSuccessHook({ db: ownerDbFor(db), sessionManager }),
	})
	if (!created) throw new Error('Failed to create message')

	if (sessionId && callerType === 'agent') {
		// Both are fire-and-forget bookkeeping: after the commit, on the owner connection (the
		// request's own transaction is closed by then).
		const bookkeepingDb = c.get('systemDb') ?? db
		runAfterCommit(c.get('afterCommit'), () =>
			reportChatReply(bookkeepingDb, {
				workspaceId,
				conversationId: id,
				agentId: callerId,
				sessionThreadRootId,
				replyThreadRootId: body.thread_root_id ?? turnThreadRootId,
				originMessageId: turnMessageId,
				source: 'post',
				contentLength: body.content.length,
			}),
		)
		runAfterCommit(c.get('afterCommit'), () =>
			shareReplyDigest(bookkeepingDb, {
				conversationId: id,
				agentId: callerId,
				sessionId,
				sessionThreadRootId,
				content: body.content,
			}),
		)
	}

	// Replying means the human has read everything before their message, so their read cursor
	// moves to it: otherwise the thread keeps a NEW divider (and the list an unread badge) over
	// messages they just answered, on every surface that replied from somewhere the cursor
	// was never reported. Advance-only, like PATCH /:id/me. Humans only: an agent posting
	// mid-turn may not have seen what landed since, and moving its cursor would hide that
	// from its unread list.
	if (callerType === 'human') {
		void trackIntroReply(db, {
			workspaceId,
			conversationId: id,
			humanId: callerId,
			messageId: created.id,
			tappedStepIndex: metadata?.from_suggested_step?.index ?? null,
		})
		await db
			.update(conversationParticipants)
			.set({
				lastReadMessageId: sql`GREATEST(COALESCE(${conversationParticipants.lastReadMessageId}, 0), ${created.id})`,
			})
			.where(
				and(
					eq(conversationParticipants.conversationId, id),
					eq(conversationParticipants.actorId, callerId),
				),
			)
		await recordEvent(db, {
			workspaceId,
			actorId: callerId,
			action: 'conversation_participant_state_updated',
			entityType: 'conversation',
			entityId: id,
			data: { last_read_message_id: created.id, via: 'post_message' },
		})
	}

	// An agent narrating a handoff mid-turn: hang the sub-sessions it has started
	// since its last message under this one, so the card shows while they run.
	// The spawner is the agent's own live session, taken from the body or, since
	// the MCP post tool does not send it, the X-Maskin-Session-Id header.
	if (callerType === 'agent') {
		const claimed = sessionId ?? c.get('maskinSessionId')
		if (claimed) {
			const [own] = await db
				.select({ id: sessions.id })
				.from(sessions)
				.where(
					and(
						eq(sessions.id, claimed),
						eq(sessions.actorId, callerId),
						eq(sessions.workspaceId, workspaceId),
					),
				)
				.limit(1)
			if (own) {
				await anchorSpawnedSessionsToMessage(db, {
					spawnerSessionId: own.id,
					conversationId: id,
					actorId: callerId,
					messageId: created.id,
				})
			}
		}
	}

	// @mentioning an agent who isn't yet an active participant should actually
	// pull them into the conversation — otherwise evaluateAndRespond's
	// candidate query (scoped to active conversationParticipants) never sees
	// them and the mention silently does nothing. Auto-join here, before
	// evaluateAndRespond runs, so the freshly-mentioned agent is already a
	// candidate for this very message.
	const mentionedIds = metadata?.mentions ?? []
	// Ids that are neither already in the conversation nor workspace members:
	// nothing joins them and nothing wakes them. Reported back so a mistyped
	// UUID doesn't fail silently (same contract as POST /events comments).
	const { toAdd: mentionedToAdd, unresolved: unresolvedMentions } = await resolveMentionedActors(
		db,
		workspaceId,
		id,
		mentionedIds,
	)
	// In the customer's copy of a support chat an @mention never pulls an agent in.
	const { allowed: mentionedAllowed } = await splitAgentsOutOfCustomerCopy(db, id, mentionedToAdd)
	await joinMentionedActors(db, {
		workspaceId,
		conversationId: id,
		callerId,
		toAdd: mentionedAllowed,
	})
	if (mentionedIds.length > 0) {
		void trackMessageSentTagged(db, {
			workspaceId,
			actorId: callerId,
			conversationId: id,
			client: resolveChatTagClient(c.req.header(CLIENT_SOURCE_HEADER)),
			content: body.content,
			taggedIds: mentionedIds,
		})
	}

	if (callerType === 'human') {
		void trackWelcomeReply(db, { workspaceId, conversationId: id, humanId: callerId })
		void maybeTrackOnboardingSecondMessage(db, {
			workspaceId,
			conversationId: id,
			actorId: callerId,
		})
		void maybeTrackOnboardingJobStarted(db, {
			workspaceId,
			conversationId: id,
			actorId: callerId,
		})
	}

	// A reply under a message that a sub-chat hangs from goes to that sub-chat's agent too,
	// as the thread's own composer would send it. Best effort: the reply is already posted.
	let routed: RoutedThreadReply | null = null
	if (body.thread_root_id !== undefined) {
		routed = await routeThreadReplyToSubSession(
			{ db, sessionManager },
			{
				workspaceId,
				rootMessageId: body.thread_root_id,
				actorId: callerId,
				content: body.content,
				mentions: mentionedIds,
			},
		).catch((err: unknown) => {
			logger.error('Thread reply routing failed', {
				conversationId: id,
				messageId: created.id,
				error: String(err),
			})
			return null
		})
	}

	const delivery = routed?.delivery ?? null
	// The sub-chat's agent already has the reply (or will once it starts): the responder must
	// not wake it a second time as a chat session. A reply that could not be delivered is left
	// to the responder as before.
	const alreadyDeliveredTo =
		routed && routed.delivery.mode !== 'not_delivered' ? [routed.agentId] : undefined
	// Background work starts after the request's transaction has committed and reads on the owner
	// connection: the request's own db is closed by then (lib/request-scope.ts).
	const backgroundDb = c.get('systemDb') ?? db
	const afterCommit = c.get('afterCommit')
	runAfterCommit(afterCommit, () =>
		evaluateAndRespond({
			db: backgroundDb,
			sessionManager,
			workspaceId,
			...(alreadyDeliveredTo ? { options: { skipAgentIds: alreadyDeliveredTo } } : {}),
			conversationId: id,
			messageId: created.id,
		}).catch((err: unknown) =>
			logger.error('Conversation responder failed', {
				conversationId: id,
				messageId: created.id,
				error: String(err),
			}),
		),
	)

	// Pages named on a line of their own are read once, now that the message is saved, and the
	// result is saved on it. Not waited for and never fails the post: no preview is the worst case.
	runAfterCommit(afterCommit, () =>
		saveLinkPreviews(backgroundDb, c.get('storageProvider'), {
			workspaceId,
			conversationId: id,
			messageId: created.id,
			actorId: callerId,
			content: body.content,
		}),
	)

	// Independent of the responder, not chained to it: a slow or failing agent
	// reply must not delay the title. No-ops unless this conversation is due
	// for its initial or refined title (see conversation-titler.ts).
	runAfterCommit(afterCommit, () =>
		maybeGenerateConversationTitle({ db: backgroundDb, workspaceId, conversationId: id }).catch(
			(err: unknown) =>
				logger.error('Conversation auto-title failed', { conversationId: id, error: String(err) }),
		),
	)

	return c.json(
		serializeMessage({
			...created,
			actorName: caller?.name ?? 'Unknown',
			actorType: caller?.type ?? 'human',
			...(unresolvedMentions.length > 0 ? { unresolved_mentions: unresolvedMentions } : {}),
			...(delivery ? { delivered_to_session: delivery } : {}),
		}) as z.infer<typeof postMessageResponseSchema>,
		201,
	)
}) as RouteHandler<typeof postMessageRoute, Env>)

// PATCH /:id/messages/:messageId - Edit an own message
const editMessageRoute = createRoute({
	method: 'patch',
	path: '/{id}/messages/{messageId}',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Edit a message you authored',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), messageId: z.coerce.number().int().positive() }),
		body: { content: { 'application/json': { schema: editMessageSchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: messageResponseSchema } },
			description: 'Message updated',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Edit looks like it contains a secret',
		},
		403: { content: { 'application/json': { schema: errorSchema } }, description: 'Not author' },
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(editMessageRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const sessionManager = c.get('sessionManager')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id, messageId } = c.req.valid('param')
	const body = c.req.valid('json')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const [message] = await db
		.select()
		.from(messages)
		.where(and(eq(messages.id, messageId), eq(messages.conversationId, id)))
		.limit(1)
	if (!message || message.kind !== 'message' || message.deletedAt) {
		return c.json(createApiError('NOT_FOUND', 'Message not found'), 404)
	}
	if (message.actorId !== callerId) {
		return c.json(createApiError('FORBIDDEN', 'Only the author can edit a message'), 403)
	}
	// An agent's auto-posted end-of-turn reply is a session artifact, not an
	// editable authored message.
	if ((message.metadata as { source?: string } | null)?.source === 'final_output') {
		return c.json(createApiError('FORBIDDEN', 'Auto-posted agent output cannot be edited'), 403)
	}

	const secretRefusal = await refuseRawSecret(db, {
		content: body.content,
		workspaceId,
		actorId: callerId,
		actorType: c.get('actorType'),
		entityType: 'conversation',
		entityId: id,
	})
	if (secretRefusal) return c.json(secretRefusal, 400)

	// Tagged ids sent with the edit replace the stored ones; none sent keeps them. Only ids the
	// message did not carry before are new: they are checked and joined like a new message's tags,
	// and they are the only ones that wake anyone.
	const sentMentions = body.metadata?.mentions
	const nextMentions = sentMentions ? Array.from(new Set(sentMentions)) : undefined
	const storedMetadata = (message.metadata ?? {}) as { mentions?: string[] }
	const storedMentions = new Set(storedMetadata.mentions ?? [])
	const addedMentions = nextMentions?.filter((mentionId) => !storedMentions.has(mentionId)) ?? []
	const { toAdd: mentionedToAdd, unresolved: unresolvedMentions } = await resolveMentionedActors(
		db,
		workspaceId,
		id,
		addedMentions,
	)
	if (unresolvedMentions.length > 0) {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				`Tagged id not found in this workspace: ${unresolvedMentions.join(', ')}`,
			),
			400,
		)
	}

	let nextMetadata: Record<string, unknown> | undefined
	if (nextMentions) {
		nextMetadata = { ...storedMetadata, mentions: nextMentions }
	}

	const editedAt = new Date()
	const [updated] = await db
		.update(messages)
		.set({
			content: body.content,
			editedAt,
			...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
		})
		.where(eq(messages.id, messageId))
		.returning()
	if (!updated) throw new Error('Failed to update message')

	const { allowed: editMentionedAllowed } = await splitAgentsOutOfCustomerCopy(
		db,
		id,
		mentionedToAdd,
	)
	await joinMentionedActors(db, {
		workspaceId,
		conversationId: id,
		callerId,
		toAdd: editMentionedAllowed,
	})
	if (addedMentions.length > 0) {
		void trackMessageEditedWithTags({
			workspaceId,
			actorId: callerId,
			conversationId: id,
			client: resolveChatTagClient(c.req.header(CLIENT_SOURCE_HEADER)),
			addedCount: addedMentions.length,
		})
	}

	await recordEvent(db, {
		workspaceId,
		actorId: callerId,
		action: 'message_updated',
		entityType: 'conversation',
		entityId: id,
		data: { message_id: messageId },
	})

	// Newly tagged agents are woken whatever the message's position: the tag is a fresh ask. With
	// no new tag, agents are re-notified only when the edited message is still the newest real
	// message in the conversation — a correction of the message they are (or should be)
	// responding to. Editing something further up is a silent fix; re-running the responder for
	// it would produce a confusing out-of-order agent turn.
	const [newest] = await db
		.select({ id: messages.id })
		.from(messages)
		.where(and(eq(messages.conversationId, id), eq(messages.kind, 'message')))
		.orderBy(desc(messages.id))
		.limit(1)
	if (addedMentions.length > 0 || newest?.id === messageId) {
		// After the transaction has committed, on the owner connection (lib/request-scope.ts).
		const backgroundDb = c.get('systemDb') ?? db
		runAfterCommit(c.get('afterCommit'), () =>
			evaluateAndRespond({
				db: backgroundDb,
				sessionManager,
				workspaceId,
				conversationId: id,
				messageId,
				// Ids sent with the edit: a group chat wakes only the new ones.
				options: { isEdit: true, ...(nextMentions ? { wakeOnlyIds: addedMentions } : {}) },
			}).catch((err: unknown) =>
				logger.error('Conversation responder failed after edit', {
					conversationId: id,
					messageId,
					error: String(err),
				}),
			),
		)
	} else {
		// Nobody is woken, but a session that already read the old text is told on its next turn.
		const [editor] = await db
			.select({ name: actors.name })
			.from(actors)
			.where(eq(actors.id, callerId))
			.limit(1)
		const authorName = editor?.name ?? 'Someone'
		const noteDb = c.get('systemDb') ?? db
		runAfterCommit(c.get('afterCommit'), () =>
			shareEditNote(noteDb, {
				conversationId: id,
				authorName,
				content: body.content,
			}),
		)
	}

	const [caller] = await db
		.select({ name: actors.name, type: actors.type })
		.from(actors)
		.where(eq(actors.id, callerId))
		.limit(1)

	return c.json(
		serializeMessage({
			...updated,
			actorName: caller?.name ?? 'Unknown',
			actorType: caller?.type ?? 'human',
		}) as z.infer<typeof messageResponseSchema>,
		200,
	)
}) as RouteHandler<typeof editMessageRoute, Env>)

// DELETE /:id/messages/:messageId - Delete an own message (soft: the row stays, emptied)
const deleteMessageRoute = createRoute({
	method: 'delete',
	path: '/{id}/messages/{messageId}',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Delete a message you authored',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), messageId: z.coerce.number().int().positive() }),
	},
	responses: {
		200: {
			content: { 'application/json': { schema: messageResponseSchema } },
			description: 'Message deleted; content is empty and deletedAt is set',
		},
		403: { content: { 'application/json': { schema: errorSchema } }, description: 'Not author' },
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(deleteMessageRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id, messageId } = c.req.valid('param')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const [message] = await db
		.select()
		.from(messages)
		.where(and(eq(messages.id, messageId), eq(messages.conversationId, id)))
		.limit(1)
	if (!message || message.kind !== 'message') {
		return c.json(createApiError('NOT_FOUND', 'Message not found'), 404)
	}
	if (message.actorId !== callerId) {
		return c.json(createApiError('FORBIDDEN', 'Only the author can delete a message'), 403)
	}
	// Same rule as edit: an agent's auto-posted end-of-turn reply is a session artifact.
	if ((message.metadata as { source?: string } | null)?.source === 'final_output') {
		return c.json(createApiError('FORBIDDEN', 'Auto-posted agent output cannot be deleted'), 403)
	}

	// Deleting twice is a no-op: the first deletedAt and its audit event stand.
	let deleted = message
	if (!message.deletedAt) {
		const [updated] = await db
			.update(messages)
			.set({ content: '', metadata: null, deletedAt: new Date() })
			.where(eq(messages.id, messageId))
			.returning()
		if (!updated) throw new Error('Failed to delete message')
		deleted = updated

		// A pinned message that is deleted takes its pin with it, so the chat never pins a blank.
		await db
			.update(conversations)
			.set({ pinnedMessageId: null, updatedAt: new Date() })
			.where(and(eq(conversations.id, id), eq(conversations.pinnedMessageId, messageId)))

		await recordEvent(db, {
			workspaceId,
			actorId: callerId,
			action: 'message_deleted',
			entityType: 'conversation',
			entityId: id,
			data: { message_id: messageId },
		})
	}

	const [caller] = await db
		.select({ name: actors.name, type: actors.type })
		.from(actors)
		.where(eq(actors.id, callerId))
		.limit(1)

	return c.json(
		serialize({
			...deleted,
			actorName: caller?.name ?? 'Unknown',
			actorType: caller?.type ?? 'human',
		}) as z.infer<typeof messageResponseSchema>,
		200,
	)
}) as RouteHandler<typeof deleteMessageRoute, Env>)

// PUT /:id/messages/:messageId/reactions - React with an emoji (idempotent)
const addReactionRoute = createRoute({
	method: 'put',
	path: '/{id}/messages/{messageId}/reactions',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'React to a message with an emoji',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), messageId: z.coerce.number().int().positive() }),
		body: { content: { 'application/json': { schema: addReactionSchema } } },
	},
	responses: {
		204: { description: 'Reaction recorded' },
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

// DELETE /:id/messages/:messageId/reactions?emoji= - Take your reaction back
const removeReactionRoute = createRoute({
	method: 'delete',
	path: '/{id}/messages/{messageId}/reactions',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Remove your emoji reaction from a message',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), messageId: z.coerce.number().int().positive() }),
		query: removeReactionQuerySchema,
	},
	responses: {
		204: { description: 'Reaction removed (or was not there)' },
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

/** The message must be a real (non-system), not deleted message of a conversation the caller is in. */
async function findReactableMessage(
	db: Database,
	args: { conversationId: string; messageId: number; callerId: string; workspaceId: string },
): Promise<boolean> {
	const row = await loadConversationWithAuth(db, args.conversationId, args.callerId)
	if (!row || row.conversation.workspaceId !== args.workspaceId) return false
	const [message] = await db
		.select({ id: messages.id })
		.from(messages)
		.where(
			and(
				eq(messages.id, args.messageId),
				eq(messages.conversationId, args.conversationId),
				eq(messages.kind, 'message'),
				isNull(messages.deletedAt),
			),
		)
		.limit(1)
	return Boolean(message)
}

app.openapi(addReactionRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id, messageId } = c.req.valid('param')
	const { emoji } = c.req.valid('json')

	if (!(await findReactableMessage(db, { conversationId: id, messageId, callerId, workspaceId }))) {
		return c.json(createApiError('NOT_FOUND', 'Message not found'), 404)
	}
	const inserted = await db
		.insert(messageReactions)
		.values({ messageId, actorId: callerId, emoji })
		.onConflictDoNothing()
		.returning({ messageId: messageReactions.messageId })
	// Only a change is an event: repeating a reaction must not wake every open chat.
	if (inserted.length > 0) {
		// `message_updated` makes open clients re-read the page, which carries the reactions.
		await recordEvent(db, {
			workspaceId,
			actorId: callerId,
			action: 'message_updated',
			entityType: 'conversation',
			entityId: id,
			data: { message_id: messageId, reaction: { emoji, added: true } },
		})
	}
	return c.body(null, 204)
}) as RouteHandler<typeof addReactionRoute, Env>)

app.openapi(removeReactionRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id, messageId } = c.req.valid('param')
	const { emoji } = c.req.valid('query')

	if (!(await findReactableMessage(db, { conversationId: id, messageId, callerId, workspaceId }))) {
		return c.json(createApiError('NOT_FOUND', 'Message not found'), 404)
	}
	const removed = await db
		.delete(messageReactions)
		.where(
			and(
				eq(messageReactions.messageId, messageId),
				eq(messageReactions.actorId, callerId),
				eq(messageReactions.emoji, emoji),
			),
		)
		.returning({ messageId: messageReactions.messageId })
	if (removed.length > 0) {
		await recordEvent(db, {
			workspaceId,
			actorId: callerId,
			action: 'message_updated',
			entityType: 'conversation',
			entityId: id,
			data: { message_id: messageId, reaction: { emoji, added: false } },
		})
	}
	return c.body(null, 204)
}) as RouteHandler<typeof removeReactionRoute, Env>)

// POST /:id/messages/:messageId/retry - Ask agents to respond to a message again
const retryMessageRoute = createRoute({
	method: 'post',
	path: '/{id}/messages/{messageId}/retry',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Re-run the agent responder for a message (force a reply)',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), messageId: z.coerce.number().int().positive() }),
		// agent_id scopes the retry to one agent — set by "Redo this response",
		// where fanning out to every participant would post duplicate replies.
		query: z.object({ agent_id: z.string().uuid().optional() }),
	},
	responses: {
		202: {
			content: { 'application/json': { schema: z.object({ retried: z.boolean() }) } },
			description: 'Responder re-triggered',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(retryMessageRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const sessionManager = c.get('sessionManager')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id, messageId } = c.req.valid('param')
	const { agent_id: targetAgentId } = c.req.valid('query')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const [message] = await db
		.select({ id: messages.id, kind: messages.kind })
		.from(messages)
		.where(and(eq(messages.id, messageId), eq(messages.conversationId, id)))
		.limit(1)
	if (!message || message.kind !== 'message') {
		return c.json(createApiError('NOT_FOUND', 'Message not found'), 404)
	}

	// forceRespond: an explicit human retry overrides the relevance heuristic —
	// the user is asking for a reply, not for agents to decide whether one is
	// warranted. Delivery is idempotent per (conversation, agent, message) at
	// the pending-turn layer; a live session simply receives the turn again.
	// After the transaction has committed, on the owner connection (lib/request-scope.ts).
	const backgroundDb = c.get('systemDb') ?? db
	runAfterCommit(c.get('afterCommit'), () =>
		evaluateAndRespond({
			db: backgroundDb,
			sessionManager,
			workspaceId,
			conversationId: id,
			messageId,
			options: { forceRespond: true, targetAgentId },
		}).catch((err: unknown) =>
			logger.error('Conversation responder failed on retry', {
				conversationId: id,
				messageId,
				error: String(err),
			}),
		),
	)

	return c.json({ retried: true }, 202)
}) as RouteHandler<typeof retryMessageRoute, Env>)

// PATCH /:id/me - Caller's own pin/archive/read state
const updateMeRoute = createRoute({
	method: 'patch',
	path: '/{id}/me',
	tags: ['Conversations'],
	summary: "Update the caller's own pin/archive/later/mute/read state for a conversation",
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
		body: { content: { 'application/json': { schema: updateConversationParticipantStateSchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: conversationParticipantStateResponseSchema } },
			description: 'Updated participant state',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(updateMeRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')
	const body = c.req.valid('json')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const setValues: Record<string, unknown> = { updatedAt: new Date() }
	if (body.pinned !== undefined) setValues.pinned = body.pinned
	if (body.archived !== undefined) setValues.archived = body.archived
	// Later is the caller's own mark, stamped with the database clock so it compares with
	// last_message_at on the same clock. false takes it back.
	if (body.later !== undefined) setValues.laterAt = body.later ? sql`now()` : null
	// Mute is the caller's own mark too, on their own row. Nothing ends it but them.
	if (body.muted !== undefined) setValues.mutedAt = body.muted ? sql`now()` : null
	// mark_unread is a reset, so it must bypass the GREATEST guard below — that
	// guard is advance-only by design and would clamp any reset straight back up
	// to the existing cursor, turning the write into a silent no-op. Null is the
	// stored "never read" value (a fresh participant row starts at null and every
	// read query coalesces it to 0), so the reset is a direct assignment.
	if (body.mark_unread === true) {
		setValues.lastReadMessageId = null
	} else if (body.last_read_message_id !== undefined) {
		// GREATEST — read state never regresses even if updates race or arrive
		// out of order.
		setValues.lastReadMessageId = sql`GREATEST(COALESCE(${conversationParticipants.lastReadMessageId}, 0), ${body.last_read_message_id})`
	}

	const [updated] = await db
		.update(conversationParticipants)
		.set(setValues)
		.where(
			and(
				eq(conversationParticipants.conversationId, id),
				eq(conversationParticipants.actorId, callerId),
			),
		)
		.returning()
	if (!updated) return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)

	await recordEvent(db, {
		workspaceId,
		actorId: callerId,
		action: 'conversation_participant_state_updated',
		entityType: 'conversation',
		entityId: id,
		data: {
			pinned: body.pinned,
			archived: body.archived,
			last_read_message_id: body.last_read_message_id,
			mark_unread: body.mark_unread,
			later: body.later,
			muted: body.muted,
		},
	})

	// Whether the chat is on Later now, on the same rule as the list (no message since the mark).
	const [laterRow] = await db
		.select({ onLater: sql<boolean>`${laterActive}`.mapWith(Boolean) })
		.from(conversationParticipants)
		.innerJoin(conversations, eq(conversations.id, conversationParticipants.conversationId))
		.where(
			and(
				eq(conversationParticipants.conversationId, id),
				eq(conversationParticipants.actorId, callerId),
			),
		)
		.limit(1)

	return c.json({
		pinned: updated.pinned,
		archived: updated.archived,
		later: laterRow?.onLater ?? false,
		muted: updated.mutedAt != null,
		last_read_message_id: updated.lastReadMessageId ?? null,
	} as z.infer<typeof conversationParticipantStateResponseSchema>)
}) as RouteHandler<typeof updateMeRoute, Env>)

// What the agent is told when a person answers its question from the card.
function answeredQuestionInstruction(answers: { header: string; selected: string[] }[]): string {
	const lines = answers.map((a) => `- ${a.header}: ${a.selected.join(', ')}`).join('\n')
	return `The person answered your question from its card in this chat:\n${lines}`
}

// POST /:id/messages/:messageId/answer - Answer a question card without posting a message
const answerQuestionCardRoute = createRoute({
	method: 'post',
	path: '/{id}/messages/{messageId}/answer',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Answer an agent question card; the agent is told, and no message is posted',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), messageId: z.coerce.number().int().positive() }),
		body: { content: { 'application/json': { schema: answerQuestionCardSchema } } },
	},
	responses: {
		200: {
			content: {
				'application/json': {
					schema: z.object({
						question_answered: z.object({
							at: z.string(),
							by_actor_id: z.string().uuid(),
							answers: z.array(z.object({ header: z.string(), selected: z.array(z.string()) })),
						}),
						// False when the agent could not be told (it is paused, or left the chat). The
						// answer is still saved on the card.
						delivered: z.boolean(),
					}),
				},
			},
			description: 'The answer saved on the card',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid answer',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
		409: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Already answered, or the asking helper has stopped',
		},
	},
})

app.openapi(answerQuestionCardRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerId = c.get('actorId')
	const sessionManager = c.get('sessionManager')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id, messageId } = c.req.valid('param')
	const { answers } = c.req.valid('json')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const [card] = await db
		.select({ id: messages.id, actorId: messages.actorId, metadata: messages.metadata })
		.from(messages)
		.where(
			and(
				eq(messages.id, messageId),
				eq(messages.conversationId, id),
				isNull(messages.deletedAt),
				sql`(${messages.metadata} -> 'question') IS NOT NULL`,
			),
		)
		.limit(1)
	if (!card) return c.json(createApiError('NOT_FOUND', 'Question not found'), 404)
	const question = (card.metadata as { question?: MessageQuestion }).question
	if (!question) return c.json(createApiError('NOT_FOUND', 'Question not found'), 404)

	// One pick per question, and only labels the agent offered. A typed answer is a normal message.
	const problems: { field: string; message: string }[] = []
	for (const [i, answer] of answers.entries()) {
		const asked = question.questions.find((q) => q.header === answer.header)
		if (!asked) {
			problems.push({
				field: `answers.${i}.header`,
				message: `No question with header ${answer.header}`,
			})
			continue
		}
		const offered = new Set(asked.options.map((o) => o.label))
		if (answer.selected.some((label) => !offered.has(label))) {
			problems.push({
				field: `answers.${i}.selected`,
				message: 'Pick from the options on the card',
			})
		}
		if (!asked.multi_select && answer.selected.length !== 1) {
			problems.push({ field: `answers.${i}.selected`, message: 'This question takes one answer' })
		}
	}
	if (problems.length > 0) {
		return c.json(
			createApiError('BAD_REQUEST', 'The answer does not match the question', problems),
			400,
		)
	}

	// Answered already by a tap on the card, or by a pick sent as a message (the older way).
	const [answeredByMessage] = await db
		.select({ id: messages.id })
		.from(messages)
		.where(
			and(
				eq(messages.conversationId, id),
				sql`${messages.metadata}->'question_answer'->>'question_message_id' = ${String(messageId)}`,
			),
		)
		.limit(1)
	if (answeredByMessage) {
		return c.json(createApiError('CONFLICT', 'This question has already been answered'), 409)
	}

	// A question a helper asked is answered into the helper's own session, which must still be running.
	const helperSessionId = question.reply_to_session ? question.session_id : null
	let helperSession: { id: string; awaiting: boolean } | null = null
	if (helperSessionId) {
		const [session] = await db
			.select({
				id: sessions.id,
				status: sessions.status,
				interactive: sessions.interactive,
				config: sessions.config,
			})
			.from(sessions)
			.where(and(eq(sessions.id, helperSessionId), eq(sessions.workspaceId, workspaceId)))
			.limit(1)
		if (!session || !session.interactive || session.status !== 'running') {
			return c.json(createApiError('CONFLICT', 'The agent that asked has stopped'), 409)
		}
		helperSession = {
			id: session.id,
			awaiting: !!(session.config as { awaiting?: unknown } | null)?.awaiting,
		}
	}

	// The first answer wins: the stamp is written only while the card has none.
	const answered: MessageQuestionAnswered = {
		at: new Date().toISOString(),
		by_actor_id: callerId,
		answers,
	}
	const [stamped] = await db
		.update(messages)
		.set({
			metadata: sql`${messages.metadata} || ${JSON.stringify({ question_answered: answered })}::jsonb`,
		})
		.where(
			and(eq(messages.id, messageId), sql`(${messages.metadata} -> 'question_answered') IS NULL`),
		)
		.returning({ id: messages.id })
	if (!stamped) {
		return c.json(createApiError('CONFLICT', 'This question has already been answered'), 409)
	}

	const instruction = answeredQuestionInstruction(answers)
	let delivered = false
	if (helperSession) {
		try {
			await sessionManager.writeInput(
				helperSession.id,
				{ type: 'user', message: { role: 'user', content: instruction } },
				undefined,
				undefined,
				{ maskin_actor_id: callerId },
			)
			if (helperSession.awaiting) {
				await db
					.update(sessions)
					.set({ config: sql`${sessions.config} - 'awaiting'` })
					.where(eq(sessions.id, helperSession.id))
			}
			delivered = true
		} catch (err) {
			// Take the stamp back so the card can be answered again instead of reading answered
			// for an answer nobody received.
			await db
				.update(messages)
				.set({ metadata: sql`${messages.metadata} - 'question_answered'` })
				.where(eq(messages.id, messageId))
			return c.json(
				createApiError('BAD_REQUEST', err instanceof Error ? err.message : String(err)),
				400,
			)
		}
	} else {
		delivered = await wakeAgentFromCard({
			db,
			sessionManager,
			workspaceId,
			callerId,
			card: { conversation_id: id, agent_id: card.actorId },
			instruction,
			cardMessageId: messageId,
		})
	}

	await recordEvent(db, {
		workspaceId,
		actorId: callerId,
		action: 'conversation_question_answered',
		entityType: 'conversation',
		entityId: id,
		// Ids and counts only: never the question or the labels picked.
		data: { message_id: messageId, delivered, answer_count: answers.length },
	})

	// The sign-up chat's "Which job should your first digital employee take?" card: which pick, as an id.
	void maybeTrackOnboardingChorePicked({
		workspaceId,
		actorId: callerId,
		cardMetadata: card.metadata,
		answers,
	})

	return c.json({ question_answered: answered, delivered })
}) as RouteHandler<typeof answerQuestionCardRoute, Env>)

// PATCH /:id/messages/:messageId/link-previews - The sender takes a link preview away (removed), or puts it back (ready)
const setLinkPreviewRemovedRoute = createRoute({
	method: 'patch',
	path: '/{id}/messages/{messageId}/link-previews',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Remove a link preview from a message you sent, or put it back',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), messageId: z.coerce.number().int().positive() }),
		body: { content: { 'application/json': { schema: setLinkPreviewRemovedSchema } } },
	},
	responses: {
		200: {
			content: {
				'application/json': {
					schema: z.object({ link_previews: z.array(messageLinkPreviewSchema) }),
				},
			},
			description: "The message's link previews as they are now",
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Not the sender',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(setLinkPreviewRemovedRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id, messageId } = c.req.valid('param')
	const { url, status } = c.req.valid('json')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const [message] = await db
		.select({
			actorId: messages.actorId,
			kind: messages.kind,
			deletedAt: messages.deletedAt,
			metadata: messages.metadata,
		})
		.from(messages)
		.where(and(eq(messages.id, messageId), eq(messages.conversationId, id)))
		.limit(1)
	if (!message || message.kind !== 'message' || message.deletedAt) {
		return c.json(createApiError('NOT_FOUND', 'Message not found'), 404)
	}
	// Only the sender: everyone else in the chat sees the preview the sender chose to keep.
	if (message.actorId !== callerId) {
		return c.json(createApiError('FORBIDDEN', 'Only the sender can remove a preview'), 403)
	}

	const stored = (message.metadata as { link_previews?: unknown } | null)?.link_previews
	const previews = Array.isArray(stored) ? (stored as MessageLinkPreview[]) : []
	if (!previews.some((p) => p.url === url)) {
		return c.json(createApiError('NOT_FOUND', 'Link preview not found'), 404)
	}

	// Taking one away keeps what was saved, so it can be put back; putting a preview back that
	// had nothing to show returns it to none, not to a card with nothing in it.
	const next = previews.map((p): MessageLinkPreview => {
		if (p.url !== url) return p
		if (status === 'removed') return { ...p, status: 'removed' }
		return { ...p, status: p.title || p.description ? 'ready' : 'none' }
	})
	await db
		.update(messages)
		.set({
			metadata: sql`COALESCE(${messages.metadata}, '{}'::jsonb) || ${JSON.stringify({ link_previews: next })}::jsonb`,
		})
		.where(eq(messages.id, messageId))

	await recordEvent(db, {
		workspaceId,
		actorId: callerId,
		action: 'message_updated',
		entityType: 'conversation',
		entityId: id,
		data: { message_id: messageId },
	})

	return c.json({ link_previews: next }, 200)
}) as RouteHandler<typeof setLinkPreviewRemovedRoute, Env>)

// DELETE /:id - Delete a chat for everyone (soft: an admin can restore it for 30 days)
const deleteConversationRoute = createRoute({
	method: 'delete',
	path: '/{id}',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Delete a chat. The messages stay for 30 days and an admin can restore it.',
	request: { headers: workspaceIdHeader, params: idParamSchema },
	responses: {
		204: { description: 'Deleted' },
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Several people are in the chat and the caller did not start it',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(deleteConversationRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	// With more than one person in the chat, deleting takes it from the others too: only whoever
	// started it, or an admin, may. Everyone else leaves (the participants route).
	const participants = (await loadParticipantsByConversation(db, [id])).get(id) ?? []
	const people = participants.filter((p) => p.actorType === 'human')
	if (people.length > 1 && row.conversation.createdBy !== callerId) {
		if (!isAdminRole(await getWorkspaceRole(db, callerId, workspaceId))) {
			return c.json(
				createApiError(
					'FORBIDDEN',
					'Only the person who started this chat or an admin can delete it for everyone. Leave the chat instead.',
				),
				403,
			)
		}
	}

	// A row, never a DELETE: the messages cascade from the chat and must stay restorable. The
	// conditional update makes a second call a no-op.
	const [deleted] = await db
		.update(conversations)
		.set({ deletedAt: sql`now()`, deletedBy: callerId, updatedAt: new Date() })
		.where(and(eq(conversations.id, id), isNull(conversations.deletedAt)))
		.returning({ id: conversations.id })
	if (!deleted) return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)

	for (const p of participants) evictListReadsFor(p.actorId)
	forgetConversationParticipants(id)
	await recordEvent(db, {
		workspaceId,
		actorId: callerId,
		action: 'conversation_deleted',
		entityType: 'conversation',
		entityId: id,
		data: { participant_count: participants.length },
	})

	return c.body(null, 204)
}) as RouteHandler<typeof deleteConversationRoute, Env>)

// POST /:id/restore - Bring a deleted chat back (owner or admin, within 30 days)
const restoreConversationRoute = createRoute({
	method: 'post',
	path: '/{id}/restore',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Restore a chat deleted in the last 30 days (owner or admin)',
	request: { headers: workspaceIdHeader, params: idParamSchema },
	responses: {
		200: {
			content: { 'application/json': { schema: z.object({ id: z.string().uuid() }) } },
			description: 'Restored',
		},
		403: { content: { 'application/json': { schema: errorSchema } }, description: 'Not an admin' },
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Not found, not deleted, or deleted more than 30 days ago',
		},
		409: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'A new chat took its place',
		},
	},
})

app.openapi(restoreConversationRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')

	if (!isAdminRole(await getWorkspaceRole(db, callerId, workspaceId))) {
		return c.json(
			createApiError('FORBIDDEN', 'Only a workspace owner or admin can restore a chat'),
			403,
		)
	}

	let restored: { id: string } | undefined
	try {
		// In a transaction of its own (a savepoint when the request already runs in one): a failed
		// statement that is only caught would still fail the request's transaction at the end.
		;[restored] = await db.transaction((tx) =>
			tx
				.update(conversations)
				.set({ deletedAt: null, deletedBy: null, updatedAt: new Date() })
				.where(
					and(
						eq(conversations.id, id),
						eq(conversations.workspaceId, workspaceId),
						isNotNull(conversations.deletedAt),
						gt(conversations.deletedAt, chatRestoreCutoff()),
					),
				)
				.returning({ id: conversations.id }),
		)
	} catch (err) {
		// The DM or subject chat was made again after the delete, and the unique index holds it.
		const code =
			(err as { code?: string; cause?: { code?: string } }).code ??
			(err as { cause?: { code?: string } }).cause?.code
		if (code === '23505') {
			return c.json(
				createApiError('CONFLICT', 'A new chat with the same people or subject already exists'),
				409,
			)
		}
		throw err
	}
	if (!restored) {
		return c.json(
			createApiError('NOT_FOUND', 'No deleted chat with this id that can still be restored'),
			404,
		)
	}

	const participants = (await loadParticipantsByConversation(db, [id])).get(id) ?? []
	for (const p of participants) evictListReadsFor(p.actorId)
	forgetConversationParticipants(id)
	await recordEvent(db, {
		workspaceId,
		actorId: callerId,
		action: 'conversation_restored',
		entityType: 'conversation',
		entityId: id,
		data: {},
	})

	return c.json({ id })
}) as RouteHandler<typeof restoreConversationRoute, Env>)

// POST /:id/archive - Archive or unarchive a chat for the caller, for agents that judged it done.
// The guard lives here, not in the tool: a chat whose newest message is from a person nobody has
// answered is never archived, so a heartbeat cannot hide a question. Unarchive is always allowed.
const archiveChatRoute = createRoute({
	method: 'post',
	path: '/{id}/archive',
	tags: ['Conversations'],
	summary: 'Archive or unarchive a chat for the caller',
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
		body: {
			content: {
				'application/json': { schema: z.object({ archived: z.boolean().default(true) }) },
			},
		},
	},
	responses: {
		200: {
			content: { 'application/json': { schema: z.object({ archived: z.boolean() }) } },
			description: 'The caller state after the change',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
		409: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'The newest message is from a person and has no reply',
		},
	},
})

app.openapi(archiveChatRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')
	const { archived } = c.req.valid('json')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	if (archived) {
		const [latestMessage] = await db
			.select({ actorId: messages.actorId })
			.from(messages)
			.where(
				and(
					eq(messages.conversationId, id),
					eq(messages.kind, 'message'),
					isNull(messages.deletedAt),
				),
			)
			.orderBy(desc(messages.id))
			.limit(1)
		// The author is read by id on the owner connection when there is one: on the runtime login
		// an actor is visible only while it is a member of the workspace, and an author that has
		// since left would hide its message and let an unanswered person's message be archived.
		const [latest] = latestMessage
			? await (c.get('systemDb') ?? db)
					.select({ actorType: actors.type })
					.from(actors)
					.where(eq(actors.id, latestMessage.actorId))
					.limit(1)
			: []
		if (latest?.actorType === 'human') {
			return c.json(
				createApiError(
					'CONFLICT',
					'The newest message in this chat is from a person and has no reply yet, so it was not archived. Answer it first.',
				),
				409,
			)
		}
	}

	await db
		.update(conversationParticipants)
		.set({ archived, updatedAt: new Date() })
		.where(
			and(
				eq(conversationParticipants.conversationId, id),
				eq(conversationParticipants.actorId, callerId),
			),
		)

	await recordEvent(db, {
		workspaceId,
		actorId: callerId,
		action: 'conversation_participant_state_updated',
		entityType: 'conversation',
		entityId: id,
		data: { archived, via: 'archive_chat' },
	})

	return c.json({ archived })
}) as RouteHandler<typeof archiveChatRoute, Env>)

export default app
