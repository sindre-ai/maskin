import type { Database, Transaction } from '@maskin/db'
import { actors, conversationParticipants, conversations, messages } from '@maskin/db/schema'
import type { MessageMetadata, MessageRelay } from '@maskin/shared'
import { and, eq, isNull } from 'drizzle-orm'
import { maybeTrackOnboardingFirstResult } from '../lib/analytics/onboarding-events'
import { postComment } from '../lib/comments'
import { fileIdsInText, linkFilesToConversation } from '../lib/conversation-file-links'
import { recordEvent } from '../lib/events/record-event'
import { logger } from '../lib/logger'
import { isNotSupportRelayActor } from '../lib/support-relay-marker'
import { resolveCardFromAnswerMessage } from './card-resolution'
import { messageNeedsPerson, reopenArchivedChat } from './chat-needs-person'
import { notifyChatMention, notifyChatReply, resolveAnsweredQuestions } from './chat-notifications'
import { type TeamCopy, relaySupportMessage } from './support-relay'

export type InsertConversationMessageArgs = {
	conversationId: string
	workspaceId: string
	/** The author — human or agent; role is derived from actors.type. */
	actorId: string
	content: string
	metadata: (MessageMetadata & { relay?: MessageRelay }) | null
	sessionId: string | null
	kind?: 'message' | 'system'
	/** Reply in the thread rooted at this message id; null/absent for a top-level message. */
	threadRootId?: number | null
	/** With threadRootId: also show the reply in the main timeline. */
	threadAlsoInChannel?: boolean
	/** Do not copy a message of an object's chat onto the object as a comment (a call receipt is not something said). */
	skipObjectMirror?: boolean
	/** Do not copy this message to the other half of a support-chat pair (set by the relay itself, never by a caller). */
	skipRelay?: boolean
	/**
	 * Called once when this message is a customer's and was freshly copied into our copy of the
	 * support chat. Only the post route passes it, because only it holds the session manager that
	 * can wake Customer Success. Insert itself never wakes anyone.
	 */
	onCopiedToTeam?: (copy: TeamCopy) => Promise<void> | void
}

export type InsertedConversationMessage = typeof messages.$inferSelect

/** The file ids a message's metadata lists as attachments; anything malformed is skipped. */
export function attachedFileIds(metadata: unknown): string[] {
	const list = (metadata as { attachments?: unknown } | null | undefined)?.attachments
	if (!Array.isArray(list)) return []
	return list.flatMap((a) =>
		typeof (a as { file_id?: unknown })?.file_id === 'string'
			? [(a as { file_id: string }).file_id]
			: [],
	)
}

/**
 * The mechanics of putting a message into a conversation: insert the row, bump
 * the conversation's denormalized `lastMessageAt`, and log the `message_posted`
 * event that drives the audit trail and SSE invalidation.
 *
 * Shared by the POST /conversations/:id/messages route (human + MCP-authored
 * messages) and the interactive turn finalizer (an agent's auto-posted
 * end-of-turn output), so the three writes can't drift apart between them.
 *
 * Deliberately does NOT run route policy — @mention auto-join, auto-titling,
 * and `evaluateAndRespond` stay with the route. That omission is what makes an
 * auto-posted final output structurally incapable of waking another agent.
 *
 * Takes a Database or a Transaction, so a caller holding a lock (the proactive
 * message service) can insert inside its own transaction.
 *
 * Returns null when the insert was suppressed by a unique constraint — the
 * finalizer's dedupe key. Callers that can't conflict should treat null as an
 * error.
 */
export async function insertConversationMessage(
	db: Database | Transaction,
	args: InsertConversationMessageArgs,
): Promise<InsertedConversationMessage | null> {
	const [created] = await db
		.insert(messages)
		.values({
			conversationId: args.conversationId,
			actorId: args.actorId,
			content: args.content,
			metadata: args.metadata,
			sessionId: args.sessionId,
			...(args.kind ? { kind: args.kind } : {}),
			...(args.threadRootId ? { threadRootId: args.threadRootId } : {}),
			...(args.threadRootId && args.threadAlsoInChannel ? { threadAlsoInChannel: true } : {}),
		})
		.onConflictDoNothing()
		.returning()

	if (!created) return null

	await db
		.update(conversations)
		.set({ lastMessageAt: created.createdAt ?? new Date(), updatedAt: new Date() })
		.where(eq(conversations.id, args.conversationId))

	// The first draft of the sign-up chat's first job (onboarding_first_result). Only a message that
	// carries the draft line reads anything; the call never throws.
	if ((args.kind ?? 'message') === 'message') {
		await maybeTrackOnboardingFirstResult(db, {
			workspaceId: args.workspaceId,
			conversationId: args.conversationId,
			authorId: args.actorId,
			content: args.content,
		})
	}

	// A question, request card or failed-turn notice needs the person: a chat they marked Done comes
	// back to their list before anything is pushed for it.
	if ((args.kind ?? 'message') === 'message' && messageNeedsPerson(args.metadata)) {
		await reopenArchivedChat(db, args.conversationId)
	}

	await recordEvent(db, {
		workspaceId: args.workspaceId,
		actorId: args.actorId,
		action: 'message_posted',
		entityType: 'conversation',
		entityId: args.conversationId,
		data: {
			message_id: created.id,
			author_actor_id: args.actorId,
			...(args.threadRootId ? { thread_root_id: args.threadRootId } : {}),
		},
	})

	// Every file attached to a message belongs to the chat. An agent that shares a file by its
	// link in the text (a render, a preview) has put that file in this chat too, but only a
	// message from a session counts for that, so a person pasting a link links nothing. Best
	// effort: the link write never fails the message.
	await linkFilesToConversation(db, {
		workspaceId: args.workspaceId,
		conversationId: args.conversationId,
		fileIds: args.sessionId
			? [...attachedFileIds(args.metadata), ...fileIdsInText(args.content)]
			: attachedFileIds(args.metadata),
		createdBy: args.actorId,
		metadata: args.sessionId
			? { messageId: created.id, sessionId: args.sessionId }
			: { messageId: created.id },
	})

	if ((args.kind ?? 'message') === 'message' && !args.skipObjectMirror) {
		await mirrorAsObjectComment(db, {
			conversationId: args.conversationId,
			workspaceId: args.workspaceId,
			actorId: args.actorId,
			content: args.content,
			mentions: args.metadata?.mentions,
			messageId: created.id,
		})
	}

	// A person @mentioned in the message gets a push. Same fresh-insert guarantee
	// as below; auto-posted final outputs are left to notifyChatReply. This runs
	// BEFORE notifyChatReply on purpose: createChatNotifications skips a target
	// that already has a row for the message, so a person who is both mentioned
	// and in the thread gets the immediate mention push, not the delayed thread one.
	await notifyChatMention(db, {
		workspaceId: args.workspaceId,
		authorId: args.actorId,
		conversationId: args.conversationId,
		messageId: created.id,
		content: args.content,
		kind: args.kind,
		metadata: args.metadata,
		sessionId: args.sessionId,
		threadRootId: args.threadRootId ?? null,
	})

	// The single hook for "an agent replied": every auto-posted final output
	// (both InteractiveTurnFinalizer paths) lands here, and only a fresh insert
	// reaches this line, so a replayed log line cannot notify twice.
	await notifyChatReply(db, {
		workspaceId: args.workspaceId,
		authorId: args.actorId,
		conversationId: args.conversationId,
		messageId: created.id,
		content: args.content,
		kind: args.kind,
		metadata: args.metadata,
		sessionId: args.sessionId,
		threadRootId: args.threadRootId ?? null,
	})

	// The person replying in the chat answers any agent question waiting on them there.
	await resolveAnsweredQuestions(db, {
		workspaceId: args.workspaceId,
		conversationId: args.conversationId,
		answererId: args.actorId,
		messageId: created.id,
	})

	// A Not now or a Done on a request card: the card's own message records when and by whom.
	if (args.metadata?.card_answer) {
		await resolveCardFromAnswerMessage(db, {
			conversationId: args.conversationId,
			cardMessageId: args.metadata.card_answer.message_id,
			byActorId: args.actorId,
			at: created.createdAt ?? new Date(),
			outcome: args.metadata.card_answer.outcome,
		})
	}

	// A message in a support chat is copied to the other half of its pair. Last, so the message is
	// fully in (notified, answered) before anything else is written. A relay copy and a notice set
	// skipRelay, so a copy is never copied again. Never throws: the message is already saved.
	if (!args.skipRelay) {
		try {
			await relaySupportMessage(
				db,
				{
					id: created.id,
					conversationId: args.conversationId,
					workspaceId: args.workspaceId,
					actorId: args.actorId,
					content: args.content,
					metadata: args.metadata,
					kind: args.kind ?? 'message',
					threadRootId: args.threadRootId ?? null,
				},
				{ onCopiedToTeam: args.onCopiedToTeam },
			)
		} catch (err) {
			logger.error('Support relay copy failed', {
				conversationId: args.conversationId,
				messageId: created.id,
				error: String(err),
			})
		}
	}

	return created
}

/**
 * Whether a person is in the chat right now: a participant who has not left, of actor type human.
 * The hidden actor that carries a support chat's copied messages is typed human too but is not a
 * person, so it does not count.
 */
async function chatHasPerson(db: Database | Transaction, conversationId: string): Promise<boolean> {
	const [row] = await db
		.select({ actorId: conversationParticipants.actorId })
		.from(conversationParticipants)
		.innerJoin(actors, eq(actors.id, conversationParticipants.actorId))
		.where(
			and(
				eq(conversationParticipants.conversationId, conversationId),
				isNull(conversationParticipants.leftAt),
				eq(actors.type, 'human'),
				isNotSupportRelayActor(),
			),
		)
		.limit(1)
	return row !== undefined
}

/**
 * A chat about an object is where people now comment on it, but triggers, For You,
 * subscriptions and the Activity tab still read `commented` events. So a message in
 * an object's chat also lands as one, flagged `suppress_auto_dispatch`: the chat's
 * own responder already wakes the agents, and the comment dispatcher must not wake
 * them a second time. Event triggers still see it. Best effort: a failed mirror is
 * logged and never blocks the message.
 *
 * Only a chat with no person in it is copied (Magnus, 7 Dec 2026): when a person is talking in
 * the chat, their messages stay in the chat and do not flood the object's activity. The check
 * runs on every message, so a person who joins an agent-only chat stops the copying from then on,
 * and one who leaves starts it again. Comments already copied stay. The other direction, a
 * comment on the object shown in its chat, is unchanged (object-chat-sync).
 */
export async function mirrorAsObjectComment(
	db: Database | Transaction,
	msg: {
		conversationId: string
		workspaceId: string
		actorId: string
		content: string
		mentions?: string[]
		messageId: number
	},
): Promise<void> {
	// A message of only attachments has no words to mirror as a comment.
	if (msg.content.length === 0) return
	try {
		const [conversation] = await db
			.select({ subjectType: conversations.subjectType, subjectId: conversations.subjectId })
			.from(conversations)
			.where(eq(conversations.id, msg.conversationId))
			.limit(1)
		if (conversation?.subjectType !== 'object' || !conversation.subjectId) return
		if (await chatHasPerson(db, msg.conversationId)) return

		await postComment(db, {
			workspaceId: msg.workspaceId,
			actorId: msg.actorId,
			entityId: conversation.subjectId,
			content: msg.content,
			mentions: msg.mentions,
			metadata: {
				suppress_auto_dispatch: true,
				via_chat: { conversation_id: msg.conversationId, message_id: msg.messageId },
			},
		})
	} catch (err) {
		logger.error('Failed to mirror chat message as object comment', {
			conversationId: msg.conversationId,
			messageId: msg.messageId,
			error: String(err),
		})
	}
}
