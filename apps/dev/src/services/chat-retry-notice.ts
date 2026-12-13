/**
 * chat-retry-notice.ts — §7.8 chat-resume interim message.
 *
 * When a chat session ends on a Claude usage limit and a retry is scheduled,
 * settleSession posts this note into the conversation right away, so the
 * person sees when the answer will come instead of a silent gap. It is a
 * 'system' message (a divider in the chat): it wakes no agent and is not
 * mirrored onto an object as a comment.
 *
 * A chat session that fails with no retry scheduled gets postFailureNotice instead, so the
 * person is never left with a silent chat.
 */

import { createHash } from 'node:crypto'
import type { Database } from '@maskin/db'
import { messages } from '@maskin/db/schema'
import { and, eq, sql } from 'drizzle-orm'

import { CHAT_RESUME_INTERIM_MESSAGE_ENABLED } from '../config/chat-resume'
import { logger } from '../lib/logger'
import { insertConversationMessage } from './conversation-messages'

const DAY_MS = 24 * 60 * 60 * 1000

/** Why the retry was queued: Claude's usage limit, or a start the agent server never accepted. */
export type RetryNoticeCause = 'usage_limit' | 'start_failed'

/** "17:30 UTC" within a day, "Oct 31, 14:00 UTC" further out. */
export function buildRetryNotice(
	retryAt: Date,
	now: Date = new Date(),
	cause: RetryNoticeCause = 'usage_limit',
): string {
	const hhmm = retryAt.toISOString().slice(11, 16)
	const when =
		retryAt.getTime() - now.getTime() > DAY_MS
			? `${retryAt.toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}, ${hhmm} UTC`
			: `${hhmm} UTC`
	const lead =
		cause === 'start_failed' ? 'The agent could not be started.' : 'Claude is at its usage limit.'
	return `${lead} Your last message will be tried again at ${when}.`
}

/** Best-effort: a failed note must never fail the settle that called it. */
export async function postRetryNotice(
	db: Database,
	args: {
		conversationId: string
		workspaceId: string
		actorId: string
		retryAt: Date
		cause?: RetryNoticeCause
	},
): Promise<void> {
	if (!CHAT_RESUME_INTERIM_MESSAGE_ENABLED) return
	try {
		await insertConversationMessage(db, {
			conversationId: args.conversationId,
			workspaceId: args.workspaceId,
			actorId: args.actorId,
			content: buildRetryNotice(args.retryAt, new Date(), args.cause),
			metadata: null,
			sessionId: null,
			kind: 'system',
		})
	} catch (err) {
		logger.warn('Failed to post retry notice to chat', {
			conversationId: args.conversationId,
			error: String(err),
		})
	}
}

const FAILURE_REASON_MAX_CHARS = 500

/** What a person reads when a chat run failed and nothing will retry it. */
export function buildFailureNotice(humanMessage: string | null | undefined): string {
	const lead = 'The agent did not answer your last message.'
	const reason = (humanMessage ?? '').replace(/\s+/g, ' ').trim()
	if (!reason)
		return `${lead} It stopped before it could reply. Send your message again to try once more.`
	const clipped =
		reason.length > FAILURE_REASON_MAX_CHARS
			? `${reason.slice(0, FAILURE_REASON_MAX_CHARS - 1)}…`
			: reason
	return `${lead} ${clipped}`
}

/**
 * A chat session settled as failed and no retry is scheduled: tell the person in the chat.
 *
 * Posted as the agent's failed-turn notice (source final_output, is_error), the same flag the turn
 * finalizer uses, so the chat reopens on the person's list and they are notified. One per session:
 * the (session, dedupe_key) unique index drops a second post, and an already-posted failed turn
 * for the session counts as the notice. Best-effort like the retry notice.
 */
export async function postFailureNotice(
	db: Database,
	args: {
		conversationId: string
		workspaceId: string
		actorId: string
		sessionId: string
		humanMessage?: string | null
	},
): Promise<void> {
	try {
		const [turnFailure] = await db
			.select({ id: messages.id })
			.from(messages)
			.where(
				and(
					eq(messages.conversationId, args.conversationId),
					eq(messages.sessionId, args.sessionId),
					sql`(${messages.metadata}->'final_output'->>'is_error') = 'true'`,
				),
			)
			.limit(1)
		if (turnFailure) return
		await insertConversationMessage(db, {
			conversationId: args.conversationId,
			workspaceId: args.workspaceId,
			actorId: args.actorId,
			content: buildFailureNotice(args.humanMessage),
			metadata: {
				source: 'final_output',
				final_output: {
					dedupe_key: createHash('sha256')
						.update(`session_failed:${args.sessionId}`)
						.digest('hex')
						.slice(0, 32),
					is_error: true,
					error_kind: 'permanent',
				},
			},
			sessionId: args.sessionId,
		})
	} catch (err) {
		logger.warn('Failed to post failure notice to chat', {
			conversationId: args.conversationId,
			sessionId: args.sessionId,
			error: String(err),
		})
	}
}
