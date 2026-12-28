import type { Database } from '@maskin/db'
import { sessions } from '@maskin/db/schema'
import { and, desc, eq, isNull } from 'drizzle-orm'
import { logger } from '../lib/logger'
import { ownerDbFor } from '../lib/request-scope'
import { continueEndedSession } from './session-continue'
import { TERMINAL_STATUSES } from './session-lifecycle'
import type { SessionManager } from './session-manager'

/**
 * What became of a reply posted in a thread that holds a sub-chat.
 *  - live: the sub-chat's agent is running, so the reply went into it.
 *  - continued: the sub-chat had ended, so the reply started a follow-up session.
 *  - held: the sub-chat's session is still starting, so the reply waits and is delivered once
 *    the session runs (or follows up if it ended without running).
 *  - not_delivered: the agent could not take it right now; the reply is in the thread
 *    but the agent has not seen it.
 */
export type ThreadReplyDelivery =
	| { mode: 'live'; session_id: string }
	| { mode: 'continued'; session_id: string; previous_session_id: string }
	| { mode: 'held'; session_id: string }
	| { mode: 'not_delivered'; session_id: string; reason: string }

/** A delivery plus the agent it went to, so the caller can keep the chat responder from waking that agent a second time. */
export type RoutedThreadReply = { delivery: ThreadReplyDelivery; agentId: string }

/** Statuses of a session that is on its way to running: a reply to it is held, not refused. */
const STARTING_STATUSES: readonly string[] = ['pending', 'queued', 'starting']

/** How long a held reply waits for its session to start, and how often it looks. */
export const HELD_REPLY_MAX_WAIT_MS = 10 * 60_000
export const HELD_REPLY_POLL_MS = 2_000

interface RoutingDeps {
	db: Database
	sessionManager: SessionManager
	/** Replaceable so a test can cover the routing without launching a container. */
	continueSession?: typeof continueEndedSession
	/** Replaceable so a test can hold a reply without waiting in real time. */
	heldReply?: { maxWaitMs?: number; pollMs?: number }
}

/**
 * A reply in the thread under a message that a sub-chat hangs from goes to that
 * sub-chat's agent, the way the thread's own composer sends it: written into the
 * session while it runs, or a follow-up session once it has ended. Without this a
 * reply posted through the API or the MCP lands in the thread as text nobody acts on.
 *
 * Returns null when the thread holds no sub-chat for the reply to go to, or when the
 * replier is that sub-chat's own agent (an agent talking in its own thread must not
 * be fed its own words back).
 *
 * Who the reply is for decides too. A reply that tags anyone goes only to a sub-chat whose
 * agent is among the tagged: the replier named who they are talking to, and the reply must
 * not start anyone else. A reply that tags nobody goes only to a real sub-chat (one started
 * with create_sub_chat), never to a run that a comment mention woke: that run only hangs from
 * the message to show its card, and nobody addressed it.
 *
 * The caller has already checked that `actorId` is in the conversation and that the
 * root message is a top-level message of it. That is the same entitlement the
 * follow-up route gives: anyone in the chat holding the message the sub-chat was
 * handed off from.
 */
export async function routeThreadReplyToSubSession(
	deps: RoutingDeps,
	args: {
		workspaceId: string
		rootMessageId: number
		actorId: string
		content: string
		/** The actors the reply tags. */
		mentions?: string[]
	},
): Promise<RoutedThreadReply | null> {
	const { db } = deps

	// A sub-chat is a session with no conversation of its own, hung from a message. The
	// newest one is the live end of the thread: each follow-up hangs from the same message.
	const [latest] = await db
		.select()
		.from(sessions)
		.where(
			and(
				eq(sessions.workspaceId, args.workspaceId),
				eq(sessions.spawnedByMessageId, args.rootMessageId),
				isNull(sessions.conversationId),
			),
		)
		.orderBy(desc(sessions.createdAt), desc(sessions.id))
		.limit(1)
	if (!latest) return null
	if (latest.actorId === args.actorId) return null
	const delivery = await deliverToSubSession(deps, latest, args)
	return delivery ? { delivery, agentId: latest.actorId } : null
}

async function deliverToSubSession(
	deps: RoutingDeps,
	latest: typeof sessions.$inferSelect,
	args: { workspaceId: string; actorId: string; content: string; mentions?: string[] },
): Promise<ThreadReplyDelivery | null> {
	const { sessionManager } = deps
	const continueSession = deps.continueSession ?? continueEndedSession
	const mentions = args.mentions ?? []
	if (mentions.length > 0) {
		if (!mentions.includes(latest.actorId)) return null
	} else if ((latest.config as { mention?: unknown } | null)?.mention) {
		return null
	}

	if (latest.status === 'running' && latest.interactive) {
		try {
			await sessionManager.writeInput(
				latest.id,
				{ type: 'user', message: { role: 'user', content: args.content } },
				undefined,
				undefined,
				// Who typed it, so the run can be read back with each message credited to its author.
				{ maskin_actor_id: args.actorId },
			)
			return { mode: 'live', session_id: latest.id }
		} catch (err) {
			logger.warn('Could not write a thread reply into its sub-chat', {
				session_id: latest.id,
				error: String(err),
			})
			return {
				mode: 'not_delivered',
				session_id: latest.id,
				reason: err instanceof Error ? err.message : String(err),
			}
		}
	}

	if ((TERMINAL_STATUSES as readonly string[]).includes(latest.status)) {
		try {
			const started = await continueSession(latest, {
				workspaceId: args.workspaceId,
				actorId: args.actorId,
				content: args.content,
			})
			return { mode: 'continued', session_id: started.sessionId, previous_session_id: latest.id }
		} catch (err) {
			logger.warn('Could not start a follow-up for a thread reply', {
				session_id: latest.id,
				error: String(err),
			})
			return {
				mode: 'not_delivered',
				session_id: latest.id,
				reason: err instanceof Error ? err.message : String(err),
			}
		}
	}

	if (STARTING_STATUSES.includes(latest.status)) {
		// Not waited for: the start can take minutes and the reply is already posted.
		// The wait outlives the request: its transaction is closed by then, so the polling reads on
		// the owner connection (lib/request-scope.ts). The reply is already posted.
		void deliverHeldReply({ ...deps, db: ownerDbFor(deps.db) }, latest.id, args).catch(
			(err: unknown) =>
				logger.error('Held thread reply failed', { session_id: latest.id, error: String(err) }),
		)
		return { mode: 'held', session_id: latest.id }
	}

	return {
		mode: 'not_delivered',
		session_id: latest.id,
		reason: `The agent's session is ${latest.status}, so it cannot take a message yet. Post again once it is running or has ended.`,
	}
}

/**
 * Waits for a session that is still starting, then delivers the reply the way a reply to a
 * live or ended session would have been: written into it once it runs, or a follow-up once
 * it ended. Gives up (logged) when the session is still not running after the wait.
 */
async function deliverHeldReply(
	deps: RoutingDeps,
	sessionId: string,
	args: { workspaceId: string; actorId: string; content: string },
): Promise<void> {
	const { db, sessionManager } = deps
	const continueSession = deps.continueSession ?? continueEndedSession
	const maxWaitMs = deps.heldReply?.maxWaitMs ?? HELD_REPLY_MAX_WAIT_MS
	const pollMs = deps.heldReply?.pollMs ?? HELD_REPLY_POLL_MS
	const deadline = Date.now() + maxWaitMs
	while (Date.now() <= deadline) {
		const [row] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1)
		if (!row) return
		if (row.status === 'running' && row.interactive) {
			await sessionManager.writeInput(
				sessionId,
				{ type: 'user', message: { role: 'user', content: args.content } },
				undefined,
				undefined,
				{ maskin_actor_id: args.actorId },
			)
			return
		}
		if ((TERMINAL_STATUSES as readonly string[]).includes(row.status)) {
			await continueSession(row, args)
			return
		}
		if (!STARTING_STATUSES.includes(row.status)) break
		await new Promise((resolve) => setTimeout(resolve, pollMs))
	}
	logger.warn('Held thread reply not delivered: session did not start in time', {
		session_id: sessionId,
	})
}
