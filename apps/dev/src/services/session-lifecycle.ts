import { randomUUID } from 'node:crypto'
import { and, eq, ne, notInArray, sql } from 'drizzle-orm'
/**
 * session-lifecycle.ts — the one entry point for starting AND ending a session.
 *
 * Every start-side wrapper (chat, triggers, REST, MCP, onboarding, self-spawn)
 * routes through startSession(). Every terminal `sessions.status` write in
 * apps/dev/src/** funnels through settleSession(). Per the tech spec §14 + §20,
 * this file is the ONLY module in apps/dev/src/** allowed to call the
 * underlying dispatch primitives — SessionDispatchQueue.enqueue(),
 * SessionDispatcher.dispatch/markDispatched, AgentServerClient.startSession(),
 * ContainerManager.create/start, and the legacy SessionManager.createSession()
 * / SessionManager.startSession(sessionId) — and the ONLY module allowed to
 * write a terminal `sessions.status`.
 *
 * A ts-morph guard test pins the start-side invariant; see
 * no-session-start-outside-lifecycle.guard.test.ts. A second guard test
 * (session-lifecycle.guard.test.ts) pins the terminal-status invariant.
 */
import { assertSessionModelAllowed } from '../lib/session-model'

import { revokeSessionKeys } from '@maskin/auth'
import type { Database } from '@maskin/db'
import { objects, sessions, workItemClaims, workItems } from '@maskin/db'
import type { SessionResult, SettleSource, StartedWork, TerminalOutcomeKind } from '@maskin/shared'

import {
	type AiGenerationOutcome,
	trackSessionAiGeneration,
} from '../lib/analytics/ai-generation-events'
import { trackFirstRunSettled } from '../lib/analytics/onboarding-funnel'
import { capturePosthogEvent } from '../lib/analytics/posthog'
import { evictBillingUsage } from '../lib/billing-usage-cache'
import { unclassifiedFingerprint } from '../lib/credit-classifier'
import { recordEvent } from '../lib/events/record-event'
import { LLM_ROUTE_MASKIN_PLAN, readRequestedModel } from '../lib/llm-routing'
import { logger } from '../lib/logger'
import { getSessionContextSize } from '../lib/session-context-size'
import { sessionMadeChange } from '../lib/session-made-change'
import { MAX_RETRY_ATTEMPTS } from '../lib/subscription-limit-reset'
import { assertInWorkspace } from '../lib/workspace-scope'
import { postFailureNotice, postRetryNotice } from './chat-retry-notice'
import { recordSessionAdmission } from './daily-budget-events'
import { returnDeferredHelpers, returnToSender } from './helper-return'
import { alertOwnersOnChatFailure, alertOwnersOncePerDay } from './run-death-alerts'
import { admitSessionStart } from './self-start-limits'
import type { CreateSessionParams, SessionManager } from './session-manager'
import { actOnVerdict } from './work-continue'
import { type PendingJudge, finishJudge, judgeAttemptFacts } from './work-judge'
import { describeStartedWork } from './work-read-service'
import {
	type PendingCause,
	type WorkItemParams,
	closeWorkItemForSession,
	failFollowUpDispatch,
	finishFollowUpDispatch,
	listFollowUpsToDispatch,
	mergeKeptPrompts,
	takeFollowUpForDispatch,
} from './work-service'

// ── Types (spec §14.1) ────────────────────────────────────────────────────

export type AwaitMode = 'none' | 'boot' | 'first-response' | 'terminal'

export type SessionLifecycleState =
	| 'queued'
	| 'waiting_for_machine'
	| 'starting'
	| 'running'
	| 'done'

export type SessionCallerKind =
	| 'chat'
	| 'trigger'
	| 'mcp-create-session'
	| 'mcp-run-agent'
	| 'rest'
	| 'internal'
	| 'plan-route'

export type SessionConfig = Record<string, unknown>

export interface StartSessionInput {
	workspaceId: string
	actorId: string
	callerKind: SessionCallerKind
	actionPrompt?: string
	config?: SessionConfig
	conversationId?: string
	triggerId?: string
	triggerSource?: string
	triggerType?: string
	sourceCommentEventId?: number
	/**
	 * The event that fired the trigger, for an event trigger's single-event start. Keys the work
	 * item so a replayed delivery of the same event is seen as the same start.
	 */
	sourceEventId?: number
	/**
	 * Set only by dispatchWorkFollowUp: the follow-up item this start runs. The item already exists
	 * and holds its claims, so the session links to it and no new record is written.
	 */
	existingWorkItemId?: string
	parentSessionId?: string
	/**
	 * The session that started this one (sessions.spawned_by_session_id), already
	 * authenticated by resolveSpawnLink(). Never pass a raw header value here.
	 */
	spawnedBySessionId?: string
	/**
	 * Handed-off strip anchors (bet/444b-handed-off-strip). Both optional; a
	 * spawn without them persists NULL and renders no strip.
	 */
	spawnedByMessageId?: number
	dependsOnSessionIds?: string[]
	retryOf?: string
	/** The work item the failed session carried, so the retry runs on the same claim (enforce only). */
	retryOfWorkItemId?: string
	/** The work item whose verdict was continue: this start is its next attempt (enforce only). */
	continueOfWorkItemId?: string
	attemptNumber?: number
	await?: AwaitMode
	awaitTimeoutMs?: number
	createdBy?: string
	autoStart?: boolean
	/**
	 * The object this session was started for (bet, task, insight, or any
	 * first-class object). Required-optional shape: every call site MUST pass
	 * it, either as a real value or as explicit null, so tsc catches a missed
	 * site. NULL is still a valid value (direct API creates, onboarding, cron
	 * triggers, conversation-only spawns). Persisted on the sessions row, read
	 * back by settleSession() for the session_failed event's
	 * data.initiated_from block (the object's type is looked up from this id
	 * there), and by every terminal runtime_session_ended emit as
	 * context_object_id.
	 */
	initiatedFromObjectId: string | null
}

export interface StartSessionHandle {
	sessionId: string
	state: SessionLifecycleState
	createdAt: Date
	awaitResult?: Promise<AwaitOutcome>
	/**
	 * The freshly-inserted sessions row. Present when startSession() actually
	 * inserted (the common case). Absent on an idempotency hit — the caller
	 * only receives sessionId/state/createdAt looked up off the existing row.
	 * Callers needing the full row (e.g. REST /api/sessions to serialize a 201
	 * body) should fetch by sessionId when this is undefined.
	 */
	session?: typeof sessions.$inferSelect
	/**
	 * What this start did to the attempt record: the attempt id and state, the session it runs in
	 * (null when it started none of its own) and the attempt it was queued behind. Absent only on an
	 * failed read.
	 */
	work?: StartedWork
}

export type AwaitOutcome =
	| { kind: 'reached'; state: 'starting' | 'running'; at: Date }
	| { kind: 'first-response'; message: { role: 'assistant'; content: string } }
	| { kind: 'settled'; settle: { status: string } }
	| { kind: 'timed-out'; lastKnownState: SessionLifecycleState; waitedMs: number }

export interface SessionLifecycleEvent {
	sessionId: string
	from: SessionLifecycleState | null
	to: SessionLifecycleState
	at: Date
	metadata?: { host?: 'local' | 'remote'; queueDepth?: number; settle?: { status: string } }
}

export type OutcomeStreamCallback = (event: SessionLifecycleEvent) => void

// ── Configuration (module-scoped singleton, wired once from index.ts) ─────

interface LifecycleDeps {
	db: Database
	sessionManager: SessionManager
}

let _deps: LifecycleDeps | null = null

export function configureSessionLifecycle(deps: LifecycleDeps): void {
	_deps = deps
}

function getDeps(): LifecycleDeps {
	if (!_deps) {
		throw new Error('session-lifecycle not configured; call configureSessionLifecycle() at startup')
	}
	return _deps
}

/** The configured session manager, or undefined where settleSession runs without lifecycle wiring (unit tests). */
function configuredSessionManager(): SessionManager | undefined {
	return _deps?.sessionManager
}

// ── startSession() (spec §14.2, §14.4, §14.5) ─────────────────────────────

const AWAIT_DEFAULT_TIMEOUT_MS: Record<Exclude<AwaitMode, 'none'>, number> = {
	boot: 90_000,
	'first-response': 30_000,
	terminal: 30 * 60 * 1000,
}

/**
 * The one entry point for creating and starting a session.
 *
 * Single-tx behaviour (delegated to SessionManager.createSession, then the
 * commit-8 lifecycle fields are stamped after):
 *   1. Pre-flight billing-cap + conversation-anchor.
 *   2. Insert row with schema-default session_state='queued', state_entered_at=NOW().
 *   3. Insert session_created event.
 *   4. Insert conversation->session spawned edge if conversationId set.
 *   5. Fire outcomeStreamCallback with {to:'queued'}.
 *
 * Then branches on input.await (defaults to 'none'). For every non-'none'
 * mode, an awaitResult promise is attached to the handle that resolves per
 * spec §14.4. The session itself keeps running past the timeout — timing out
 * only affects the caller's wait.
 */
export async function startSession(
	input: StartSessionInput,
	outcomeStreamCallback?: OutcomeStreamCallback,
): Promise<StartSessionHandle> {
	const { db, sessionManager } = getDeps()

	// Fail closed on the one id every caller supplies: the agent must be a member
	// of the workspace the session runs in. The session runs with that agent's own
	// key, prompt and tools, so a foreign agent id must never get this far. Throws
	// NotInWorkspaceError (404) before any row is written.
	await assertInWorkspace(db, input.workspaceId, { actors: [input.actorId] })

	// A model named for this one session must be one the workspace can run: refused here, in plain
	// words, before any row exists, so nothing starts on a different model.
	// A trigger's model was checked when the trigger was saved; a stored one that has since
	// stopped being runnable falls back to the agent's setting at launch instead.
	const requestedModel = readRequestedModel(input.config)
	if (requestedModel?.source === 'session') {
		await assertSessionModelAllowed(db, {
			workspaceId: input.workspaceId,
			agentId: input.actorId,
			model: requestedModel.model,
		})
	}

	// §14.5 — opt-in idempotency via input.config.idempotencyKey. Duplicate
	// submits from a jittery MCP client hit the same live row instead of
	// spawning a second session.
	const idempotencyKey = readIdempotencyKey(input.config)
	if (idempotencyKey) {
		const [existing] = await db
			.select({
				id: sessions.id,
				sessionState: sessions.sessionState,
				createdAt: sessions.createdAt,
				workItemId: sessions.workItemId,
			})
			.from(sessions)
			.where(
				and(
					eq(sessions.workspaceId, input.workspaceId),
					sql`${sessions.config}->>'idempotencyKey' = ${idempotencyKey}`,
				),
			)
			.limit(1)
		if (existing) {
			return {
				sessionId: existing.id,
				state: (existing.sessionState as SessionLifecycleState) ?? 'queued',
				createdAt: existing.createdAt ?? new Date(),
				work: await describeStartedWork(db, {
					sessionId: existing.id,
					workItemId: existing.workItemId ?? null,
				}).catch(() => undefined),
			}
		}
	}

	const createdBy = input.createdBy ?? input.actorId

	// The gate on work agents start for themselves: labels why the session started and refuses a
	// self-started one over a cap, in back-off or over the agent's daily budget (throws
	// SessionNotAdmittedError before any row exists). Work that is not urgent while the workspace's
	// daily target is used up comes back with `hold` and is parked below. A session a person
	// started always passes.
	const admission = await admitSessionStart(db, {
		workspaceId: input.workspaceId,
		actorId: input.actorId,
		callerKind: input.callerKind,
		config: input.config,
		triggerType: input.triggerType,
		retryOf: input.retryOf,
		hasChat: belongsToChat(input),
		createdBy,
		initiatedFromObjectId: input.initiatedFromObjectId,
		humanFacing: isHumanFacing(input),
	})

	const params: CreateSessionParams = {
		actorId: input.actorId,
		actionPrompt: input.actionPrompt ?? '',
		config: {
			...withStartReason(withBackgroundDefaults(input), admission.reason),
			// Set on the row when it is made, so a held session never counts against the workspace
			// start limit, not even for the moment before it is parked.
			...(admission.hold ? { held: admission.hold } : {}),
		},
		triggerId: input.triggerId,
		triggerType: input.triggerType,
		triggerSource: input.triggerSource,
		sourceCommentEventId: input.sourceCommentEventId,
		createdBy,
		workItem: workItemParamsFor(input, admission.reason),
		// A held session is parked below instead of started; the rest start as the caller asked.
		autoStart: admission.hold ? false : input.autoStart,
		sourceSessionId: input.parentSessionId,
		spawnedBySessionId: input.spawnedBySessionId,
		initiatedFromObjectId: input.initiatedFromObjectId,
		spawnedByMessageId: input.spawnedByMessageId,
		dependsOnSessionIds: input.dependsOnSessionIds,
	}

	const session = await sessionManager.createSession(input.workspaceId, params)

	// The agent already has a live session on this object, so createSession made no row and returned
	// that one. It was admitted when it started: no hold, no second admission record, no patch.
	// Like an idempotency hit, the handle carries no fresh row.
	if (session.startDeduped) {
		return {
			sessionId: session.id,
			state: (session.sessionState as SessionLifecycleState) ?? 'queued',
			createdAt: session.createdAt ?? new Date(),
			// The start ran nothing of its own: it was queued behind the live session's attempt.
			work: {
				work_item_id: session.droppedWork?.workItemId ?? null,
				status: session.droppedWork?.workItemId ? 'coalesced' : null,
				session_id: null,
				coalesced_into: session.droppedWork?.coalescedInto ?? session.workItemId ?? null,
			},
		}
	}

	// Held at the daily limit: park the row, or start it as usual when it cannot be parked (no
	// dispatch queue, or the queue write failed): a gate that cannot hold must not stop work.
	const held =
		admission.hold !== undefined &&
		(await sessionManager.holdSession(session.id, new Date(admission.hold.until)))
	if (admission.hold && !held) {
		await releaseHeldMark(db, session.id)
		if (input.autoStart !== false) {
			sessionManager
				.startSession(session.id)
				.catch((err) =>
					logger.error('Session start failed', { sessionId: session.id, error: String(err) }),
				)
		}
	}

	// Daily budget: one admission event per start (admitted, or deferred when the session is held),
	// the record 1b is judged against. Best effort and not awaited: reporting must not slow the
	// start path. recordSessionAdmission never throws, so there is nothing to catch here.
	void recordSessionAdmission(db, {
		sessionId: session.id,
		workspaceId: input.workspaceId,
		actorId: input.actorId,
		triggerId: input.triggerId ?? null,
		callerKind: input.callerKind,
		humanFacing: isHumanFacing(input),
		startReason: admission.reason,
		selfStarted: admission.selfStarted,
		importance: admission.importance,
		decision: held ? 'deferred' : 'admitted',
		heldUntil: held ? admission.hold?.until : undefined,
	})

	// Commit-8 lifecycle fields set on the fresh row. session_state='queued'
	// and state_entered_at=NOW() are schema defaults; attempt_number defaults
	// to 1. Only patch when a non-default is supplied.
	if (input.attemptNumber !== undefined || input.retryOf) {
		const patch: Record<string, unknown> = {}
		if (input.attemptNumber !== undefined) patch.attemptNumber = input.attemptNumber
		if (input.retryOf) patch.retryOf = input.retryOf
		if (Object.keys(patch).length > 0) {
			await db.update(sessions).set(patch).where(eq(sessions.id, session.id))
		}
	}

	if (outcomeStreamCallback) {
		try {
			outcomeStreamCallback({
				sessionId: session.id,
				from: null,
				to: 'queued',
				at: new Date(),
			})
		} catch (err) {
			logger.warn('outcomeStreamCallback threw on queued transition', {
				sessionId: session.id,
				error: String(err),
			})
		}
	}

	const initialState =
		((session as { sessionState?: SessionLifecycleState }).sessionState as
			| SessionLifecycleState
			| undefined) ?? 'queued'

	const handle: StartSessionHandle = {
		sessionId: session.id,
		state: initialState,
		createdAt: session.createdAt ?? new Date(),
		session,
		// A read that fails must not fail a start that already happened: the caller gets the fields
		// empty rather than an error.
		work: await describeStartedWork(db, {
			sessionId: session.id,
			workItemId: session.workItemId ?? null,
		}).catch(() => ({
			work_item_id: session.workItemId ?? null,
			status: null,
			session_id: session.id,
			coalesced_into: null,
		})),
	}

	const awaitMode = input.await ?? 'none'
	if (awaitMode !== 'none') {
		const awaitResult = pollForAwait(session.id, awaitMode, input.awaitTimeoutMs)
		// Callers that never read awaitResult (e.g. conversation-responder) must
		// not turn a poll failure into a process-killing unhandled rejection.
		// Callers that do await it still see the rejection.
		awaitResult.catch((err) => {
			logger.warn('startSession: awaitResult poll failed', {
				sessionId: session.id,
				awaitMode,
				error: String(err),
			})
		})
		handle.awaitResult = awaitResult
	}

	return handle
}

/**
 * Starts the follow-up item of starts that were kept while a session ran (enforce). The item is
 * taken in one statement, so a settle and the self-heal pass cannot both start it. Its session is
 * one start that carries every kept prompt. A refused or failed start leaves the item waiting; it
 * is retried until its attempt cap. Returns whether a session start was attempted.
 */
export async function dispatchWorkFollowUp(db: Database, workItemId: string): Promise<boolean> {
	const taken = await takeFollowUpForDispatch(db, workItemId)
	if (!taken) return false
	const causes: PendingCause[] = taken.causes
	try {
		const withTrigger = causes.find((c) => c.trigger_id)
		const lastComment = [...causes].reverse().find((c) => c.comment_event_id !== null)
		const covers = [...new Set(causes.flatMap((c) => c.covers_object_ids))]
		const handle = await startSession({
			workspaceId: taken.workspaceId,
			actorId: taken.assigneeActorId,
			callerKind: (causes[0]?.caller_kind as SessionCallerKind | null) ?? 'rest',
			actionPrompt: mergeKeptPrompts(causes),
			config: {
				follow_up_of_work_item_id: taken.parentWorkItemId,
				...(covers.length > 0 ? { covers_object_ids: covers } : {}),
			},
			triggerId: withTrigger?.trigger_id ?? undefined,
			triggerType: withTrigger?.trigger_type ?? undefined,
			triggerSource: withTrigger?.trigger_source ?? undefined,
			sourceCommentEventId: lastComment?.comment_event_id ?? undefined,
			createdBy: causes[0]?.created_by ?? undefined,
			existingWorkItemId: taken.id,
			initiatedFromObjectId: taken.objectId,
		})
		if (!handle.session) {
			// The start was kept again instead of running: this follow-up has nothing left to do.
			await db.transaction(async (tx) => {
				await tx
					.update(workItems)
					.set({ state: 'coalesced', closedAt: new Date(), updatedAt: new Date() })
					.where(eq(workItems.id, taken.id))
				await tx.delete(workItemClaims).where(eq(workItemClaims.workItemId, taken.id))
			})
			return true
		}
		await finishFollowUpDispatch(db, taken.id, causes.length)
		return true
	} catch (err) {
		logger.warn('work.follow_up_start_failed', { workItemId: taken.id, error: String(err) })
		await failFollowUpDispatch(db, taken.id, err)
		return true
	}
}

/** Starts the follow-ups that are waiting with no session. Run by the self-heal pass. */
export async function dispatchWaitingWorkFollowUps(db: Database): Promise<number> {
	const ids = await listFollowUpsToDispatch(db)
	let started = 0
	for (const id of ids) {
		if (await dispatchWorkFollowUp(db, id)) started += 1
	}
	return started
}

/**
 * Why a start happened, as a work item cause. The start reason says who asked; the input says
 * how the start arrived (a comment, a trigger, a plain call).
 */
export function workCauseFor(input: StartSessionInput, reason: string): WorkItemParams['cause'] {
	if (reason === 'continue') return 'continue'
	if (input.triggerType === 'cron') return 'trigger_cron'
	if (input.triggerType === 'reminder') return 'trigger_reminder'
	if (input.triggerType === 'event') return 'trigger_event'
	if (reason === 'sweep') return 'sla_stale'
	if (input.sourceCommentEventId !== undefined) {
		return reason === 'person' ? 'human_comment' : 'mention'
	}
	if (reason === 'agent_request' || reason === 'driver_wake' || reason === 'sent_back') {
		return 'handoff'
	}
	return 'manual'
}

/**
 * The dedup key of a start. Only keys that name the same delivery twice are shared: the comment
 * event and agent, the trigger and its event, the cron trigger and its minute. Everything else
 * gets a key of its own, so it is recorded and never mistaken for a replay.
 */
export function workDedupKeyFor(input: StartSessionInput, now: Date = new Date()): string {
	if (input.existingWorkItemId) return `followup-run:${input.existingWorkItemId}`
	// A retry is a new start for the same event: it must not read as a replay of the first.
	if (input.retryOf) return `start:${randomUUID()}`
	if (input.sourceCommentEventId !== undefined) {
		return `comment:${input.sourceCommentEventId}:${input.actorId}`
	}
	if (input.triggerId && input.triggerType === 'event' && input.sourceEventId !== undefined) {
		return `trigger:${input.triggerId}:event:${input.sourceEventId}`
	}
	if (input.triggerId && input.triggerType === 'cron') {
		return `cron:${input.triggerId}:${now.toISOString().slice(0, 16)}`
	}
	return `start:${randomUUID()}`
}

function workItemParamsFor(input: StartSessionInput, reason: string): WorkItemParams | undefined {
	// A chat turn belongs to its conversation, which already guards it (one live chat session
	// per agent and thread), so it carries no work item.
	if (belongsToChat(input)) return undefined
	return {
		cause: workCauseFor(input, reason),
		dedupKey: workDedupKeyFor(input),
		triggerId: input.triggerId,
		sourceEventId: input.sourceEventId,
		sourceCommentEventId: input.sourceCommentEventId,
		parentSessionId: input.parentSessionId,
		retryOfWorkItemId: input.retryOfWorkItemId,
		continueOfWorkItemId: input.continueOfWorkItemId,
		callerKind: input.callerKind,
		existingWorkItemId: input.existingWorkItemId,
	}
}

/** The session could not be held after all: take the mark off so it counts and starts as normal. */
async function releaseHeldMark(db: Database, sessionId: string): Promise<void> {
	await db
		.update(sessions)
		.set({ config: sql`${sessions.config} - 'held'` })
		.where(eq(sessions.id, sessionId))
		.catch((err) =>
			logger.warn('Failed to clear the held mark on a session that was not held', {
				sessionId,
				error: String(err),
			}),
		)
}

function belongsToChat(input: StartSessionInput): boolean {
	const config = input.config as { conversation?: unknown } | undefined
	return !!input.conversationId || !!config?.conversation
}

/**
 * Stamps why the session started, on every session. A session that belongs to a chat keeps the
 * rest of its config as given (the chat responder owns it); only the label is added, so a chat
 * turn counts as person-started in spend by kind.
 */
function withStartReason(config: SessionConfig | undefined, reason: string): SessionConfig {
	return { ...config, start_reason: reason }
}

/** Human-facing work: a chat turn, or anything that belongs to a conversation. */
function isHumanFacing(input: StartSessionInput): boolean {
	const config = input.config as { conversation?: unknown } | undefined
	return input.callerKind === 'chat' || !!input.conversationId || !!config?.conversation
}

/**
 * Background work (a trigger, a cron, a plain API call) runs as an interactive session that
 * ends on its result, like a helper: the person can read it as a chat and write into it, and
 * once it has ended a message starts a follow-up. A session that belongs to a chat is left as given.
 */
function withBackgroundDefaults(input: StartSessionInput): SessionConfig | undefined {
	const config = input.config
	const hasChat =
		!!input.conversationId || !!(config as { conversation?: unknown } | undefined)?.conversation
	// A session that belongs to a chat sets its own mode (the chat responder makes it interactive,
	// and at most one such session may be active per chat and agent), so it is left as given.
	if (hasChat) return config
	// Everything else is interactive, whatever the caller asked for, and ends on its result.
	return { ...config, interactive: true, stop_on_result: true }
}

function readIdempotencyKey(config: SessionConfig | undefined): string | undefined {
	if (!config) return undefined
	const key = (config as { idempotencyKey?: unknown }).idempotencyKey
	return typeof key === 'string' && key.length > 0 ? key : undefined
}

/**
 * Poll the session row for state transitions matching the caller's awaitMode.
 * Terminal (session_state='done') always resolves. Never kills the session on
 * timeout — the promise just resolves 'timed-out' and the session keeps running.
 */
async function pollForAwait(
	sessionId: string,
	mode: AwaitMode,
	timeoutMsOverride?: number,
): Promise<AwaitOutcome> {
	const { db } = getDeps()
	const timeoutMs = timeoutMsOverride ?? (mode === 'none' ? 0 : AWAIT_DEFAULT_TIMEOUT_MS[mode])
	const startedAt = Date.now()
	const pollMs = 500
	let lastState: SessionLifecycleState = 'queued'

	while (Date.now() - startedAt < timeoutMs) {
		const [row] = await db
			.select({ sessionState: sessions.sessionState, status: sessions.status })
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)
		if (!row) break
		const state = (row.sessionState as SessionLifecycleState) ?? 'queued'
		lastState = state
		if (state === 'done') {
			return { kind: 'settled', settle: { status: row.status } }
		}
		if (mode === 'boot' && (state === 'starting' || state === 'running')) {
			return { kind: 'reached', state, at: new Date() }
		}
		if (mode === 'first-response' && state === 'running') {
			return { kind: 'reached', state, at: new Date() }
		}
		await new Promise((r) => setTimeout(r, pollMs))
	}
	return {
		kind: 'timed-out',
		lastKnownState: lastState,
		waitedMs: Date.now() - startedAt,
	}
}

/**
 * The four statuses a row never leaves once settled. _driveToRunning() guards
 * its writes against them and the reaper's cutoffs exclude them, so a finished
 * row is never driven or reprocessed.
 */
export const TERMINAL_STATUSES = ['completed', 'failed', 'timeout', 'user_stopped'] as const

/**
 * Boot budget for a session in session_state='starting' — the reaper's
 * boot-stall cutoff (Commit 6, §16.2). Colocated here (not in session-manager)
 * because the driver in _driveToRunning() is the writer whose deadline this
 * represents: dispatcher retries top out around 8 seconds and a healthy
 * container/agent-server handshake finishes in single-digit seconds, so five
 * minutes is a comfortable ceiling that still catches a real stall long before
 * the old 10-minute zombie sweep would have.
 */
export const BOOT_STALL_MS = 5 * 60 * 1000

/**
 * How often _driveToRunning() rewrites driver_heartbeat_at while it is driving
 * a session from queued through starting to running. Read by the reaper's
 * queued-rescue cutoff (Commit 6, §16.3): a driver that crashes stops
 * heartbeating, the row's driver_heartbeat_at goes stale >60s, and the rescue
 * re-fires _driveToRunning() on the queued row.
 */
export const DRIVER_HEARTBEAT_INTERVAL_MS = 30 * 1000

/**
 * Internal: drive a queued session to running. Called from queue-drain paths
 * (e.g. SessionManager.startQueueDrain) and the reaper's queued-rescue cutoff.
 *
 * While driving, stamps driver_heartbeat_at every DRIVER_HEARTBEAT_INTERVAL_MS
 * so a crash of this process becomes observable to the reaper's queued-rescue
 * cutoff (§16.3): a row still in session_state='queued' with a stale
 * driver_heartbeat_at is one where the previous driver died before the state
 * ever transitioned, so re-firing here is safe.
 *
 * State transitions written here (§15.3): 'queued' → 'starting' before we
 * begin the dispatch, 'running' after startSession returns success. A failure
 * leaves the row in 'starting' so the reaper's boot-stall cutoff (§16.2)
 * settles it once past BOOT_STALL_MS — surfacing genuine startup failures
 * instead of masking them as an infinite queued-rescue loop.
 *
 * The dispatch fork (local docker vs remote agent-server) still lives in
 * SessionManager.startSession() per §14.3.
 */
export async function _driveToRunning(sessionId: string): Promise<void> {
	const { db, sessionManager } = getDeps()

	// Enter 'starting' before the dispatch — the reaper's boot-stall cutoff
	// (§16.2) measures state_entered_at from this write. A driver crash after
	// this point leaves state_entered_at pointing at a real starting instant
	// that the reaper can compare against BOOT_STALL_MS.
	await db
		.update(sessions)
		.set({ sessionState: 'starting', stateEnteredAt: new Date(), driverHeartbeatAt: new Date() })
		.where(and(eq(sessions.id, sessionId), notInArray(sessions.status, [...TERMINAL_STATUSES])))
		.catch((err) => {
			logger.warn('_driveToRunning failed to enter starting state', {
				sessionId,
				error: String(err),
			})
		})

	const interval = setInterval(() => {
		void stampDriverHeartbeat(db, sessionId).catch((err) => {
			logger.warn('driver_heartbeat_at interval stamp failed', {
				sessionId,
				error: String(err),
			})
		})
	}, DRIVER_HEARTBEAT_INTERVAL_MS)
	// Node's setInterval on a background loop must not keep the process alive
	// if this is the only outstanding timer (e.g. tests that never await the
	// dispatch).
	if (typeof interval.unref === 'function') interval.unref()

	try {
		await sessionManager.startSession(sessionId)
		// startSession returns normally when the workspace has no capacity: it
		// only parks the row at status='queued'. Nothing was dispatched, so the
		// row must not be advanced to 'running' — the reaper would later read a
		// containerless "running" row and fail it. Put it back to 'queued'; the
		// dispatch writers stamp 'running' once drainQueue really starts it.
		const [requeued] = await db
			.update(sessions)
			.set({ sessionState: 'queued', stateEnteredAt: new Date(), driverHeartbeatAt: null })
			.where(and(eq(sessions.id, sessionId), eq(sessions.status, 'queued')))
			.returning({ id: sessions.id })
		if (requeued) return

		// Reached 'running' successfully — clear heartbeat so the reaper's
		// stale-heartbeat check no longer applies to this row, and stamp the
		// transition so the wall-timeout cutoff measures 2h from here. Only a row
		// whose status is 'running' really started. A remote dispatch only hands
		// the row to the dispatch queue (status 'starting', session_state
		// 'waiting_for_machine') and returns while it waits for an agent-server
		// slot; stamping 'running' here would let idle-pause fail it as
		// containerless. The dispatcher stamps 'running' itself once it starts.
		await db
			.update(sessions)
			.set({ sessionState: 'running', stateEnteredAt: new Date(), driverHeartbeatAt: null })
			.where(and(eq(sessions.id, sessionId), eq(sessions.status, 'running')))
			.catch((err) => {
				logger.warn('_driveToRunning failed to enter running state', {
					sessionId,
					error: String(err),
				})
			})
	} catch (err) {
		logger.error('_driveToRunning failed', {
			sessionId,
			error: String(err),
		})
		throw err
	} finally {
		clearInterval(interval)
	}
}

async function stampDriverHeartbeat(db: Database, sessionId: string): Promise<void> {
	await db.update(sessions).set({ driverHeartbeatAt: new Date() }).where(eq(sessions.id, sessionId))
}

// ═══════════════════════════════════════════════════════════════════════════
// ─── SETTLE SIDE (Bet #1 Commit 2 — merged in from bet/add4d986 branch) ────
// ═══════════════════════════════════════════════════════════════════════════

export type { SettleSource, TerminalOutcomeKind }

/**
 * Why the session ended. Distinct from `TerminalOutcomeKind` (which decides the
 * row's `status`) — classification survives on the row and rides on the
 * `agent_session_completed` PostHog event, so downstream can tell an
 * `agent_completed` apart from a `sandbox_crash` even though both write
 * `status = 'failed'` or `'completed'`.
 */
export type TerminalClassification =
	| 'credit_exhaustion'
	| 'plan_cap'
	| 'failover'
	| 'idle_timeout'
	| 'wall_timeout'
	| 'dispatch_failure'
	| 'daily_budget'
	| 'startup_stalled'
	| 'sandbox_crash'
	| 'agent_completed'
	| 'agent_blocked'
	| 'human_stop'
	| 'reaper'
	| 'unknown'

export interface SettleUsage {
	inputTokens: number
	outputTokens: number
	cacheReadTokens?: number
	cacheCreationTokens?: number
	costUsd?: number
}

export interface SettleCliReport {
	exitCode?: number
	lastAssistant?: string
	tokensSummary?: unknown
}

export interface SettleOutcome {
	kind: TerminalOutcomeKind
	classification: TerminalClassification
	/** One-line human string, persisted on the row. */
	reason?: string
	/** Sandbox exit code when known. */
	exitCode?: number
	/** Last assistant turn / final summary. */
	resultText?: string
	/**
	 * Overlaid **additively** onto whatever the row already carries — never
	 * overwritten. Two writers arriving with partial usage both contribute,
	 * which is the anti-drop contract for the "usage lost on timeout" failure
	 * mode this bet is closing.
	 */
	usage?: SettleUsage
	/** Verbatim capture of the CLI's own completion report, if any. */
	cliReported?: SettleCliReport
	/** S3 key of the snapshot when `kind === 'pause'`. */
	snapshotKey?: string
	/** Structured provider-side failure reason (feeds `sessions.result`). */
	failureReason?: SessionResult['failure_reason']
	/** When the scheduler may retry a credit-exhausted session; written to `sessions.retry_at`. */
	retryAt?: Date
	/** Who called settle. */
	source: SettleSource
}

export type FinalStatus = 'completed' | 'failed' | 'timeout' | 'user_stopped' | 'paused'

export type StoppedSandboxOutcome = 'local' | 'remote' | 'skipped-none-live' | 'skipped-error'

export type PushedAgentFilesOutcome = 'ok' | 'skipped-no-workspace' | 'failed'

export interface SettleResult {
	sessionId: string
	finalStatus: FinalStatus
	/** True when the row was already in a terminal state before this call. */
	alreadySettled: boolean
	stoppedSandbox: StoppedSandboxOutcome
	pushedAgentFiles: PushedAgentFilesOutcome
	posthogEmitted: boolean
	events: {
		sessionTimeout?: number
		sessionFailed?: number
		sessionCompleted?: number
		sessionStopped?: number
		sessionPaused?: number
	}
}

/**
 * The subset of a `sessions` row settleSession reads before writing. Kept
 * narrow so tests can pass a bare object without full Drizzle typing.
 *
 * `config`, `triggerId`, `startedAt`, and the previous usage totals feed the
 * `agent_session_completed` unified schema per §9.2 and the
 * `maskin_plan_session_completed` predicate + shape carried over from the
 * pre-commit baseline at session-manager.ts:3095-3111.
 */
export interface SessionSettleRow {
	id: string
	workspaceId: string
	actorId: string
	status: string
	containerId: string | null
	agentServerId: string | null
	result: SessionResult | null
	config: Record<string, unknown> | null
	triggerId: string | null
	startedAt: Date | null
	previousInputTokens: number | null
	previousOutputTokens: number | null
	previousCacheReadTokens: number | null
	previousCacheCreationTokens: number | null
	previousCostUsd: number | null
	/** `sessions.model_name` — feeds `$ai_model` on the `$ai_generation` emit. */
	modelName?: string | null
	/** `sessions.duration_ms` before this settle — feeds `active_seconds`. */
	previousDurationMs?: number | null
}

/**
 * Post-commit side-effect callbacks. settleSession() has no direct import of
 * `ContainerManager`, `AgentServerClient`, or `AgentStorageService` — the
 * SessionManager wires those in at construction time, so this module stays
 * standalone and the guard test's ALLOW path is unambiguous.
 */
export interface SettleDependencies {
	db: Database
	/**
	 * Stop the sandbox this session runs on. Local sessions dispatch to
	 * dockerode; remote sessions dispatch to the agent-server stop RPC. Both
	 * are idempotent — an already-gone sandbox returns `'skipped-none-live'`
	 * (never throws).
	 */
	stopSandbox: (row: SessionSettleRow, outcome: SettleOutcome) => Promise<StoppedSandboxOutcome>
	/**
	 * Push `learnings/` and `memory/` back to S3. For local sessions this
	 * reads the on-disk temp workspace; for remote sessions it dispatches to
	 * the agent-server push-agent-files RPC. settleSession skips this step
	 * for classifications `startup_stalled` and `dispatch_failure` — nothing
	 * was ever written on those paths.
	 */
	pushAgentFiles: (
		row: SessionSettleRow,
		outcome: SettleOutcome,
	) => Promise<PushedAgentFilesOutcome>
	/**
	 * Take the plan overage this session caused out of the workspace's prepaid
	 * credit balance. Called once, after the commit, when this settle ended a
	 * maskin_plan session in any way but a pause (the settle that won the CAS). Every end
	 * path settles through here, so the charge cannot be missed by one that
	 * forgot it (the idle chat close and the helper finish both did). Must not
	 * throw into the terminal path; settleSession also catches it.
	 */
	debitCredits?: (row: SessionSettleRow) => Promise<void>
}

/**
 * The mapping from a `TerminalOutcomeKind` to the string literal written into
 * `sessions.status`. These five literals are the *only* places in `apps/dev/src`
 * they appear as a write — the guard test in
 * `session-lifecycle.guard.test.ts` enforces that.
 */
const TERMINAL_STATUS_BY_KIND: Record<TerminalOutcomeKind, FinalStatus> = {
	complete: 'completed',
	fail: 'failed',
	timeout: 'timeout',
	stop: 'user_stopped',
	pause: 'paused',
}

/**
 * Statuses whose rows must NOT be flipped by a subsequent settleSession call —
 * the four "truly terminal" states. `paused` is deliberately excluded even
 * though `TERMINAL_STATUS_BY_KIND.pause` maps to it: an expired paused row is
 * still eligible to be archived to `completed` (see session-manager.ts's
 * 7-day archival pass), and the CAS below already lists exactly these four.
 */
const TRULY_TERMINAL_STATUS_SET: ReadonlySet<string> = new Set(TERMINAL_STATUSES)

/**
 * Domain-visible `events.action` written by settle for each kind. Matches
 * §8.2 of the tech spec — every terminal write emits exactly one row.
 * `session_timeout` covers the reaper's "no timeoutAt" branch, which today
 * skips the event and silently reads as "session gone" downstream.
 */
const EVENT_ACTION_BY_KIND: Record<TerminalOutcomeKind, string> = {
	complete: 'session_completed',
	fail: 'session_failed',
	timeout: 'session_timeout',
	stop: 'session_stopped',
	pause: 'session_paused',
}

/**
 * Classifications where settleSession skips the post-commit `pushAgentFiles`
 * step. Nothing was ever written to `/agent/learnings` or `/agent/memory`
 * on these paths — a push would upload the empty seed directories and race
 * the reconciler's cleanup for the same session.
 */
const NO_PUSH_CLASSIFICATIONS: ReadonlySet<TerminalClassification> = new Set([
	'startup_stalled',
	'dispatch_failure',
])

/**
 * Public accessor so call-sites and tests never re-encode the mapping.
 */
export function mapKindToFinalStatus(kind: TerminalOutcomeKind): FinalStatus {
	return TERMINAL_STATUS_BY_KIND[kind]
}

/**
 * PostHog `outcome` prop mapping for `agent_session_completed`. Mirrors
 * `mapKindToFinalStatus` — kept separate so downstream can evolve the wire
 * label independently of the DB literal if we ever need to.
 */
const OUTCOME_PROP_BY_KIND: Record<
	TerminalOutcomeKind,
	'completed' | 'failed' | 'timeout' | 'user_stopped' | 'paused'
> = {
	complete: 'completed',
	fail: 'failed',
	timeout: 'timeout',
	stop: 'user_stopped',
	pause: 'paused',
}

export function mapKindToOutcomeProp(
	kind: TerminalOutcomeKind,
): 'completed' | 'failed' | 'timeout' | 'user_stopped' | 'paused' {
	return OUTCOME_PROP_BY_KIND[kind]
}

/**
 * Verbatim to session-manager.ts:3178-3179 (Task 1 S3 spike output):
 *
 *   const llmRoute = (session.config as Record<string, unknown>)?.llm_route
 *   if (llmRoute === LLM_ROUTE_MASKIN_PLAN && usage) { ... }
 *
 * The `&& usage` half stays at the call site so `emitCompletion` can gate the
 * dual-emit on `outcome.usage` without the predicate hiding a boolean it does
 * not name in its signature. Any deviation from this predicate shifts
 * `maskin_plan_session_completed` volume the moment stage 1 lands — the
 * failure mode the dashboard-migration runway is written to catch.
 */
export function isPlanRouteSession(session: {
	config: Record<string, unknown> | null
}): boolean {
	const llmRoute = (session.config as Record<string, unknown>)?.llm_route
	return llmRoute === LLM_ROUTE_MASKIN_PLAN
}

export interface EmitCompletionUsageTotals {
	inputTokens: number | null
	outputTokens: number | null
	cacheReadTokens: number | null
	cacheCreationTokens: number | null
	costUsd: number | null
}

/**
 * Dual-emit `agent_session_completed` (unified schema §9.2, all terminal
 * outcomes on both local and remote) and — when the session was routed
 * through `maskin_plan` and the settle carries usage — the pre-commit
 * `maskin_plan_session_completed` with its shape and predicate unchanged.
 * Stage 1 of the 3-stage rollover: add without cutting. Stage 2 migrates
 * dashboards (ops), stage 3 (a follow-up commit) cuts the plan-route event.
 *
 * Fire-and-forget by construction — every capture is wrapped so a PostHog
 * outage cannot escape into settleSession's terminal path. Returns whether
 * an emit was actually dispatched (i.e. whether `posthogEmitted` should be
 * true on the SettleResult).
 */
export async function emitCompletion(
	session: {
		id: string
		workspaceId: string
		actorId: string
		agentServerId: string | null
		config: Record<string, unknown> | null
		triggerId: string | null
		startedAt: Date | null
		modelName?: string | null
	},
	outcome: SettleOutcome,
	totals: EmitCompletionUsageTotals,
	completedAt: Date,
	madeChange?: boolean,
): Promise<boolean> {
	const host: 'local' | 'remote' = session.agentServerId ? 'remote' : 'local'
	const durationMs = session.startedAt ? completedAt.getTime() - session.startedAt.getTime() : 0
	const config = (session.config as Record<string, unknown>) ?? {}
	const staging = config.skill_staging as { manifest_skills?: number; staged?: number } | undefined
	const skillsAttached =
		typeof staging?.manifest_skills === 'number' ? staging.manifest_skills : null
	const skillsStaged = typeof staging?.staged === 'number' ? staging.staged : null
	const triggerSource = typeof config.trigger_source === 'string' ? config.trigger_source : null

	const contextSize = getSessionContextSize(session.id)

	await capturePosthogEvent('agent_session_completed', session.workspaceId, {
		session_id: session.id,
		actor_id: session.actorId,
		workspace_id: session.workspaceId,
		trigger_id: session.triggerId ?? null,
		trigger_source: triggerSource,
		host,
		outcome: mapKindToOutcomeProp(outcome.kind),
		classification: outcome.classification,
		// A full or failing window is its own end cause, so the first sibling bet's thrashing
		// count and this bet's failure count can read it: context_full, compaction_failed.
		stop_reason: contextSize?.endCause ?? outcome.reason ?? null,
		// The size of the window at the last model call of the last turn, and the window the
		// session reports. Left off when the session showed neither (PostHog reads them as absent).
		last_turn_window_tokens: contextSize?.lastTurnWindowTokens,
		// assistant_usage is the model's own reading, log_estimate a rough count of log lines
		// (DeepSeek writes zero usage), so the two can be told apart in the baseline.
		size_source: contextSize?.sizeSource,
		context_window_tokens: contextSize?.contextWindowTokens,
		exit_code: outcome.exitCode ?? null,
		duration_ms: durationMs,
		input_tokens: totals.inputTokens ?? 0,
		output_tokens: totals.outputTokens ?? 0,
		cache_read_tokens: totals.cacheReadTokens ?? 0,
		cache_creation_tokens: totals.cacheCreationTokens ?? 0,
		cost_usd: totals.costUsd,
		skills_attached: skillsAttached,
		skills_staged: skillsStaged,
		// Did the session write anything (object, file, comment, message)? Omitted when it
		// could not be worked out, so "unknown" never reads as "changed nothing".
		made_change: madeChange,
		// This is the dev-backend emit for every terminal session (local and remote).
		// Named so a query can pick it out from any client-side copy of the event.
		emitted_from: 'dev_backend',
		model: session.modelName ?? null,
		model_source: typeof config.llm_model_source === 'string' ? config.llm_model_source : null,
		route: typeof config.llm_route === 'string' ? config.llm_route : null,
	}).catch((err) => {
		logger.warn('Failed agent_session_completed PostHog emit', {
			sessionId: session.id,
			error: String(err),
		})
	})

	// `maskin_plan_session_completed` — dual-emit with unchanged shape,
	// unchanged distinct_id, unchanged predicate (verbatim to Task 1 S3).
	// Same session-set as the pre-commit baseline: only plan-route sessions
	// where the settle carries a usage snapshot fire, matching the guard at
	// session-manager.ts:3179.
	if (isPlanRouteSession(session) && outcome.usage) {
		await capturePosthogEvent('maskin_plan_session_completed', session.workspaceId, {
			actor_id: session.actorId,
			session_id: session.id,
			input_tokens: outcome.usage.inputTokens ?? 0,
			output_tokens: outcome.usage.outputTokens ?? 0,
			total_cost_usd: outcome.usage.costUsd ?? 0,
			duration_ms: durationMs,
			status: mapKindToFinalStatus(outcome.kind),
		}).catch((err) => {
			logger.warn('Failed maskin_plan_session_completed PostHog emit', {
				sessionId: session.id,
				error: String(err),
			})
		})
	}

	return true
}

/**
 * settleSession — the only writer of a terminal `sessions.status`.
 *
 * Ordered side-effects (per spec §1.5):
 *   1. Conditional UPDATE sessions — reserves the row.
 *      `WHERE status NOT IN ('completed','failed','timeout','user_stopped')`.
 *      A row already in a terminal state returns `alreadySettled: true` and
 *      settle STILL runs the idempotent side-effects (stopSandbox
 *      best-effort, pushAgentFiles best-effort) but does NOT overwrite the
 *      row.
 *   2. (in the same commit) Emit the domain event —
 *      `session_completed` / `session_failed` / `session_timeout` /
 *      `session_stopped` / `session_paused` — so a downstream consumer
 *      subscribed to `events.action` sees exactly one terminal row per
 *      settle.
 *   3. (after commit) `stopSandbox(row, outcome)` — §2.
 *   4. (after commit) `pushAgentFiles(row, outcome)` — §7. Skipped on
 *      `startup_stalled` and `dispatch_failure`.
 *   5. (after commit) PostHog dual-emit — `agent_session_completed`
 *      (unified §9.2 schema, every terminal outcome, local + remote) and
 *      — gated on `isPlanRouteSession(row) && outcome.usage` — the pre-
 *      commit `maskin_plan_session_completed` at unchanged shape and
 *      distinct_id. Only fires when the CAS won; a settle that lost the
 *      race must not double-emit. Fire-and-forget: a PostHog outage never
 *      escapes into the terminal path.
 *
 * Error semantics (§1.6): throws ONLY when the pre-commit UPDATE errors
 * (DB unreachable). Post-commit failures surface through `SettleResult`
 * fields (`stoppedSandbox: 'skipped-error'`, `pushedAgentFiles: 'failed'`)
 * so callers can log context without retrying the terminal write.
 */
export async function settleSession(
	sessionId: string,
	outcome: SettleOutcome,
	deps: SettleDependencies,
): Promise<SettleResult> {
	const finalStatus = mapKindToFinalStatus(outcome.kind)
	const eventAction = EVENT_ACTION_BY_KIND[outcome.kind]

	// Step 1: SELECT the row (small, non-locking; the conditional UPDATE below
	// is the actual concurrency guard via a CAS on `status NOT IN terminals`).
	// `config`, `triggerId`, `startedAt`, and the previous usage totals feed
	// the commit-4 PostHog dual-emit; they're on the same row read so no
	// extra round-trip.
	const [existing] = await deps.db
		.select({
			id: sessions.id,
			workspaceId: sessions.workspaceId,
			actorId: sessions.actorId,
			status: sessions.status,
			containerId: sessions.containerId,
			agentServerId: sessions.agentServerId,
			result: sessions.result,
			config: sessions.config,
			triggerId: sessions.triggerId,
			conversationId: sessions.conversationId,
			attemptNumber: sessions.attemptNumber,
			initiatedFromObjectId: sessions.initiatedFromObjectId,
			workItemId: sessions.workItemId,
			startedAt: sessions.startedAt,
			inputTokens: sessions.inputTokens,
			outputTokens: sessions.outputTokens,
			cacheReadInputTokens: sessions.cacheReadInputTokens,
			cacheCreationInputTokens: sessions.cacheCreationInputTokens,
			totalCostUsd: sessions.totalCostUsd,
			modelName: sessions.modelName,
			durationMs: sessions.durationMs,
		})
		.from(sessions)
		.where(eq(sessions.id, sessionId))
		.limit(1)

	if (!existing) {
		throw new Error(`settleSession: session ${sessionId} not found`)
	}

	// `totalCostUsd` is a Postgres `numeric` — drizzle returns it as string.
	// A settle emit's cost_usd is a number, so coerce once here and treat
	// non-numeric strings as null (the `null` sentinel is how PostHog reads
	// "unknown" for this bet's Won criterion).
	const previousCostUsd = coerceNumericColumn(existing.totalCostUsd)

	const row: SessionSettleRow = {
		id: existing.id,
		workspaceId: existing.workspaceId,
		actorId: existing.actorId,
		status: existing.status,
		containerId: existing.containerId,
		agentServerId: existing.agentServerId,
		result: (existing.result ?? null) as SessionResult | null,
		config: (existing.config ?? null) as Record<string, unknown> | null,
		triggerId: existing.triggerId ?? null,
		startedAt: existing.startedAt ?? null,
		previousInputTokens: existing.inputTokens ?? null,
		previousOutputTokens: existing.outputTokens ?? null,
		previousCacheReadTokens: existing.cacheReadInputTokens ?? null,
		previousCacheCreationTokens: existing.cacheCreationInputTokens ?? null,
		previousCostUsd,
		modelName: existing.modelName ?? null,
		previousDurationMs: existing.durationMs ?? null,
	}

	const wasAlreadyTerminal = TRULY_TERMINAL_STATUS_SET.has(existing.status)

	// Step 2 + 3: Conditional UPDATE and event insert inside one transaction.
	// A CAS miss (row already terminal, or another writer beat us) leaves
	// `flipped` empty. Best-effort side-effects still run below so an
	// already-terminal row's sandbox does not linger.
	let flipped: { id: string } | undefined
	// The verdict on the attempt that still has a step after the commit (the classifier call).
	let pendingJudge = null as PendingJudge | null
	// The follow-up item the close created for starts kept while the session ran (enforce). It is
	// started after the commit, never inside it.
	let followUpId: string | null = null
	const events: SettleResult['events'] = {}
	// Hoisted so the post-commit PostHog emit shares the same `completedAt`
	// the row was written with — a duration_ms computed from `Date.now()`
	// after the transaction would drift from the row by the commit latency.
	let completedAt: Date | undefined

	// session_failed rows carry the context a failure card needs to link back
	// to what the session was doing. Resolved before the transaction so the
	// object-title read never holds the terminal write open.
	const failureContext =
		outcome.kind === 'fail' && !wasAlreadyTerminal
			? {
					initiated_from: await resolveInitiatedFromBlock(deps.db, existing),
					trigger_id: existing.triggerId ?? null,
					conversation_id: existing.conversationId ?? null,
				}
			: undefined

	if (!wasAlreadyTerminal) {
		await deps.db.transaction(async (tx) => {
			const now = new Date()
			completedAt = now
			const merged = mergeResultBlob(row.result, outcome)

			const setPatch: Record<string, unknown> = {
				status: finalStatus,
				updatedAt: now,
				result: merged,
				// Every terminal settle also stamps session_state='done', so the
				// reaper's cutoffs (which read session_state, not the overloaded
				// status column) stop matching this row on the next tick. Without
				// this, wall-timeout / boot-stall settles keep re-firing
				// stopSandbox and pushAgentFiles per tick until the CAS on
				// sessions.status finally short-circuits — noisy, not corrupting.
				sessionState: 'done',
				stateEnteredAt: now,
			}
			// Every terminal kind except pause stamps completedAt. Pause is
			// deliberately excluded per spec §5.2 col 2: a paused row is not
			// "complete", it's on hold — resume paths reuse the same row and
			// eventually transition it to a truly-terminal status that stamps
			// completedAt at that later point. Caught by the parity integration
			// test at apps/dev/src/__tests__/integration/session-lifecycle-parity.test.ts.
			if (outcome.kind !== 'pause') {
				setPatch.completedAt = now
			}
			// Every terminal kind empties the current-activity string so the UI
			// stops showing "typing…" for a session that has actually stopped —
			// including pause, whose UI-side treatment is the same "not running"
			// state a completed row has.
			setPatch.currentActivity = null
			if (outcome.retryAt) setPatch.retryAt = outcome.retryAt
			if (outcome.kind === 'pause') {
				// A paused row's container is gone — the caller stops/removes the
				// sandbox as part of the snapshot flow, and any resume path spins
				// up a fresh one. Nulling containerId here means downstream
				// isContainerAlive-style checks correctly read the row as detached
				// from live infra.
				setPatch.containerId = null
				if (outcome.snapshotKey) {
					setPatch.snapshotPath = outcome.snapshotKey
				}
			}
			if (outcome.usage) {
				if (typeof outcome.usage.inputTokens === 'number') {
					setPatch.inputTokens = sql`COALESCE(${sessions.inputTokens}, 0) + ${outcome.usage.inputTokens}`
				}
				if (typeof outcome.usage.outputTokens === 'number') {
					setPatch.outputTokens = sql`COALESCE(${sessions.outputTokens}, 0) + ${outcome.usage.outputTokens}`
				}
				if (typeof outcome.usage.cacheReadTokens === 'number') {
					setPatch.cacheReadInputTokens = sql`COALESCE(${sessions.cacheReadInputTokens}, 0) + ${outcome.usage.cacheReadTokens}`
				}
				if (typeof outcome.usage.cacheCreationTokens === 'number') {
					setPatch.cacheCreationInputTokens = sql`COALESCE(${sessions.cacheCreationInputTokens}, 0) + ${outcome.usage.cacheCreationTokens}`
				}
				if (typeof outcome.usage.costUsd === 'number') {
					setPatch.totalCostUsd = sql`COALESCE(${sessions.totalCostUsd}, 0) + ${outcome.usage.costUsd}`
				}
			}

			const rows = await tx
				.update(sessions)
				.set(setPatch)
				.where(
					and(
						eq(sessions.id, sessionId),
						notInArray(sessions.status, ['completed', 'failed', 'timeout', 'user_stopped']),
					),
				)
				.returning({ id: sessions.id })

			flipped = rows[0]

			if (!flipped) return

			// The attempt record closes in this same transaction, only when this call won the write.
			// A pause leaves it open: the session may resume. Savepointed and never throws, so a
			// failure here cannot roll back the terminal write; reconcileWorkItems is the backstop.
			if (existing.workItemId && outcome.kind !== 'pause' && finalStatus !== 'paused') {
				const closed = await closeWorkItemForSession(tx, sessionId, existing.workItemId, {
					status: finalStatus,
					reasonCode: outcome.failureReason?.reason_code ?? outcome.classification,
					humanMessage: outcome.failureReason?.human_message ?? outcome.reason ?? null,
					summary: outcome.resultText?.slice(0, 500) ?? null,
				})
				// One verdict on the attempt. The cheap, model-free part runs here and writes the label
				// when the facts settle it; a verdict the facts cannot settle waits for the classifier,
				// which runs after the commit, never inside this transaction. Savepointed, never throws.
				if (closed.closed) {
					pendingJudge = await judgeAttemptFacts(tx, {
						workspaceId: existing.workspaceId,
						sessionId,
						workItemId: existing.workItemId,
						actorId: existing.actorId,
						sessionStartedAt: existing.startedAt,
						status: finalStatus,
						finalText: outcome.resultText?.slice(0, 1500) ?? null,
					})
				}
				followUpId = closed.followUpId
			}

			// Domain event — one row per settle. `recordEvent` writes to `events`
			// and (in the same tx) the writer-hook can add lineage; we treat it
			// as a plain audit row here.
			await recordEvent(tx, {
				workspaceId: row.workspaceId,
				actorId: row.actorId,
				action: eventAction,
				entityType: 'session',
				entityId: sessionId,
				data: buildEventData(outcome, failureContext),
			}).catch((err) => {
				// The tx `.catch` is inside the same commit — the caller's tx will
				// still commit the row transition and we surface the event failure
				// in the warning log, not the SettleResult (the event is
				// reconstructible by the reconciler's own pass).
				logger.warn('settleSession: recordEvent inside tx failed', {
					sessionId,
					action: eventAction,
					error: String(err),
				})
			})
		})
	} else {
		// The row was settled before this call, so the transaction above is
		// skipped. Stamp session_state='done' anyway: a terminal row left at
		// starting/queued/running is what the reaper's session_state cutoffs
		// re-select every tick. Best-effort, so an already-settled row never
		// makes this call throw.
		await deps.db
			.update(sessions)
			.set({ sessionState: 'done', stateEnteredAt: new Date() })
			.where(and(eq(sessions.id, sessionId), ne(sessions.sessionState, 'done')))
			.catch((err) => {
				logger.warn('settleSession: failed to stamp session_state=done on terminal row', {
					sessionId,
					error: String(err),
				})
			})
	}

	// The key minted for this session's container dies with the session (also on a pause: resume
	// mints a new one). Runs for an already-terminal row too, so a key a late launch minted
	// after the settle is still closed. Best-effort: the session is already settled, and a key
	// that survives a failed revoke is cascaded away with the session row.
	await revokeSessionKeys(deps.db, sessionId).catch((err) => {
		logger.warn('settleSession: failed to revoke session API keys', {
			sessionId,
			error: String(err),
		})
	})

	// The verdict on the attempt: the classifier call for a verdict the facts did not settle, and the
	// work_settled event. After the commit and off the settle path: finishJudge never throws.
	// With work_judge at enforce the verdict then acts: continue starts the next attempt, blocked asks a
	// person once (work-continue.ts).
	if (flipped && pendingJudge) {
		const judged = pendingJudge
		void finishJudge(deps.db, judged, undefined, (decision) =>
			actOnVerdict(deps.db, { pending: judged, decision }, { start: (next) => startSession(next) }),
		)
	}

	// The eviction inside `recordEvent` runs before the settle transaction
	// commits, so a usage read landing in between could re-cache the pre-settle
	// cost. Evict again now that the final cost is visible to every connection.
	if (flipped) evictBillingUsage(row.workspaceId)

	// Starts kept while this session ran run once now, as one follow-up. Not awaited: the settle
	// must not wait on a start. A failure leaves the follow-up queued, and the self-heal pass
	// starts it.
	if (followUpId && configuredSessionManager()) {
		dispatchWorkFollowUp(deps.db, followUpId).catch((err) =>
			logger.error('work.follow_up_dispatch_failed', {
				workItemId: followUpId,
				error: String(err),
			}),
		)
	}

	// A chat session that has a retry time gets its notice now, while the person is looking, not
	// when the retry fires. The wording follows the cause: a start the agent server never accepted
	// is not a usage limit. A session at the attempt cap is not retried
	// (the scheduler clears retry_at), so promising a retry there would be untrue.
	if (
		flipped &&
		outcome.retryAt &&
		existing.conversationId &&
		existing.attemptNumber < MAX_RETRY_ATTEMPTS
	) {
		await postRetryNotice(deps.db, {
			conversationId: existing.conversationId,
			workspaceId: row.workspaceId,
			actorId: row.actorId,
			retryAt: outcome.retryAt,
			cause:
				outcome.failureReason?.reason_code === 'dispatch_failed' ||
				outcome.failureReason?.reason_code === 'startup_stalled'
					? 'start_failed'
					: 'usage_limit',
		})
	}

	// A chat session that failed with no retry coming (no credentials, invalid key, login expired,
	// credit too low, retries used up) would leave the chat silent. Say so in the chat, and tell the
	// workspace owners once per reason per day so someone who can fix it hears about it. A death
	// nothing recognised already has its own owner card below.
	// MASKIN_CHAT_FAILURE_NOTICE=off turns this off. The e2e stack sets it: it has no LLM login, so
	// every chat with an agent in it fails, and the specs need those chats to stay as they were.
	if (
		process.env.MASKIN_CHAT_FAILURE_NOTICE !== 'off' &&
		flipped &&
		outcome.kind === 'fail' &&
		existing.conversationId &&
		!(outcome.retryAt && existing.attemptNumber < MAX_RETRY_ATTEMPTS)
	) {
		const reasonCode = outcome.failureReason?.reason_code
		await postFailureNotice(deps.db, {
			conversationId: existing.conversationId,
			workspaceId: row.workspaceId,
			actorId: row.actorId,
			sessionId,
			humanMessage: outcome.failureReason?.human_message,
		})
		if (reasonCode !== 'unclassified') {
			await alertOwnersOnChatFailure(deps.db, {
				workspaceId: row.workspaceId,
				conversationId: existing.conversationId,
				sessionId,
				reasonCode: reasonCode ?? 'unknown',
				humanMessage: outcome.failureReason?.human_message,
			})
		}
	}

	// A death nothing recognised reaches the workspace owners: one card per cause per day, however
	// many runs die the same way. The reason is already saved on the row, so a failed alert
	// (swallowed inside) loses nothing but the card.
	if (flipped && outcome.kind === 'fail' && outcome.failureReason?.reason_code === 'unclassified') {
		const verbatim = outcome.failureReason.verbatim_output
		logger.warn('Session ended with an unclassified exit', {
			sessionId,
			workspaceId: row.workspaceId,
			exitCode: outcome.exitCode,
			verbatim,
		})
		await alertOwnersOncePerDay(deps.db, {
			workspaceId: row.workspaceId,
			causeKey: `unclassified:${unclassifiedFingerprint(verbatim)}`,
			headline: 'A run ended with an error nobody recognised',
			rationale: `It was not retried. Last line it printed: ${verbatim ?? '(nothing)'}. You get one note per cause per day; later runs that end the same way today are not repeated.`,
			sessionId,
		})
	}

	// Tell the session that started this one how it ended. Fire-and-forget:
	// returnToSender never throws, and one-shot-claims the row so the other two
	// terminal paths (handleCompletion, markRemoteSessionComplete) can call it too.
	// A pause is not an ending.
	if (flipped && outcome.kind !== 'pause') {
		void returnToSender(deps.db, sessionId, { sessionManager: configuredSessionManager() })
	}
	// A sender that finished normally may have missed helpers that failed while it was
	// busy: tell it now, so it is woken to deal with them.
	if (flipped && outcome.kind === 'complete') {
		void returnDeferredHelpers(deps.db, sessionId, { sessionManager: configuredSessionManager() })
	}

	// Step 4: (Post-commit) stopSandbox best-effort.
	let stoppedSandbox: StoppedSandboxOutcome
	try {
		stoppedSandbox = await deps.stopSandbox(row, outcome)
	} catch (err) {
		logger.warn('settleSession: stopSandbox threw', {
			sessionId,
			source: outcome.source,
			error: String(err),
		})
		stoppedSandbox = 'skipped-error'
	}

	// Step 5: (Post-commit) pushAgentFiles best-effort. Skipped for
	// startup_stalled / dispatch_failure — no learnings or memory were ever
	// written on those paths.
	let pushedAgentFiles: PushedAgentFilesOutcome = 'skipped-no-workspace'
	if (!NO_PUSH_CLASSIFICATIONS.has(outcome.classification)) {
		try {
			pushedAgentFiles = await deps.pushAgentFiles(row, outcome)
		} catch (err) {
			logger.warn('settleSession: pushAgentFiles threw', {
				sessionId,
				classification: outcome.classification,
				error: String(err),
			})
			pushedAgentFiles = 'failed'
		}
	}

	// Step 5b: (Post-commit) take the session's plan overage from the credit
	// balance. Only the settle that flipped the row does it, for a maskin_plan
	// session that ended in any way but a pause (a pause is billed by its own
	// path, which already ran before the row was settled). A failed, stopped or
	// timed-out session spent real money too: leaving it out made "run, stop,
	// repeat" free for as long as any credit was left.
	if (flipped && outcome.kind !== 'pause' && isPlanRouteSession(row) && deps.debitCredits) {
		try {
			await deps.debitCredits(row)
		} catch (err) {
			logger.warn('settleSession: debitCredits threw', { sessionId, error: String(err) })
		}
	}

	// Step 6: (Post-commit) PostHog dual-emit. Gated on `flipped` — a settle
	// that lost the CAS (row already terminal, or a concurrent writer beat
	// us) must NOT re-emit; the writer that won the CAS is the one that
	// carries the terminal signal to downstream. `agent_session_completed`
	// carries the §9.2 unified schema on every terminal outcome (host,
	// outcome, duration_ms, classification, all token/cost breakdowns);
	// `maskin_plan_session_completed` fires only when the session was
	// routed through `maskin_plan` and the settle carries a usage snapshot,
	// matching the pre-commit baseline predicate at session-manager.ts:3179.
	let posthogEmitted = false
	if (flipped && completedAt) {
		try {
			const totals = computePostSettleTotals(row, outcome.usage)
			// A stop or pause says nothing about whether the run produced work, so it
			// keeps the property off. A failed lookup is caught here for the same reason:
			// analytics must never block the terminal path, and an unknown stays unknown.
			const madeChange =
				outcome.kind === 'stop' || outcome.kind === 'pause'
					? undefined
					: await sessionMadeChange(deps.db, row).catch((err) => {
							logger.warn('Failed to work out made_change for agent_session_completed', {
								sessionId: row.id,
								error: String(err),
							})
							return undefined
						})
			posthogEmitted = await emitCompletion(row, outcome, totals, completedAt, madeChange)
			void trackFirstRunSettled(
				deps.db,
				row.id,
				mapKindToOutcomeProp(outcome.kind),
				outcome.failureReason?.reason_code ?? row.result?.failure_reason?.reason_code,
			)
			// One `$ai_generation` per session at terminal state. A pause is not
			// terminal: the resume adds to the same totals and settles again, so
			// emitting here would count the first segment twice.
			if (outcome.kind !== 'pause') {
				await trackSessionAiGeneration({
					sessionId: row.id,
					workspaceId: row.workspaceId,
					actorId: row.actorId,
					outcome: mapKindToOutcomeProp(outcome.kind) as AiGenerationOutcome,
					failureReasonCode:
						outcome.failureReason?.reason_code ?? row.result?.failure_reason?.reason_code,
					classification: outcome.classification,
					config: row.config,
					modelName: row.modelName ?? null,
					inputTokens: totals.inputTokens,
					outputTokens: totals.outputTokens,
					cacheReadTokens: totals.cacheReadTokens,
					cacheCreationTokens: totals.cacheCreationTokens,
					costUsd: totals.costUsd,
					activeMs: row.previousDurationMs ?? null,
					startedAt: row.startedAt,
					completedAt,
				})
			}
		} catch (err) {
			// `emitCompletion` swallows every capture rejection, so a throw
			// here is a defensive net for an unexpected pre-emit failure —
			// still fire-and-forget from settleSession's point of view.
			logger.warn('settleSession: emitCompletion threw', {
				sessionId,
				error: String(err),
			})
		}
	}

	return {
		sessionId,
		finalStatus,
		alreadySettled: wasAlreadyTerminal || !flipped,
		stoppedSandbox,
		pushedAgentFiles,
		posthogEmitted,
		events,
	}
}

/**
 * Compute the post-settle row totals in memory so the PostHog emit sees the
 * same numbers Postgres persisted, without a second SELECT. The row's
 * previous totals plus the delta this settle contributed — mirroring the
 * `COALESCE(col, 0) + delta` SQL patch above. Callers with no usage delta
 * get the row's previous totals passed through unchanged.
 */
function computePostSettleTotals(
	row: SessionSettleRow,
	usage: SettleUsage | undefined,
): EmitCompletionUsageTotals {
	if (!usage) {
		return {
			inputTokens: row.previousInputTokens,
			outputTokens: row.previousOutputTokens,
			cacheReadTokens: row.previousCacheReadTokens,
			cacheCreationTokens: row.previousCacheCreationTokens,
			costUsd: row.previousCostUsd,
		}
	}
	return {
		inputTokens: addDelta(row.previousInputTokens, usage.inputTokens),
		outputTokens: addDelta(row.previousOutputTokens, usage.outputTokens),
		cacheReadTokens: addDelta(row.previousCacheReadTokens, usage.cacheReadTokens),
		cacheCreationTokens: addDelta(row.previousCacheCreationTokens, usage.cacheCreationTokens),
		costUsd: addDelta(row.previousCostUsd, usage.costUsd),
	}
}

function addDelta(previous: number | null, delta: number | undefined): number | null {
	if (typeof delta !== 'number') return previous
	return (previous ?? 0) + delta
}

/**
 * Drizzle returns Postgres `numeric` columns as strings. Coerce to number,
 * treating unparseable values as null so the emit's `cost_usd` prop can
 * distinguish "unknown" from a real zero cost.
 */
function coerceNumericColumn(value: string | number | null | undefined): number | null {
	if (value == null) return null
	if (typeof value === 'number') return Number.isFinite(value) ? value : null
	const parsed = Number(value)
	return Number.isFinite(parsed) ? parsed : null
}

/**
 * Merge `outcome` into the session's persisted `result` JSON blob. Preserves
 * every field the row already carries — a re-entry with a later outcome does
 * not clobber the earlier one's `reason`, `resultText`, or `failure_reason`
 * unless the caller explicitly supplied a replacement.
 */
function mergeResultBlob(previous: SessionResult | null, outcome: SettleOutcome): SessionResult {
	const merged: SessionResult = { ...(previous ?? {}) }
	if (outcome.reason !== undefined) merged.error = outcome.reason
	if (outcome.resultText !== undefined) merged.summary = outcome.resultText
	if (outcome.exitCode !== undefined) merged.exit_code = outcome.exitCode
	if (outcome.failureReason !== undefined) merged.failure_reason = outcome.failureReason
	return merged
}

interface FailureEventContext {
	initiated_from: InitiatedFromBlock | null
	trigger_id: string | null
	conversation_id: string | null
}

interface InitiatedFromBlock {
	object_id: string
	object_type: string
	object_title: string
}

/**
 * Build the data.initiated_from block for a session_failed event from the
 * session row's initiated_from_object_id column. Returns null (not an
 * object with null members) when the session has no originating object, and
 * also null if the object was deleted between spawn and settle: the FK's
 * ON DELETE SET NULL cascade would normally have already nulled the id
 * column, but this covers the race window. One PK read per failed settle.
 */
export async function resolveInitiatedFromBlock(
	db: Database,
	session: { initiatedFromObjectId: string | null; workspaceId: string },
): Promise<InitiatedFromBlock | null> {
	if (!session.initiatedFromObjectId) return null
	const [obj] = await db
		.select({ type: objects.type, title: objects.title })
		.from(objects)
		.where(
			and(
				eq(objects.id, session.initiatedFromObjectId),
				eq(objects.workspaceId, session.workspaceId),
			),
		)
		.limit(1)
	if (!obj) return null
	return {
		object_id: session.initiatedFromObjectId,
		object_type: obj.type,
		// objects.title is nullable in the schema; coalesce so the failure card
		// renderer never has to guard against a null title.
		object_title: obj.title ?? '',
	}
}

function buildEventData(
	outcome: SettleOutcome,
	failureContext?: FailureEventContext,
): Record<string, unknown> {
	const data: Record<string, unknown> = {
		classification: outcome.classification,
		source: outcome.source,
		...failureContext,
	}
	if (outcome.reason !== undefined) data.reason = outcome.reason
	if (outcome.exitCode !== undefined) data.exit_code = outcome.exitCode
	if (outcome.usage !== undefined) data.usage = outcome.usage
	if (outcome.cliReported !== undefined) data.cli_reported = outcome.cliReported
	if (outcome.failureReason !== undefined) {
		data.failure_reason = outcome.failureReason
		if (outcome.failureReason?.reason_code) {
			data.reason_code = outcome.failureReason.reason_code
		}
	}
	return data
}

/**
 * Classify a provider error surfaced during a session run. Stubbed here —
 * commit 4/6 fills in the 402 / 429-with-reset / provider-auth branches
 * once the retryAt seam lands on the trigger-engine side.
 */
export function classifyProviderError(_err: unknown): TerminalClassification | undefined {
	return undefined
}
