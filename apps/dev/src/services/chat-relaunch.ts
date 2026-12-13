import type { Database } from '@maskin/db'
import { sessions } from '@maskin/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { logger } from '../lib/logger'
import { TERMINAL_STATUSES } from './session-lifecycle'
import type { SessionManager } from './session-manager'

/** How often the old session row is re-read while waiting for it to end. */
export const RELAUNCH_POLL_MS = 250
/** No terminal status by now counts as a failed stop (tech spec 5.2.4). */
export const RELAUNCH_TERMINAL_CAP_MS = 10_000

/** stopped: the old session is gone (or there was none). failed: it may still be running. */
export type RelaunchOutcome = 'stopped' | 'failed'

type SessionControl = Pick<SessionManager, 'stopSession' | 'findConversationSessionAnyActive'>

export interface RelaunchDeps {
	db: Database
	sessionManager: SessionControl
	/** Test seams. */
	sleep?: (ms: number) => Promise<void>
	now?: () => number
}

export interface RelaunchTarget {
	workspaceId: string
	/** The session the key was vaulted from; names the conversation and the agent. */
	originSessionId: string
	/**
	 * The agent to restart when it is not the one that asked (a tool server given to another
	 * agent). Its idle session in the same chat is stopped instead; none running means nothing to do.
	 */
	agentId?: string
}

const terminal: ReadonlySet<string> = new Set(TERMINAL_STATUSES)

// One relaunch in flight per (conversation, agent, thread). In-process on purpose: the
// sessions unique indexes (conversation, agent, thread) are the database backstop if a second
// process ever races this one.
const inFlight = new Map<string, Promise<RelaunchOutcome>>()

/**
 * Stops the session that holds a vaulted key in its env and waits until it has ended.
 * The respawn is not here: the client posts the redaction-marker message next, and the
 * conversation responder finds no active session and spawns a fresh one seeded with the
 * last 15 messages. pauseSession and resumeSession are never used: a pause snapshots a
 * local container, so pauseSession refuses a remote session.
 *
 * A second vault for the same (conversation, agent, thread) while one is in flight joins it
 * instead of stopping again.
 */
export async function relaunchChatSession(
	deps: RelaunchDeps,
	target: RelaunchTarget,
): Promise<RelaunchOutcome> {
	const origin = await loadOrigin(deps.db, target)
	if (!origin) return 'stopped'
	const key = lockKey(origin)
	const running = inFlight.get(key)
	if (running) return running
	return track(key, () => stopHoldingSession(deps, origin, true))
}

/**
 * Undo's half: waits for a relaunch in flight, then runs its own stop. No respawn, so
 * the next message starts a session that no longer has the key. Returns whether the
 * session is gone.
 */
export async function endSessionHoldingKey(
	deps: RelaunchDeps,
	target: RelaunchTarget,
): Promise<boolean> {
	const origin = await loadOrigin(deps.db, target)
	if (!origin) return true
	const key = lockKey(origin)
	const running = inFlight.get(key)
	if (running) await running.catch(() => undefined)
	return (await track(key, () => stopHoldingSession(deps, origin, false))) === 'stopped'
}

interface Origin {
	sessionId: string
	status: string
	actorId: string
	conversationId: string | null
	/** The thread the origin session answers in; null = the main chat. */
	threadRootId: number | null
	/** True when actorId is another agent than the origin session's: the origin itself is never the holder. */
	otherAgent: boolean
}

async function loadOrigin(db: Database, target: RelaunchTarget): Promise<Origin | null> {
	const [row] = await db
		.select({
			sessionId: sessions.id,
			status: sessions.status,
			actorId: sessions.actorId,
			conversationId: sessions.conversationId,
			threadRootId: sessions.threadRootId,
		})
		.from(sessions)
		.where(
			and(eq(sessions.id, target.originSessionId), eq(sessions.workspaceId, target.workspaceId)),
		)
		.limit(1)
	if (!row) return null
	if (target.agentId && target.agentId !== row.actorId) {
		return { ...row, actorId: target.agentId, threadRootId: null, otherAgent: true }
	}
	return { ...row, otherAgent: false }
}

function lockKey(origin: Origin): string {
	return `${origin.conversationId ?? origin.sessionId}:${origin.actorId}:${origin.threadRootId ?? ''}`
}

function track(key: string, run: () => Promise<RelaunchOutcome>): Promise<RelaunchOutcome> {
	const promise = run().finally(() => {
		if (inFlight.get(key) === promise) inFlight.delete(key)
	})
	inFlight.set(key, promise)
	return promise
}

async function stopHoldingSession(
	deps: RelaunchDeps,
	origin: Origin,
	followUpWillStart: boolean,
): Promise<RelaunchOutcome> {
	const holder = await findHolder(deps, origin)
	// Nothing running, or still queued: a queued session reads the key when it is
	// dispatched, and the vault already committed.
	if (!holder || holder.status === 'pending' || holder.status === 'queued') return 'stopped'

	// A helper has no chat to respawn it: the card's answer carries on in a follow-up (the
	// continue route). Mark the stop so the sender is not told a person stopped the helper.
	// Only when a follow-up will start: an undo or removal starts none, so the sender is told.
	const marked = followUpWillStart && !origin.conversationId
	if (marked) await setRelaunching(deps, holder.id, true)

	try {
		await deps.sessionManager.stopSession(holder.id)
	} catch (err) {
		// The message names the session id, never a secret. The old session keeps
		// running without the key, which is the safe direction.
		logger.warn('Relaunch: stopping the session failed', {
			sessionId: holder.id,
			error: err instanceof Error ? err.message : 'unknown',
		})
		// No follow-up follows a failed stop, and the helper's own ending must still reach its sender.
		if (marked) await setRelaunching(deps, holder.id, false)
		return 'failed'
	}
	if (await waitForTerminal(deps, holder.id)) return 'stopped'
	if (marked) await setRelaunching(deps, holder.id, false)
	return 'failed'
}

async function setRelaunching(deps: RelaunchDeps, sessionId: string, on: boolean) {
	await deps.db
		.update(sessions)
		.set({
			config: on
				? sql`jsonb_set(coalesce(${sessions.config}, '{}'::jsonb), '{relaunching}', 'true')`
				: sql`coalesce(${sessions.config}, '{}'::jsonb) - 'relaunching'`,
		})
		.where(eq(sessions.id, sessionId))
}

async function findHolder(
	deps: RelaunchDeps,
	origin: Origin,
): Promise<{ id: string; status: string } | null> {
	if (origin.conversationId) {
		const active = await deps.sessionManager.findConversationSessionAnyActive(
			origin.conversationId,
			origin.actorId,
			origin.threadRootId,
		)
		return active ? { id: active.id, status: active.status } : null
	}
	// A helper has no chat to look in: another agent has no session of its own to stop here.
	if (origin.otherAgent) return null
	return terminal.has(origin.status) ? null : { id: origin.sessionId, status: origin.status }
}

async function waitForTerminal(deps: RelaunchDeps, sessionId: string): Promise<boolean> {
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
	const now = deps.now ?? Date.now
	const deadline = now() + RELAUNCH_TERMINAL_CAP_MS
	for (;;) {
		const [row] = await deps.db
			.select({ status: sessions.status })
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)
		if (!row || terminal.has(row.status)) return true
		if (now() >= deadline) return false
		await sleep(RELAUNCH_POLL_MS)
	}
}
