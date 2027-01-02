import type { Database } from '@maskin/db'
import {
	events,
	actors,
	nextSteps,
	notifications,
	objects,
	relationships,
	sessions,
	triggerCooldowns,
	triggerDispatches,
	triggers,
	workspaceMembers,
	workspaceSuppressions,
} from '@maskin/db/schema'
import type { PgEvent, PgNotifyBridge } from '@maskin/realtime'
import {
	METADATA_COMPARE_OPS,
	type MetadataCompare,
	type MetadataCompareOp,
	OBJECT_FILTER_MAX_DAYS,
	type ObjectFieldFilters,
	SAFE_METADATA_FIELD_NAME_RE,
	readChanges,
	reversePatch,
	usesItemDriverTarget,
} from '@maskin/shared'
import { Cron } from 'croner'
import { type SQL, and, desc, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm'
import { isActorHumanPaused, isHumanPaused } from '../lib/agent-pause'
import {
	type CommentResponderCase,
	trackCommentResponderResolved,
} from '../lib/analytics/comment-responder-events'
import { type DriverWakeReason, trackDriverWoken } from '../lib/analytics/driver-woken-events'
import { trackTriggerDispatchDeduped } from '../lib/analytics/trigger-dispatch-events'
import {
	shouldReportMatchMiss,
	trackTriggerMatchFailed,
} from '../lib/analytics/trigger-matcher-events'
import {
	type TriggerQueueDrainSource,
	trackTriggerCronTickDropped,
} from '../lib/analytics/trigger-queue-events'
import { trackTriggerSkipped } from '../lib/analytics/trigger-skipped-events'
import { findChiefOfStaffId } from '../lib/chief-of-staff'
import {
	claimCommentResponder,
	getCommentResponderClaimHolder,
	releaseCommentResponderClaim,
} from '../lib/comment-responder-claims'
import { findDecisionCardAsker } from '../lib/decision-card-asker'
import { recordEvent } from '../lib/events/record-event'
import { FLAGS, isFlagEnabledForWorkspace } from '../lib/feature-flags'
import { FIRST_ROUTINE_CEILING_CENTS, readFirstRoutineWindow } from '../lib/first-routine-window'
import { mentionStartsNoRun } from '../lib/flow-handover'
import {
	type DrivenOpenObject,
	type PrecheckResult,
	decidePrecheck,
	findDrivenOpenObject,
	isDailyHeartbeat,
	isHeartbeatTrigger,
	readPrecheckFacts,
} from '../lib/heartbeat-precheck'
import {
	CredentialResolutionTimeoutError,
	LlmCredentialsUnavailableError,
	PlanCapExceededError,
	SubscriptionStillLimitedError,
	TrialNotStartedError,
	requestedModelConfig,
} from '../lib/llm-routing'
import { logger } from '../lib/logger'
import { originOfEvent } from '../lib/mandates/origin'
import { insertNotificationsWithEvents } from '../lib/notifications'
import { buildObjectFieldFilterConditions } from '../lib/object-field-filters'
import { openLinks } from '../lib/relationship-links'
import { SCHEDULED_FOR_CONFIG_KEY } from '../lib/run-timing'
import { returnsToChatByDefault } from './chat-origin-routing'
import { track } from './dispatch-inflight'
import { resolveSpawnLink } from './helper-link'
import { evaluateAgentMentionGuards, verifyHelperReturn } from './mention-guards'
import { SessionNotAdmittedError } from './self-start-limits'
import { startSession } from './session-lifecycle'
import type { SessionManager } from './session-manager'
import {
	BATCH_QUEUE_REASON,
	QUEUE_EVENT_ENTITY_TYPE,
	QUEUE_RETENTION_MS,
	QUEUE_SWEEP_INTERVAL_MS,
	batchFlushAt,
	discardBatch,
	drainQueue,
	enqueueDroppedEvent,
	findDueBatchTriggerIds,
	findDueTriggerIds,
	findDueWorkspaceIds,
	flushBatch,
	sweepQueueRetention,
} from './trigger-event-queue'
import { type TriggerCronAction, parseCronAction, runHandler } from './trigger-handlers'
import { commentPromptHeadline } from './workspace-briefing'

/** The trigger's batch window in ms, or null when it does not batch. */
function readBatchWindowMs(config: Record<string, unknown>): number | null {
	const seconds = config.batch_window_seconds
	return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
		? seconds * 1000
		: null
}

/** Cap on scope-match rows appended to the action prompt so the payload stays bounded. */
const SCOPE_MATCH_LIMIT = 100

/**
 * Resolve `{ initiatedFromObjectId }` for a
 * `SessionManager.createSession()` call. The two fields on the sessions row
 * are FK-constrained to `objects.id`, so passing an entity id that isn't an
 * object row (a slack.message uuid, a session id, a webhook delivery id)
 * would trip the FK on insert. This helper checks the id against the
 * objects table with one PK read, or returns `null` when the entity isn't an
 * object — matching the same "not a uuid → not an object" posture the
 * `getObjectContext()` hydration path already uses in `handleEvent()`.
 */
async function loadInitiatedFromObject(
	db: Database,
	entityId: string | null | undefined,
): Promise<{
	initiatedFromObjectId: string | null
}> {
	if (!entityId || !UUID_RE.test(entityId)) {
		return { initiatedFromObjectId: null }
	}
	const [row] = await db
		.select({ id: objects.id })
		.from(objects)
		.where(eq(objects.id, entityId))
		.limit(1)
	if (!row) return { initiatedFromObjectId: null }
	return { initiatedFromObjectId: row.id }
}

/** Longest list of linked tasks one mention covers, so a comment full of links stays cheap. */
const MENTION_COVERED_TASKS_LIMIT = 10

/**
 * The tasks a mention comment points at that the mentioned agent drives: uuids found in the comment
 * text (an object link carries one), kept when they are tasks in the workspace owned by that agent.
 * The mention session starts from the commented object (often the parent bet) but does these tasks'
 * work, so it lists them in `config.covers_object_ids` and a wake that starts from one of them
 * finds it instead of starting a second session for the same agent and task.
 */
export async function loadTasksNamedInComment(
	db: Database,
	ctx: { workspaceId: string; agentId: string; commentObjectId: string; content: string },
): Promise<string[]> {
	const ids = [
		...new Set(
			(
				ctx.content.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? []
			).map((id) => id.toLowerCase()),
		),
	]
		.filter((id) => id !== ctx.commentObjectId.toLowerCase())
		.slice(0, MENTION_COVERED_TASKS_LIMIT)
	if (ids.length === 0) return []
	const rows = await db
		.select({ id: objects.id })
		.from(objects)
		.where(
			and(
				eq(objects.workspaceId, ctx.workspaceId),
				inArray(objects.id, ids),
				eq(objects.type, 'task'),
				eq(objects.driver, ctx.agentId),
			),
		)
	return rows.map((r) => r.id)
}

/**
 * Guards the objects-table hydration lookup: `objects.id` is a uuid column, so
 * probing it with a non-UUID entity id (e.g. a slack channel key) would raise
 * a Postgres "invalid input syntax for type uuid" error instead of just
 * finding no row. Which entity types are objects is deliberately NOT
 * hardcoded — workspaces define their own object types (extensions,
 * create_extension), so we attempt hydration for any UUID entity id and let a
 * missing row mean "not an object". A previous allow-list here
 * (['bet','task','insight']) silently broke status filters for custom-typed
 * objects flowing through loops.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * How long a workspace's enabled event triggers are reused before a re-read. Trigger events clear
 * it sooner. Off under vitest, where many tests change the trigger rows between two events on one
 * runner; the cache's own test sets the field it reads.
 */
const EVENT_TRIGGER_CACHE_TTL_MS = process.env.VITEST ? 0 : 60_000

interface TriggerFailureState {
	count: number
	lastFailedAt: Date
	backoffUntil: Date
	/** Why the window opened; 'retry_at_x' rows are queued under that reason. */
	reason?: string
}

/** A cron trigger skipped this many ticks in a row writes one skip event a day, not one per tick. */
const CRON_SKIP_EVENT_PER_TICK_LIMIT = 24
const CRON_SKIP_EVENT_INTERVAL_MS = 24 * 60 * 60_000

/** Why a cron tick was dropped; written as `reason` on the trigger_skipped event. */
type CronSkipReason =
	| 'trigger_backoff'
	| 'retry_at_x'
	| 'workspace_suppressed'
	| 'idle'
	| 'first_routine_ceiling'
	| 'scope_matched_nothing'
	| 'already_claimed'

/** Maximum backoff duration: 30 minutes */
const MAX_BACKOFF_MS = 30 * 60_000
/** Base backoff duration: 1 minute */
const BASE_BACKOFF_MS = 60_000

export function calculateBackoffUntil(failureCount: number, now: Date): Date {
	const delayMs = Math.min(2 ** failureCount * BASE_BACKOFF_MS, MAX_BACKOFF_MS)
	return new Date(now.getTime() + delayMs)
}

/**
 * A workspace-wide pause on spawning trigger sessions, set when starting a
 * session fails for a reason that is a property of the WORKSPACE rather than of
 * the individual trigger — an exhausted plan cap, or no LLM credentials at all.
 *
 * Why this exists: the per-trigger backoff above (`triggerFailures`) is driven
 * by session *outcome* events, and a plan cap is checked inside `createSession`
 * BEFORE a session row exists. No session row means no `session_failed` event,
 * which means `recordTriggerFailure` never runs and the backoff gate never
 * engages — so an over-cap workspace re-fired every one of its cron triggers,
 * at full rate, forever: ~372 identical failures a day from a single trial
 * workspace (Sentry MASKIN-DEV-K).
 *
 * The credentials case reaches this map by TWO routes, because the two
 * session-start paths report it differently:
 *
 *  - Local Docker (`launchContainer`) throws, so it arrives through
 *    `handleSessionCreateFailure` like the plan cap does.
 *  - Production (`SessionDispatchQueue` → `SessionDispatcher`) *returns* the
 *    failure as a value, and `SessionManager` has already returned by then, so
 *    nothing rejects here at all. That path arrives through
 *    `handleDispatchPermanentFailure`, wired as the queue's `onPermanentFailure`
 *    in `index.ts`. Without it this suppression would be inert in production
 *    for exactly the workspace it was written for — ~82/day from one enterprise
 *    workspace with no credentials connected (MASKIN-DEV-6).
 *
 * Deliberately NOT implemented as `triggers.enabled = false`: that is lossy.
 * Once flipped we cannot tell "Maskin paused this for billing" apart from "the
 * user turned it off", so a workspace that later upgrades would find its
 * automations silently still off with no safe way to restore them. This map is
 * advisory, expires on its own, and never mutates user intent.
 */
interface WorkspaceSuppression {
	/** Firing resumes on its own once `now >= until`. */
	until: Date
	reason: string
	/** Persisted alongside the row for diagnosis; never read back into the hot path. */
	metadata?: Record<string, unknown>
}

/**
 * A provider-supplied reset time (session_failed data.retry_at) further out
 * than the queue's retention would strand queued events past their 7 days, so
 * it is treated like an unparseable one and the exponential fallback runs.
 */
const RETRY_AT_MAX_MS = QUEUE_RETENTION_MS

/**
 * Fallback pause for a cap with no known reset time. `PlanCapExceededError`
 * normally carries `periodEnd` (Stripe's `current_period_end`), but it is
 * nullable — a workspace whose Stripe webhook has not landed yet has no period
 * at all. One hour keeps a capped workspace quiet without stranding it for a
 * whole billing cycle on missing metadata.
 */
const PLAN_CAP_FALLBACK_SUPPRESSION_MS = 60 * 60_000

/**
 * Fallback pause for a free trial that used up its one-time budget and has no period end. Nothing
 * resets it but the owner picking a plan, and a purchase logs a workspace event that clears the
 * pause at once (`SUPPRESSION_CLEARING_ACTIONS`), so an hourly retry only adds refused starts.
 */
const TRIAL_CAP_FALLBACK_SUPPRESSION_MS = 24 * 60 * 60_000

/**
 * Pause for "this workspace has a credential, but it was rejected". It may come
 * back by itself (a refresh, a recovered subscription), so we re-check hourly,
 * and clear the entry outright on an entitlement-improving workspace event (see
 * `SUPPRESSION_CLEARING_ACTIONS`).
 */
const NO_CREDENTIALS_SUPPRESSION_MS = 60 * 60_000

/**
 * Pause for "this workspace has nothing configured at all". Unlike a plan cap
 * this has no natural expiry — nothing resets it but a human connecting a
 * credential, and every way of doing that logs a workspace event that clears
 * the pause (settings PATCH, and the Claude login import in
 * `routes/claude-oauth.ts`). The cap is only a backstop for a change that
 * slips past those events, so a stuck workspace retries about once a day
 * instead of once an hour. The pause is persisted, so it survives a restart.
 */
const NOTHING_CONFIGURED_SUPPRESSION_MS = 24 * 60 * 60_000

/** The pause for a non-transient credentials failure; see the two constants above for the lengths. */
function credentialsSuppression(now: Date, nothingConfigured: boolean): WorkspaceSuppression {
	const ms = nothingConfigured ? NOTHING_CONFIGURED_SUPPRESSION_MS : NO_CREDENTIALS_SUPPRESSION_MS
	return {
		until: new Date(now.getTime() + ms),
		reason: 'no LLM credentials connected for this workspace',
	}
}

/**
 * Workspace-event actions that mean "this workspace's entitlement may have
 * IMPROVED", and so should lift an active pause early (see `handleEvent`).
 *
 * This is an allowlist rather than a bare `entity_type === 'workspace'` check
 * because the failure paths emit workspace events too — and one of them emits
 * on the very path that sets the pause. `resolveClaudeCredentialsWithFailover`
 * inserts `claude_subscription_failover_triggered` while failing over
 * (`claude-failover.ts` `recordFailoverTransition`), and the same resolution
 * then raises `LlmCredentialsUnavailableError` → `not_logged_in` →
 * `handleDispatchPermanentFailure` → a pause. PG NOTIFY is asynchronous, so
 * that event routinely lands AFTER the pause is set and would delete it —
 * suppress, clear, re-fire, fail, repeat, reproducing the very flood this
 * exists to stop, while logging "suppression cleared — workspace updated" as
 * if a human had fixed something.
 *
 * It is equally NOT a bare `action === 'updated'` check: the two most important
 * resume signals for a plan cap are not spelled `updated`. A plan upgrade
 * arrives as `workspace_billing_updated` and a credit purchase as
 * `workspace_credit_topup` (both `routes/stripe-webhook.ts`), and a top-up
 * genuinely un-caps the workspace via `canUseCreditBalance`. Filtering to
 * `updated` alone would strand an upgrading customer for the rest of the pause
 * — up to a full billing period.
 *
 * Deliberately excluded: `workspace_billing_canceled` (`routes/billing.ts`) is
 * a downgrade, and the two failover actions above are failures, not fixes.
 */
const SUPPRESSION_CLEARING_ACTIONS = new Set([
	// routes/workspaces.ts — settings PATCH, incl. custom_llm and LLM keys.
	'updated',
	// routes/stripe-webhook.ts — plan change/renewal, and prepaid credit added.
	'workspace_billing_updated',
	'workspace_credit_topup',
	// lib/claude-oauth-recovery.ts — primary subscription probed healthy again.
	'claude_subscription_recovered',
])

/**
 * Trigger-entity actions `handleTriggerChange` acts on: a human (or a route)
 * creating, editing or deleting a trigger. Every other action on entity_type
 * 'trigger' is runner-authored bookkeeping about the trigger — `trigger_fired`
 * at three sites, `auto_paused`, and so on — and must leave backoff and
 * schedules alone. Resetting on those made a failing trigger clear its own
 * backoff each time it fired, so the exponential steps never escalated, and
 * the reset is also a queue drain point, so a cooling trigger's queue drained
 * early. Allowlist, not denylist, so a new runner-written action is safe by
 * default.
 */
const TRIGGER_CRUD_ACTIONS = new Set(['created', 'updated', 'deleted'])

/** Largest delay setTimeout honours (2^31-1 ms, ~24.8 days); above it Node fires after ~1 ms. */
const MAX_TIMEOUT_MS = 2_147_483_647

/** A reminder pinned to a step does nothing when it fires more than this long after its time. */
const REMINDER_MAX_LATE_MS = 60 * 60 * 1000
/** A reminder whose time is still this far off when it fires is left for the timer armed at its new time. */
const REMINDER_EARLY_FIRE_TOLERANCE_MS = 5_000

/** When a reminder's session fails to start it is tried again after this long, up to the attempt limit. */
const REMINDER_START_RETRY_MS = 60 * 1000
const REMINDER_START_MAX_ATTEMPTS = 5

/** The trigger fields a human edits; a change in any of them counts as an edit. */
function triggerFingerprint(trigger: typeof triggers.$inferSelect): string {
	return JSON.stringify([
		trigger.name,
		trigger.type,
		trigger.enabled,
		trigger.config,
		trigger.actionPrompt,
		trigger.targetActorId,
	])
}

/**
 * Sweep expired rows every 60s (per tech spec §3.2) — DELETE cooldown and
 * suppression rows whose expiry timestamp is more than one hour in the past.
 * Keeps the tables small; expired rows above 1h serve no purpose since neither
 * the in-memory Map nor the load path re-hydrates them.
 */
const COOLDOWN_SWEEP_INTERVAL_MS = 60_000
/** Rows older than 1h past their expiry are candidates for the sweep. */
const COOLDOWN_SWEEP_GRACE_MS = 60 * 60_000
/**
 * trigger_dispatches rows are retained for 30 days after dispatch, then
 * swept. Long enough that no legitimate replay window ever exceeds it
 * (queue TTL is 7 days per §4.5), short enough to keep the table bounded.
 * Piggy-backs on the cooldown sweep interval — same 60s tick, one extra
 * DELETE. Tech spec §3.4.
 */
const DISPATCH_SWEEP_RETENTION_MS = 30 * 24 * 60 * 60_000

export class TriggerRunner {
	private db: Database
	private bridge: PgNotifyBridge
	private cronJobs: Map<string, Cron> = new Map()
	private reminderTimeouts: Map<string, NodeJS.Timeout> = new Map()
	private eventHandler: ((event: PgEvent) => void) | null = null
	private sessionEventHandler: ((event: PgEvent) => void) | null = null
	private triggerFailures: Map<string, TriggerFailureState> = new Map()
	/**
	 * triggerId -> cron ticks skipped in a row, and when the last skip event was
	 * written. Throttles the visible signal (see `recordCronSkip`). In-memory: after a restart the next skip writes
	 * an event again, which is the safe direction.
	 */
	private cronBackoffSkips: Map<string, { consecutive: number; lastEventAt: number }> = new Map()
	/**
	 * triggerId -> fingerprint of the editable config as of the last created or
	 * updated event. Lets `handleTriggerChange` tell a real edit from an updated
	 * event that changed nothing that matters (a Slack setup status write, a
	 * metadata touch). In-memory only: an unseen trigger counts as edited, so the
	 * first event after a restart resets, as it did before.
	 */
	private triggerFingerprints: Map<string, string> = new Map()
	/**
	 * workspaceId -> enabled event triggers, so `handleEvent` does not read the
	 * full rows (action_prompt included) from the database on every event. Cleared
	 * for a workspace on any trigger event (the hot-reload path), with a short TTL
	 * as a safety net for writes that emit no event. `eventTriggerVersions` stops a
	 * load that raced with an invalidation from storing stale rows.
	 */
	private eventTriggerCache: Map<string, { at: number; rows: (typeof triggers.$inferSelect)[] }> =
		new Map()
	private eventTriggerVersions: Map<string, number> = new Map()
	private eventTriggerCacheTtlMs = EVENT_TRIGGER_CACHE_TTL_MS
	/** workspaceId -> active workspace-wide pause. See `WorkspaceSuppression`. */
	private workspaceSuppressions: Map<string, WorkspaceSuppression> = new Map()
	/** Background sweep of expired cooldown / suppression rows (§3.2). */
	private cooldownSweepInterval: NodeJS.Timeout | null = null
	/** 30s drain sweep for the event queue (§4.4). */
	private queueSweepInterval: NodeJS.Timeout | null = null
	/** Scopes ('trigger:<id>' / 'workspace:<id>') being drained by THIS process, so two drains never interleave and break per-trigger FIFO. */
	private drainingScopes: Set<string> = new Set()
	// A session's terminal outcome can be reported more than once: e.g.
	// SessionManager.stopSession() writes a provisional session_failed row,
	// and the agent-server's own genuine completion report — if it arrives,
	// which is the normal case, not a rare race — overwrites it with the real
	// exit code (see markRemoteSessionComplete's stoppedByUser handling in
	// session-manager.ts). Both writes insert their own session_failed/
	// session_completed events row for audit-trail visibility, but they
	// represent ONE physical session outcome. This map ensures only the first
	// terminal event for a given session counts toward its trigger's
	// failure/backoff accounting — otherwise every explicit stop of a
	// trigger-spawned session double-counts as two failures instead of one.
	// (A stop now settles once as session_stopped, which is not handled below,
	// so it no longer counts as a failure at all; this map still covers any other
	// double report of one outcome.)
	private processedSessionOutcomes: Map<string, NodeJS.Timeout> = new Map()
	private static readonly SESSION_OUTCOME_DEDUPE_TTL_MS = 10 * 60_000

	/**
	 * deps.startSession exists so a test can run two runners in one process, each with its own fake
	 * (session-lifecycle keeps one module-level set of dependencies). Production passes nothing.
	 */
	private startSession: typeof startSession

	constructor(
		db: Database,
		bridge: PgNotifyBridge,
		_sessionManager: SessionManager,
		deps: { startSession?: typeof startSession } = {},
	) {
		this.db = db
		this.bridge = bridge
		this.startSession = deps.startSession ?? startSession
	}

	async start() {
		// Start event trigger listener
		this.eventHandler = (event: PgEvent) => {
			track(this.handleEvent(event)).catch((err) =>
				logger.error('Event handling failed', { error: String(err) }),
			)
		}
		this.bridge.on('event', this.eventHandler)

		// Listen for session completion/failure events for backoff tracking
		this.sessionEventHandler = (event: PgEvent) => {
			if (
				event.entity_type === 'session' &&
				(event.action === 'session_completed' ||
					event.action === 'session_failed' ||
					event.action === 'session_timeout')
			) {
				track(this.handleSessionOutcome(event)).catch((err) =>
					logger.error('Session outcome handling failed', { error: String(err) }),
				)
			}
		}
		this.bridge.on('event', this.sessionEventHandler)

		// Load and start cron triggers
		await this.loadCronTriggers()

		// Load and schedule reminder triggers
		await this.loadReminders()

		// Hydrate the in-memory cooldown and suppression Maps from Postgres so
		// backoff windows survive a server restart (fixes bet #7). Both throw
		// on read failure so boot fails fast — running with empty Maps against
		// a live DB is exactly the deploy-wipe bug this fix exists to prevent.
		// Ordered AFTER cron/reminder loads so cron scheduling side effects
		// (schedule → next tick) are attached before any freshly-hydrated
		// backoff can gate them — matters only for tests that assert on the
		// exact selectQueue order; runtime behaviour is order-independent
		// because triggers do not fire before the first cron tick.
		await this.loadCooldowns()
		await this.loadSuppressions()

		// Background sweep of expired rows keeps both tables bounded (§3.2).
		this.cooldownSweepInterval = setInterval(() => {
			this.sweepExpiredCooldowns().catch((err) =>
				logger.error('Cooldown sweep failed', { error: String(err) }),
			)
		}, COOLDOWN_SWEEP_INTERVAL_MS)
		this.cooldownSweepInterval.unref?.()

		// Background drain of the event queue (§4.4). Runs on every instance;
		// FOR UPDATE SKIP LOCKED keeps concurrent sweeps off each other's rows.
		this.queueSweepInterval = setInterval(() => {
			this.sweepEventQueue().catch((err) =>
				logger.error('Event queue sweep failed', { error: String(err) }),
			)
		}, QUEUE_SWEEP_INTERVAL_MS)
		this.queueSweepInterval.unref?.()

		logger.info('Trigger runner started')
	}

	async stop() {
		if (this.eventHandler) {
			this.bridge.off('event', this.eventHandler)
			this.eventHandler = null
		}
		if (this.sessionEventHandler) {
			this.bridge.off('event', this.sessionEventHandler)
			this.sessionEventHandler = null
		}
		for (const [_, job] of this.cronJobs) {
			job.stop()
		}
		this.cronJobs.clear()
		for (const [_, timeout] of this.reminderTimeouts) {
			clearTimeout(timeout)
		}
		this.reminderTimeouts.clear()
		for (const [_, timeout] of this.processedSessionOutcomes) {
			clearTimeout(timeout)
		}
		this.processedSessionOutcomes.clear()
		this.triggerFingerprints.clear()
		this.eventTriggerCache.clear()
		this.eventTriggerVersions.clear()
		this.workspaceSuppressions.clear()
		if (this.cooldownSweepInterval) {
			clearInterval(this.cooldownSweepInterval)
			this.cooldownSweepInterval = null
		}
		if (this.queueSweepInterval) {
			clearInterval(this.queueSweepInterval)
			this.queueSweepInterval = null
		}
	}

	private async recordTriggerFailure(
		triggerId: string,
		reason?: string,
		/** Provider-supplied reset time; replaces the exponential window when present. */
		backoffUntilOverride?: Date,
	): Promise<void> {
		const now = new Date()
		const existing = this.triggerFailures.get(triggerId)
		const count = (existing?.count ?? 0) + 1
		const backoffUntil = backoffUntilOverride ?? calculateBackoffUntil(count, now)

		// Persist FIRST, then update the in-memory cache. A DB write failure logs
		// ERROR and rethrows — silently falling back to memory-only reintroduces
		// the deploy-wipe bug this store exists to prevent (§6.3).
		try {
			await this.db
				.insert(triggerCooldowns)
				.values({
					triggerId,
					count,
					lastFailedAt: now,
					backoffUntil,
					reason: reason ?? null,
					updatedAt: now,
				})
				.onConflictDoUpdate({
					target: triggerCooldowns.triggerId,
					set: {
						count,
						lastFailedAt: now,
						backoffUntil,
						reason: reason ?? null,
						updatedAt: now,
					},
				})
		} catch (err) {
			logger.error('Failed to persist trigger cooldown', {
				triggerId,
				error: String(err),
			})
			throw err
		}

		this.triggerFailures.set(triggerId, {
			count,
			lastFailedAt: now,
			backoffUntil,
			reason,
		})
		logger.warn(
			`Trigger '${triggerId}' failure #${count}, in backoff until ${backoffUntil.toISOString()}`,
		)
	}

	/**
	 * True when this workspace is inside an active pause. Expired entries are
	 * dropped on read, which is what makes firing resume with no timer, no
	 * background sweep, and no restart.
	 */
	private isWorkspaceSuppressed(workspaceId: string, triggerName?: string): boolean {
		const suppression = this.workspaceSuppressions.get(workspaceId)
		if (!suppression) return false
		if (suppression.until <= new Date()) {
			this.workspaceSuppressions.delete(workspaceId)
			logger.info(`Workspace ${workspaceId} trigger suppression expired — resuming`)
			return false
		}
		// debug, not info: this is the hot path once a pause is active — it runs
		// on every scheduled tick of every trigger in the workspace, and logging
		// it at info would reproduce at the log layer exactly the flood this
		// suppression exists to stop.
		logger.debug(
			`Trigger${triggerName ? ` '${triggerName}'` : ''} skipped — workspace ${workspaceId} suppressed until ${suppression.until.toISOString()} (${suppression.reason})`,
		)
		return true
	}

	/**
	 * Lifts a pause early. Called when a workspace is updated, so upgrading a
	 * plan or connecting a Claude subscription resumes automations on the next
	 * tick instead of after the pause runs out.
	 *
	 * DELETEs the persisted row too so the pause doesn't come back on the next
	 * restart via loadSuppressions(). DB delete failures log ERROR and rethrow
	 * — same rationale as recordTriggerFailure (§6.3).
	 */
	private async clearWorkspaceSuppression(workspaceId: string): Promise<void> {
		if (!this.workspaceSuppressions.delete(workspaceId)) return
		try {
			await this.db
				.delete(workspaceSuppressions)
				.where(eq(workspaceSuppressions.workspaceId, workspaceId))
		} catch (err) {
			logger.error('Failed to delete persisted workspace suppression', {
				workspaceId,
				error: String(err),
			})
			throw err
		}
		logger.info(`Workspace ${workspaceId} trigger suppression cleared — workspace updated`)
		this.drainWorkspaceQueue(workspaceId, 'workspace_unsuppress').catch((err) =>
			logger.error('Workspace queue drain failed', { workspaceId, error: String(err) }),
		)
	}

	/**
	 * The single `.catch()` for every `createSession` call in this file.
	 *
	 * Splits session-creation failures into two kinds:
	 *
	 *  - A workspace-level entitlement state (over cap, no credentials). Expected,
	 *    actionable only by the customer, and permanent until they act — so it
	 *    pauses the whole workspace and logs `warn` ONCE per pause. Reporting
	 *    these at `error` on every repeat is what made two customer config
	 *    states into 3,675 Sentry events.
	 *  - Anything else. Still `error`, and now rare enough to be worth alerting on.
	 */
	private async handleSessionCreateFailure(
		workspaceId: string,
		err: unknown,
		triggerName?: string,
		trigger?: Pick<typeof triggers.$inferSelect, 'id' | 'targetActorId' | 'type'>,
	): Promise<void> {
		const now = new Date()

		// A refused self-started run (cap, back-off, daily budget) is a decision, not a failure.
		// The refusal is already logged and written as a session_admission event.
		if (err instanceof SessionNotAdmittedError) return

		if (err instanceof PlanCapExceededError) {
			// A refused trigger start because the plan is used up (not a trial still waiting for its
			// card). Sent once per workspace and period by the event itself.
			if (trigger && !(err instanceof TrialNotStartedError)) {
				void trackTriggerSkipped({
					workspaceId,
					triggerId: trigger.id,
					agentId: trigger.targetActorId,
					triggerType: trigger.type,
					reason: 'plan_cap',
					periodEnd: err.periodEnd,
				})
			}
			// A TrialNotStartedError drops the event that hit it on purpose: its dispatch claim stays
			// (so a replay is skipped) and the queue marks the row replayed. Held events from before
			// the card are not worth firing days later, so the first-run work starts from the card
			// step's start hook instead (startWelcomeAfterTrial in routes/billing.ts).
			// `periodEnd` is Unix MILLISECONDS. Stripe writes `current_period_end`
			// in seconds, but checkPlanCap converts it before constructing this
			// error (llm-routing.ts `effectivePeriodEnd` takes and returns ms) —
			// so it needs no scaling here. Multiplying by 1000 would push `until`
			// tens of thousands of years out and make the pause permanent.
			const until =
				err.periodEnd !== null && err.periodEnd > now.getTime()
					? new Date(err.periodEnd)
					: new Date(
							now.getTime() +
								// A trial with no future reset (no end date, or a 14 day clock that has
								// already run out) never resets on its own, so it gets the day-long
								// pause rather than retrying hourly; a paid plan keeps the hour.
								(err.plan === 'trial'
									? TRIAL_CAP_FALLBACK_SUPPRESSION_MS
									: PLAN_CAP_FALLBACK_SUPPRESSION_MS),
						)
			await this.suppressWorkspace(
				workspaceId,
				{
					until,
					reason:
						err instanceof TrialNotStartedError
							? 'trial not started (waiting for a card)'
							: `${err.plan} plan used up`,
				},
				triggerName,
			)
			return
		}

		// `transient` means we could not REACH the provider to check, not that the
		// workspace is misconfigured. Pausing on that would take a workspace's
		// automations offline for an hour over a network blip, so let those fall
		// through to the error branch and retry on the next tick.
		// A resolution timeout is not a verdict on the credentials either: it
		// fails the session, not the workspace's automations.
		if (
			err instanceof LlmCredentialsUnavailableError &&
			!err.transient &&
			!(err instanceof CredentialResolutionTimeoutError) &&
			!(err instanceof SubscriptionStillLimitedError)
		) {
			await this.suppressWorkspace(
				workspaceId,
				credentialsSuppression(now, err.noCredentialsConfigured),
				triggerName,
			)
			return
		}

		logger.error('Container session creation failed', {
			workspaceId,
			trigger: triggerName,
			error: String(err),
		})
	}

	/**
	 * Entry point for the OTHER session-start path: in production
	 * `SessionManager` hands off to `SessionDispatchQueue` and returns, and the
	 * dispatcher reports failures as return values rather than throws — so a
	 * workspace with no LLM credentials never rejects the `createSession`
	 * promise that `handleSessionCreateFailure` is attached to. Without this the
	 * credential branch there is dead in production, and the trigger keeps firing
	 * on schedule against a workspace that cannot start a session
	 * (Sentry MASKIN-DEV-6). Wired in `index.ts` as the queue's
	 * `onPermanentFailure`.
	 *
	 * Only `not_logged_in` pauses. Every other permanent dispatch failure
	 * (no agent-server took it, a deleted actor) is about the session or the
	 * fleet, not the workspace's entitlement, and the existing per-trigger
	 * backoff — which DOES engage here, because this path emits `session_failed`
	 * — is the right response to those.
	 *
	 * A `not_logged_in` reaching this point is always the non-transient kind:
	 * `SessionDispatcher` returns `permanent_failure` with that classification
	 * only when `!err.transient`, and routes transient credential errors back
	 * through its retry path instead.
	 */
	handleDispatchPermanentFailure(
		workspaceId: string,
		reasonCode?: string,
		noCredentialsConfigured = false,
	): void {
		if (reasonCode !== 'not_logged_in') return
		const suppression = credentialsSuppression(new Date(), noCredentialsConfigured)
		this.suppressWorkspace(workspaceId, suppression).catch((err) =>
			logger.error('handleDispatchPermanentFailure: suppressWorkspace failed', {
				workspaceId,
				error: String(err),
			}),
		)
	}

	/**
	 * Records a pause. Only the transition into a pause logs — a workspace
	 * already suppressed for the same reason stays quiet, so the log carries one
	 * line per workspace per billing period rather than one per trigger per tick.
	 */
	private async suppressWorkspace(
		workspaceId: string,
		suppression: WorkspaceSuppression,
		triggerName?: string,
	): Promise<void> {
		const existing = this.workspaceSuppressions.get(workspaceId)
		const now = new Date()

		// Persist FIRST, then update the in-memory cache — same discipline as
		// recordTriggerFailure. Falling back to memory-only on DB failure would
		// silently reintroduce the deploy-wipe bug (§6.3).
		try {
			await this.db
				.insert(workspaceSuppressions)
				.values({
					workspaceId,
					suppressedUntil: suppression.until,
					reason: suppression.reason,
					metadata: suppression.metadata ?? null,
					createdAt: now,
					updatedAt: now,
				})
				.onConflictDoUpdate({
					target: workspaceSuppressions.workspaceId,
					set: {
						suppressedUntil: suppression.until,
						reason: suppression.reason,
						metadata: suppression.metadata ?? null,
						updatedAt: now,
					},
				})
		} catch (err) {
			logger.error('Failed to persist workspace suppression', {
				workspaceId,
				error: String(err),
			})
			throw err
		}

		this.workspaceSuppressions.set(workspaceId, suppression)
		if (existing && existing.until > now && existing.reason === suppression.reason) return

		logger.warn('Trigger sessions paused for workspace', {
			workspaceId,
			trigger: triggerName,
			reason: suppression.reason,
			until: suppression.until.toISOString(),
		})
	}

	private async resetTriggerBackoff(triggerId: string): Promise<void> {
		if (!this.triggerFailures.has(triggerId)) return
		try {
			await this.db.delete(triggerCooldowns).where(eq(triggerCooldowns.triggerId, triggerId))
		} catch (err) {
			logger.error('Failed to delete persisted trigger cooldown', {
				triggerId,
				error: String(err),
			})
			throw err
		}
		this.triggerFailures.delete(triggerId)
		logger.info(`Trigger '${triggerId}' backoff reset after successful session`)
		this.drainTriggerQueue(triggerId, 'backoff_lift').catch((err) =>
			logger.error('Trigger queue drain failed', { triggerId, error: String(err) }),
		)
	}

	private async handleSessionOutcome(event: PgEvent): Promise<void> {
		const sessionId = event.entity_id
		// Dedupe before any `await` so two events for the same session arriving
		// back-to-back can't both pass this check — see processedSessionOutcomes'
		// field comment above. A stale entry expires after
		// SESSION_OUTCOME_DEDUPE_TTL_MS, well past how long a genuine correction
		// report can realistically lag the provisional stop write.
		if (this.processedSessionOutcomes.has(sessionId)) return
		const dedupeTimeout = setTimeout(() => {
			this.processedSessionOutcomes.delete(sessionId)
		}, TriggerRunner.SESSION_OUTCOME_DEDUPE_TTL_MS)
		dedupeTimeout.unref?.()
		this.processedSessionOutcomes.set(sessionId, dedupeTimeout)

		// Look up the session to find which trigger spawned it, and whether the
		// session is itself a scheduler-fired retry (retry_of != null) or has a
		// retry scheduled (retry_at != null). §17.6: the trigger-runner defers
		// to session-retry-scheduler.ts on retry chains — it should not
		// double-account a subscription-limit failure as a trigger backoff, or
		// pre-emptively record a trigger failure for a session the scheduler is
		// about to retry on the same triggerId.
		const [session] = await this.db
			.select({
				triggerId: sessions.triggerId,
				retryOf: sessions.retryOf,
				retryAt: sessions.retryAt,
			})
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)

		if (!session?.triggerId) return

		// Scheduler-fired retry — the trigger's failure/backoff bookkeeping
		// already accounted for the original session; skip the re-fire so a
		// retry chain doesn't inflate the failure count.
		if (session.retryOf) return

		if (event.action === 'session_completed') {
			await this.resetTriggerBackoff(session.triggerId)
		} else if (session.retryAt) {
			// session_failed / session_timeout but the scheduler is going to
			// retry on the same triggerId — don't record a backoff yet; wait
			// for the retry chain's terminal outcome.
		} else {
			// session_failed or session_timeout with no retry scheduled. A
			// provider-truth reset time (§4.6) beats the exponential guess: the
			// trigger AND the workspace hold until then, and the queue drains when
			// it arrives.
			const retryAt = await this.readRetryAt(event)
			if (retryAt) {
				await this.recordTriggerFailure(session.triggerId, 'retry_at_x', retryAt)
				await this.suppressWorkspace(event.workspace_id, {
					until: retryAt,
					reason: 'retry_at_x',
					metadata: { source_event_id: event.event_id, retry_at: retryAt.toISOString() },
				})
				return
			}
			await this.recordTriggerFailure(session.triggerId, event.action)
		}
	}

	/**
	 * The provider's reset time from a credit-exhaustion session_failed, or null
	 * to fall back to the exponential backoff. Null when the
	 * event is not a classified credit_exhaustion carrying a string retry_at,
	 * or retry_at is unparseable, already past, or beyond RETRY_AT_MAX_MS —
	 * event data is external input, and an epoch-9999 timestamp would otherwise
	 * pause a workspace for good.
	 */
	private async readRetryAt(event: PgEvent): Promise<Date | null> {
		if (event.action !== 'session_failed') return null
		const data = await this.fetchEventData(event.event_id)
		if (data?.classification !== 'credit_exhaustion' || typeof data.retry_at !== 'string') {
			return null
		}
		const retryAt = new Date(data.retry_at)
		const now = Date.now()
		if (
			Number.isNaN(retryAt.getTime()) ||
			retryAt.getTime() <= now ||
			retryAt.getTime() - now > RETRY_AT_MAX_MS
		) {
			logger.warn('Ignoring unusable retry_at on session_failed — using exponential backoff', {
				eventId: event.event_id,
				retryAt: data.retry_at,
			})
			return null
		}
		return retryAt
	}

	private async fetchEventData(eventId: string): Promise<Record<string, unknown> | null> {
		const [row] = await this.db
			.select({ data: events.data })
			.from(events)
			.where(eq(events.id, Number(eventId)))
		return (row?.data as Record<string, unknown>) ?? null
	}

	/**
	 * `replay` narrows the pass to ONE trigger: the queue drain uses it to
	 * re-run a single cooling trigger's held event without re-dispatching the
	 * event to every healthy trigger that already handled it.
	 */
	private async handleEvent(event: PgEvent, replay?: { onlyTriggerId: string }) {
		// Hot-reload: react to trigger CRUD events
		if (event.entity_type === 'trigger') {
			this.invalidateEventTriggers(event.workspace_id)
			await this.handleTriggerChange(event)
			return
		}

		// A workspace event whose action is in SUPPRESSION_CLEARING_ACTIONS is the
		// signal that an entitlement may have IMPROVED — a plan upgrade, a credit
		// top-up, a settings PATCH, a recovered subscription. Clearing here is what
		// makes any of them take effect on the next tick rather than at the end of
		// the pause. The action filter is load-bearing in both directions; see the
		// constant for why neither `entity_type === 'workspace'` alone nor
		// `action === 'updated'` alone is correct.
		if (event.entity_type === 'workspace' && SUPPRESSION_CLEARING_ACTIONS.has(event.action)) {
			await this.clearWorkspaceSuppression(event.workspace_id)
		}

		if (this.isWorkspaceSuppressed(event.workspace_id)) {
			const suppression = this.workspaceSuppressions.get(event.workspace_id)
			if (suppression) {
				await this.holdDroppedEvent(event, {
					reason: suppression.reason === 'retry_at_x' ? 'retry_at_x' : 'workspace_suppression',
					triggerId: null,
					replayAfter: suppression.until,
				})
			}
			return
		}

		// Find matching event triggers for this workspace
		const workspaceEventTriggers = await this.getEventTriggers(event.workspace_id)
		const matchingTriggers = replay
			? workspaceEventTriggers.filter((t) => t.id === replay.onlyTriggerId)
			: workspaceEventTriggers

		// Lazily fetch event data from DB only when a trigger needs it (data is no longer in NOTIFY payload)
		let eventData: Record<string, unknown> | null | undefined
		const getEventData = async () => {
			if (eventData === undefined) {
				eventData = await this.fetchEventData(event.event_id)
			}
			return eventData
		}

		// Lazily resolve {current, previous} for object entity events. New-shape events
		// (`data.changes`) don't carry the full pre/post snapshots, so we hydrate `current`
		// from the objects table and reconstruct `previous` by reversing the recorded diff.
		// For `commented` events the same hydration runs — `current` carries the target
		// object's `type` so `filter.on_target_type` can match (tech spec §5.4 fold 6).
		// `previous` stays undefined for commented events; a comment is not an object mutation.
		let objectContext: { current?: ObjectData; previous?: ObjectData } | undefined
		const resolveObjectContext = async (): Promise<{
			current?: ObjectData
			previous?: ObjectData
		}> => {
			// Commented events carry no `data.previous` / `data.updated` / `data.changes`,
			// but `entity_id` still points at the object the comment landed on — so
			// hydrate `current` straight from the objects table and skip the diff path.
			if (event.action === 'commented') {
				if (!event.entity_id || !UUID_RE.test(event.entity_id)) return {}
				const [row] = await this.db
					.select()
					.from(objects)
					.where(eq(objects.id, event.entity_id))
					.limit(1)
				if (!row) return {}
				return { current: row as unknown as ObjectData }
			}
			const data = await getEventData()
			if (!data) return {}
			// Legacy `{previous, updated}` snapshot ships both sides intact.
			if (data.previous && data.updated) {
				return {
					current: data.updated as ObjectData,
					previous: data.previous as ObjectData,
				}
			}
			// New `{changes}` shape ships only the diff — hydrate current from the objects
			// table for object entities and reverse-patch to reconstruct previous.
			const changes = readChanges(data)
			if (!changes || !event.entity_id || !UUID_RE.test(event.entity_id)) return {}
			const [row] = await this.db
				.select()
				.from(objects)
				.where(eq(objects.id, event.entity_id))
				.limit(1)
			if (!row) return {}
			const current = row as unknown as ObjectData
			const previous = reversePatch(
				current as unknown as Record<string, unknown>,
				changes,
			) as unknown as ObjectData
			return { current, previous }
		}
		const getObjectContext = async () => {
			if (objectContext === undefined) objectContext = await resolveObjectContext()
			return objectContext
		}

		// Flows the event's object sits in, read once per event and only when a trigger
		// being matched names `loop_ids`. The edge runs flow -> item, so the item is the
		// target. Read at handling time: an edge added after the event is not seen.
		let loopIds: string[] | undefined
		const getLoopIds = async (): Promise<string[]> => {
			if (loopIds !== undefined) return loopIds
			if (!event.entity_id || !UUID_RE.test(event.entity_id)) {
				loopIds = []
				return loopIds
			}
			const rows = await this.db
				.select({ sourceId: relationships.sourceId })
				.from(relationships)
				.where(
					and(
						openLinks,
						eq(relationships.targetId, event.entity_id),
						eq(relationships.type, 'in_loop'),
						eq(relationships.sourceType, 'object'),
						eq(relationships.targetType, 'object'),
					),
				)
			loopIds = rows.map((r) => r.sourceId)
			return loopIds
		}

		// Build the record the matcher walks for `filter` and `conditions`. For
		// object-update events the natural root is the hydrated `current` row
		// (so `filter.status` works). For `commented` events the natural root
		// is the event's data JSON with two virtual keys added: `actorId` from
		// the event row so `filter.actorId` matches the author (the JSON
		// payload has no author field), and `on_target_type` from the hydrated
		// object row so `filter.on_target_type` pins to bet/task/insight (tech
		// spec §5.4 fold 6), plus `driver` from the same row so a condition on
		// the commented item's driver reads like it does on updated events.
		// For every other event action the root stays the
		// raw data payload — no shape change.
		//
		// `withLoopIds` adds the virtual key `loop_ids` on object-update events: the
		// ids of every flow the object has an `in_loop` edge from. Only callers whose
		// trigger names that key ask for it, so other triggers pay no extra query.
		const buildFilterRoot = async (
			data: Record<string, unknown>,
			opts: { withLoopIds?: boolean } = {},
		): Promise<Record<string, unknown>> => {
			if (event.action === 'commented') {
				const ctx = await getObjectContext()
				const target = ctx.current as { type?: string; driver?: string | null } | undefined
				const targetType = target?.type
				return {
					...data,
					actorId: event.actor_id,
					...(targetType !== undefined ? { on_target_type: targetType } : {}),
					...(target ? { driver: target.driver ?? null } : {}),
				}
			}
			const isObjectUpdate = event.action === 'updated' || event.action === 'status_changed'
			if (isObjectUpdate) {
				const ctx = await getObjectContext()
				const root = (ctx.current ?? data) as Record<string, unknown>
				if (!opts.withLoopIds) return root
				// Left off when the object is in no flow, so `is_not_set` reads as "in no flow".
				const ids = await getLoopIds()
				return ids.length > 0 ? { ...root, loop_ids: ids } : root
			}
			return data
		}

		for (const trigger of matchingTriggers) {
			const config = trigger.config as Record<string, unknown>

			// Check if event matches trigger config
			// slack.message is a catch-all that matches any slack message subtype
			if (config.entity_type && config.entity_type !== event.entity_type) {
				if (
					config.entity_type !== 'slack.message' ||
					!event.entity_type.startsWith('slack.') ||
					!event.entity_type.endsWith('_message')
				) {
					continue
				}
			}
			if (config.action && config.action !== event.action) continue

			// Check filter conditions — for status_changed / updated events the entity lives
			// on `data.updated` (legacy) or must be hydrated from the objects table (new
			// {changes} shape). For `commented` the root merges `data`, the comment's
			// `actorId`, and the target object's `__target_type` (tech spec §5.4 fold 6).
			//
			// Matcher v2 (tech spec §2.1): array-valued entries take any-of semantics
			// and a miss that can mean a dead trigger emits `trigger_match_failed` so
			// the bet #8 dashboard can watch dead triggers reactivate. A plain scalar
			// mismatch is a normal "not for me" and emits nothing.
			if (config.filter) {
				const data = await getEventData()
				if (!data) continue
				const filterRoot = await buildFilterRoot(data)
				const filter = config.filter as Record<string, unknown>
				const result = evaluateFilterV2(filter, filterRoot)
				if (!result.matches) {
					if (shouldReportMatchMiss(result.missShape)) {
						void trackTriggerMatchFailed({
							workspaceId: event.workspace_id,
							triggerId: trigger.id,
							eventId: event.event_id,
							filterShape: result.missShape,
						})
					}
					continue
				}
			}

			// Check status transition conditions
			if (config.from_status || config.to_status) {
				const { previous, current } = await getObjectContext()
				if (config.from_status && previous?.status !== config.from_status) continue
				if (config.to_status && current?.status !== config.to_status) continue
			}

			// Check conditions — resolves against the full event payload with a `metadata`
			// fallback for legacy internal-object triggers. For updated/status_changed events
			// the "current" object (i.e. NEW.updated) is the natural root. For commented
			// events the root matches the filter root, so a condition like
			// `data.mentions contains <uuid>` reads the same shape.
			if (Array.isArray(config.conditions) && config.conditions.length > 0) {
				const data = await getEventData()
				if (!data) continue
				const conditionRoot = await buildFilterRoot(data, {
					withLoopIds: namesLoopIds(config.conditions),
				})
				if (!evaluateConditions(config.conditions, conditionRoot)) continue
			}

			// Check backoff before firing
			const backoffState = this.triggerFailures.get(trigger.id)
			if (backoffState && backoffState.backoffUntil > new Date()) {
				logger.info(
					`Trigger '${trigger.name}' in backoff until ${backoffState.backoffUntil.toISOString()}, skipping`,
				)
				await this.holdDroppedEvent(event, {
					reason: backoffState.reason === 'retry_at_x' ? 'retry_at_x' : 'trigger_backoff',
					triggerId: trigger.id,
					replayAfter: backoffState.backoffUntil,
				})
				continue
			}

			// Run the agent
			logger.info(
				`Trigger '${trigger.name}' fired for event ${event.action} on ${event.entity_type}`,
			)

			// Enrich the event payload with the `data` column (stripped from NOTIFY for the 8KB
			// limit) so the agent can act directly on integration IDs like Gmail threadId / messageId
			// without round-tripping through get_events.
			const dataForPrompt = await getEventData()
			const eventForPrompt = { ...event, data: dataForPrompt ?? null }

			// Idempotency claim — S2 of the trigger-engine fix bet (tech spec §3.4).
			// During blue-green rolling deploys both
			// trigger-runner instances receive the same PG NOTIFY payload and
			// would otherwise both dispatch. First INSERT to succeed claims the
			// (trigger_id, event_id); the other's ON CONFLICT DO NOTHING returns
			// zero rows and the dispatch skips. Load-bearing during rollback per
			// §7.3.
			const eventIdBigint = Number(event.event_id)
			const claimed = await this.db
				.insert(triggerDispatches)
				.values({ triggerId: trigger.id, eventId: eventIdBigint })
				.onConflictDoNothing()
				.returning({ triggerId: triggerDispatches.triggerId })
			if (claimed.length === 0) {
				logger.info(
					`Trigger ${trigger.id} already dispatched event ${event.event_id} by another process`,
				)
				await trackTriggerDispatchDeduped({
					workspaceId: event.workspace_id,
					triggerId: trigger.id,
					eventId: event.event_id,
				})
				continue
			}

			// Batch window: hold the event and start ONE session for the whole window
			// instead of one per event (flushTriggerBatch). A failed hold falls through to
			// a session for this event alone, so the event is never lost to batching.
			const batchWindowMs = readBatchWindowMs(config)
			if (
				batchWindowMs !== null &&
				event.entity_type !== QUEUE_EVENT_ENTITY_TYPE &&
				!usesItemDriverTarget(config)
			) {
				const flushAt = await batchFlushAt(this.db, trigger.id, new Date(), batchWindowMs)
				const held = await enqueueDroppedEvent(this.db, event, {
					reason: BATCH_QUEUE_REASON,
					triggerId: trigger.id,
					replayAfter: flushAt,
				})
				if (held === 'queued') continue
			}

			// A trigger set to the item's driver starts whoever drives the item at this
			// moment, read from the same row the driver condition reads. No driver (or a
			// person driving it) means nobody to wake: log it and fall back to no one.
			let targetActorId = trigger.targetActorId
			if (usesItemDriverTarget(config)) {
				const data = await getEventData()
				const root: Record<string, unknown> = data ? await buildFilterRoot(data) : {}
				const driver = await this.resolveItemDriver(root.driver)
				if ('skipReason' in driver) {
					logger.info(`Trigger '${trigger.name}' skipped (${driver.skipReason})`)
					await recordEvent(this.db, {
						workspaceId: event.workspace_id,
						actorId: trigger.targetActorId,
						action: 'trigger_skipped',
						entityType: 'trigger',
						entityId: trigger.id,
						data: {
							trigger_name: trigger.name,
							reason: driver.skipReason,
							source_event_id: event.event_id,
							entity_id: event.entity_id,
						},
					})
					continue
				}
				targetActorId = driver.actorId
			}

			// Log trigger fired event
			await recordEvent(this.db, {
				workspaceId: event.workspace_id,
				actorId: targetActorId,
				action: 'trigger_fired',
				entityType: 'trigger',
				entityId: trigger.id,
				data: {
					trigger_name: trigger.name,
					prompt: trigger.actionPrompt,
					target_actor_id: targetActorId,
					source_event: event,
				},
			})

			const prompt = `${trigger.actionPrompt}\n\nTriggering event: ${JSON.stringify(eventForPrompt)}`
			const initiatedFrom = await loadInitiatedFromObject(this.db, event.entity_id)
			// Tracked, not awaited: the drain waits for the session row, handling of the next
			// trigger on this event does not.
			const started = this.startSession({
				workspaceId: event.workspace_id,
				actorId: targetActorId,
				callerKind: 'trigger',
				actionPrompt: prompt,
				triggerId: trigger.id,
				triggerType: trigger.type,
				sourceEventId: eventIdBigint,
				createdBy: trigger.createdBy,
				...initiatedFrom,
				// The model this trigger asks for, if any; the launch decides whether it can run it.
				// The origin is written by the server from the event that fired the trigger, so the
				// outside-content ceiling can tell inbound mail from a status change inside the workspace.
				config: {
					...requestedModelConfig(config.model, 'trigger'),
					origin: originOfEvent({ action: event.action, entityType: event.entity_type }),
				},
				await: 'none',
			})
				.then(async (handle) => {
					// Stamp the claim row with the session id. Diagnostic only —
					// if this UPDATE fails, the trigger_dispatches row still
					// guards against double-fire; its presence is the guarantee,
					// not session_id (tech spec §6.4).
					await this.db
						.update(triggerDispatches)
						.set({ sessionId: handle.sessionId })
						.where(
							and(
								eq(triggerDispatches.triggerId, trigger.id),
								eq(triggerDispatches.eventId, eventIdBigint),
							),
						)
						.catch((err) =>
							logger.debug('Could not stamp trigger_dispatches.session_id', {
								triggerId: trigger.id,
								eventId: event.event_id,
								sessionId: handle.sessionId,
								error: String(err),
							}),
						)

					// Link the object to the active session
					if (event.entity_id) {
						await this.db
							.update(objects)
							.set({ activeSessionId: handle.sessionId, updatedAt: new Date() })
							.where(eq(objects.id, event.entity_id))
							.catch((err) =>
								logger.debug('Could not link object to active session', {
									sessionId: handle.sessionId,
									entityId: event.entity_id,
									error: String(err),
								}),
							)
					}
				})
				.catch((err) =>
					this.handleSessionCreateFailure(event.workspace_id, err, trigger.name, trigger).catch(
						(persistErr) =>
							logger.error('handleSessionCreateFailure persistence failed', {
								workspaceId: event.workspace_id,
								trigger: trigger.name,
								error: String(persistErr),
							}),
					),
				)
			track(started)
		}
	}

	/** The agent to start for a trigger set to the item's driver, or why there is none. */
	private async resolveItemDriver(
		driver: unknown,
	): Promise<{ actorId: string } | { skipReason: 'item_has_no_driver' | 'item_driver_not_agent' }> {
		if (typeof driver !== 'string' || !UUID_RE.test(driver)) {
			return { skipReason: 'item_has_no_driver' }
		}
		const [actor] = await this.db
			.select({ type: actors.type })
			.from(actors)
			.where(eq(actors.id, driver))
			.limit(1)
		return actor?.type === 'agent' ? { actorId: driver } : { skipReason: 'item_driver_not_agent' }
	}

	private invalidateEventTriggers(workspaceId: string) {
		this.eventTriggerCache.delete(workspaceId)
		this.eventTriggerVersions.set(
			workspaceId,
			(this.eventTriggerVersions.get(workspaceId) ?? 0) + 1,
		)
	}

	private async getEventTriggers(workspaceId: string): Promise<(typeof triggers.$inferSelect)[]> {
		const cached = this.eventTriggerCache.get(workspaceId)
		if (cached && Date.now() - cached.at < this.eventTriggerCacheTtlMs) return cached.rows
		const version = this.eventTriggerVersions.get(workspaceId) ?? 0
		const rows = await this.db
			.select()
			.from(triggers)
			.where(
				and(
					eq(triggers.workspaceId, workspaceId),
					eq(triggers.type, 'event'),
					eq(triggers.enabled, true),
				),
			)
		if ((this.eventTriggerVersions.get(workspaceId) ?? 0) === version) {
			this.eventTriggerCache.set(workspaceId, { at: Date.now(), rows })
		}
		return rows
	}

	private async handleTriggerChange(event: PgEvent) {
		if (!TRIGGER_CRUD_ACTIONS.has(event.action)) return

		const triggerId = event.entity_id

		if (event.action === 'deleted') {
			this.triggerFingerprints.delete(triggerId)
			this.cronJobs.get(triggerId)?.stop()
			this.cronJobs.delete(triggerId)
			const timeout = this.reminderTimeouts.get(triggerId)
			if (timeout) {
				clearTimeout(timeout)
				this.reminderTimeouts.delete(triggerId)
			}
			// The triggers row is already gone (deleted event fires post-delete),
			// so the ON DELETE CASCADE on trigger_cooldowns.trigger_id has already
			// removed the persisted row — no DB write needed here beyond clearing
			// the in-memory Map.
			this.triggerFailures.delete(triggerId)
			this.cronBackoffSkips.delete(triggerId)
			logger.info(`Trigger '${triggerId}' removed (deleted)`)
			return
		}

		// For created/updated: fetch current state and (re-)schedule
		const [trigger] = await this.db
			.select()
			.from(triggers)
			.where(eq(triggers.id, triggerId))
			.limit(1)

		if (!trigger) return

		// Clear backoff state when a human edits or re-enables the trigger. An
		// updated event that changed none of the editable fields (a Slack setup
		// status write, a metadata touch) is not an edit and leaves it alone.
		const fingerprint = triggerFingerprint(trigger)
		const edited = this.triggerFingerprints.get(triggerId) !== fingerprint
		this.triggerFingerprints.set(triggerId, fingerprint)
		if (edited) await this.resetTriggerBackoff(triggerId)

		// Stop any existing schedule first
		this.cronJobs.get(triggerId)?.stop()
		this.cronJobs.delete(triggerId)
		const timeout = this.reminderTimeouts.get(triggerId)
		if (timeout) {
			clearTimeout(timeout)
			this.reminderTimeouts.delete(triggerId)
		}

		if (!trigger.enabled) {
			logger.info(`Trigger '${trigger.name}' disabled, not scheduling`)
			return
		}

		if (trigger.type === 'cron') {
			this.scheduleCron(trigger)
		} else if (trigger.type === 'reminder') {
			this.scheduleReminder(trigger)
		}

		logger.info(
			`Trigger '${trigger.name}' ${event.action === 'created' ? 'scheduled' : 'rescheduled'}`,
		)
	}

	private async loadCronTriggers() {
		const cronTriggers = await this.db
			.select()
			.from(triggers)
			.where(and(eq(triggers.type, 'cron'), eq(triggers.enabled, true)))

		for (const trigger of cronTriggers) {
			this.scheduleCron(trigger)
		}
	}

	private scheduleCron(trigger: typeof triggers.$inferSelect) {
		const config = trigger.config as Record<string, unknown>
		const expression = config.expression as string

		try {
			const job = new Cron(expression, { timezone: 'UTC' }, async (self) => {
				// The scheduled time, not the wall clock: two instances fire the same
				// tick a few ms apart and must derive the same dedupe key.
				await track(this.fireCronTrigger(trigger, self.currentRun() ?? new Date()))
			})

			this.cronJobs.set(trigger.id, job)
		} catch (err) {
			logger.error(`Invalid cron expression for trigger '${trigger.name}': ${expression}`, {
				triggerId: trigger.id,
				error: String(err),
			})
			// An enabled trigger with no schedule never fires: leave the reason on the trigger.
			void recordEvent(this.db, {
				workspaceId: trigger.workspaceId,
				actorId: trigger.targetActorId,
				action: 'trigger_skipped',
				entityType: 'trigger',
				entityId: trigger.id,
				data: {
					trigger_name: trigger.name,
					reason: 'registration_failed',
					expression: typeof expression === 'string' ? expression : null,
					error: String(err),
				},
			}).catch((recordErr) =>
				logger.error('Failed to record cron registration failure', {
					triggerId: trigger.id,
					error: String(recordErr),
				}),
			)
		}
	}

	/**
	 * Leaves a trace on the trigger itself when a cron tick is dropped, so an enabled
	 * trigger cannot go quiet unseen (the dialer trigger made no session for about 27
	 * hours). One `trigger_skipped` event per tick; after CRON_SKIP_EVENT_PER_TICK_LIMIT
	 * skips in a row, one per day. The count resets when a tick fires. Never throws: a
	 * failed write must not stop the tick handler.
	 */
	private async recordCronSkip(
		trigger: typeof triggers.$inferSelect,
		tick: Date,
		reason: CronSkipReason,
		extra: Record<string, unknown> = {},
	): Promise<void> {
		const nowMs = Date.now()
		const prev = this.cronBackoffSkips.get(trigger.id)
		const consecutive = (prev?.consecutive ?? 0) + 1
		const throttled = consecutive > CRON_SKIP_EVENT_PER_TICK_LIMIT
		if (throttled && prev && nowMs - prev.lastEventAt < CRON_SKIP_EVENT_INTERVAL_MS) {
			this.cronBackoffSkips.set(trigger.id, { consecutive, lastEventAt: prev.lastEventAt })
			return
		}
		this.cronBackoffSkips.set(trigger.id, { consecutive, lastEventAt: nowMs })
		try {
			await recordEvent(this.db, {
				workspaceId: trigger.workspaceId,
				actorId: trigger.targetActorId,
				action: 'trigger_skipped',
				entityType: 'trigger',
				entityId: trigger.id,
				data: {
					trigger_name: trigger.name,
					reason,
					...extra,
					tick: tick.toISOString(),
					skipped_in_a_row: consecutive,
				},
			})
		} catch (err) {
			logger.error('Failed to record skipped cron tick', {
				triggerId: trigger.id,
				error: String(err),
			})
		}
	}

	private async fireCronTrigger(trigger: typeof triggers.$inferSelect, tick: Date): Promise<void> {
		// Checked before the scope query and the `trigger_fired` event insert:
		// a suppressed workspace should cost nothing per tick, and must not
		// write an audit row claiming a trigger fired when no session follows.
		if (this.isWorkspaceSuppressed(trigger.workspaceId, trigger.name)) {
			const suppression = this.workspaceSuppressions.get(trigger.workspaceId)
			await this.recordCronSkip(trigger, tick, 'workspace_suppressed', {
				suppressed_until: suppression?.until.toISOString(),
				suppressed_reason: suppression?.reason,
			})
			return
		}

		const cronBackoff = this.triggerFailures.get(trigger.id)
		if (cronBackoff && cronBackoff.backoffUntil > new Date()) {
			logger.info(
				`Cron trigger '${trigger.name}' in backoff until ${cronBackoff.backoffUntil.toISOString()}, skipping`,
			)
			void trackTriggerCronTickDropped({
				workspaceId: trigger.workspaceId,
				triggerId: trigger.id,
				backoffUntil: cronBackoff.backoffUntil,
			})
			await this.recordCronSkip(
				trigger,
				tick,
				cronBackoff.reason === 'retry_at_x' ? 'retry_at_x' : 'trigger_backoff',
				{
					backoff_until: cronBackoff.backoffUntil.toISOString(),
					failure_count: cronBackoff.count,
				},
			)
			return
		}

		const config = (trigger.config as Record<string, unknown>) ?? {}

		// A heartbeat whose owner drives something still open (an active bet, a task in progress)
		// runs even when nobody is active: the work does not stop on a quiet weekend. It also names
		// that object on the wake it sends. A failed lookup counts as driving nothing, and the idle
		// guard below then decides as it always did.
		const drivenOpen: DrivenOpenObject | null =
			heartbeatOpenWorkOn(trigger.workspaceId) && isHeartbeatTrigger(trigger)
				? await findDrivenOpenObject(this.db, trigger).catch((err) => {
						logger.warn(
							`Heartbeat '${trigger.name}' open-work lookup failed — idle guard applies: ${String(err)}`,
						)
						return null
					})
				: null

		// Opt-in guard: a scheduled sweep in a workspace nobody has touched since
		// the last run would only burn allowance. Like the scope check below, it
		// returns before the `trigger_fired` event and the session. It fails open:
		// if the check cannot run, the trigger fires as it always did. It does not apply to
		// a heartbeat whose owner drives open work (above).
		if (config.skip_when_idle === true && !drivenOpen) {
			const idle = await isWorkspaceIdleSinceLastRun(this.db, trigger).catch((err) => {
				logger.warn(
					`Cron trigger '${trigger.name}' idle check failed — firing anyway: ${String(err)}`,
				)
				return false
			})
			// The first flow of a new outside workspace keeps running while its owner is away, for the
			// first 14 days and inside a spend ceiling (lib/first-routine-window.ts). Fails closed: if
			// the window cannot be read, the idle skip stands as before.
			const window = idle
				? await readFirstRoutineWindow(this.db, {
						workspaceId: trigger.workspaceId,
						triggerId: trigger.id,
					}).catch((err) => {
						logger.warn(
							`Cron trigger '${trigger.name}' first-routine window check failed — idle skip stands: ${String(err)}`,
						)
						return 'closed' as const
					})
				: 'closed'
			if (idle && window === 'open') {
				logger.info(
					`Cron trigger '${trigger.name}' runs although workspace ${trigger.workspaceId} is idle — first flow, first 14 days`,
				)
			} else if (idle) {
				const ceiling = window === 'ceiling_reached'
				logger.info(
					ceiling
						? `Cron trigger '${trigger.name}' skipped — first flow reached its spend ceiling in workspace ${trigger.workspaceId}`
						: `Cron trigger '${trigger.name}' skipped — no human activity in workspace ${trigger.workspaceId} since its last run`,
				)
				void trackTriggerSkipped({
					workspaceId: trigger.workspaceId,
					triggerId: trigger.id,
					agentId: trigger.targetActorId,
					triggerType: trigger.type,
					reason: ceiling ? 'first_routine_ceiling' : 'workspace_idle',
				})
				await this.recordCronSkip(
					trigger,
					tick,
					ceiling ? 'first_routine_ceiling' : 'idle',
					ceiling ? { ceiling_usd_cents: FIRST_ROUTINE_CEILING_CENTS } : {},
				)
				return
			}
		}

		// A handler trigger runs reviewed server code instead of (or before) a model session. A
		// config that cannot be read as a handler action stops here and never falls back to a
		// session: a session is the cost this exists to avoid.
		let action: TriggerCronAction
		try {
			action = parseCronAction(config)
		} catch (err) {
			logger.error(`Cron trigger '${trigger.name}' has an unusable action: ${String(err)}`)
			await this.recordHandlerRun(trigger, {
				status: 'error',
				startedAt: tick,
				endedAt: new Date(),
				error: err instanceof Error ? err.message : String(err),
			}).catch((recordErr) =>
				logger.error('Recording handler run failed', { error: String(recordErr) }),
			)
			return
		}
		if (action.kind !== 'session') {
			await this.fireHandlerTrigger(trigger, tick, action)
			return
		}

		const scope = parseCronScope(config.scope)

		// When a scope filter is present, the trigger only fires if the query
		// matches at least one row. Zero rows → no session, no `trigger_fired`
		// event. This satisfies the "does not spawn an empty session" contract
		// at the runner level, not via a silent agent exit.
		let scopeMatches: { id: string; title: string | null }[] | null = null
		if (scope) {
			// Fails open, like the idle check above: a gate that cannot run (a bad cast on a
			// hand-written value, a database error) lets the trigger fire as it always did.
			scopeMatches = await this.queryScopeMatches(trigger.workspaceId, scope).catch((err) => {
				logger.warn(
					`Cron trigger '${trigger.name}' scope check failed — firing anyway: ${String(err)}`,
				)
				return null
			})
			if (scopeMatches && scopeMatches.length === 0) {
				logger.info(
					`Cron trigger '${trigger.name}' skipped — scope matched 0 rows in workspace ${trigger.workspaceId}`,
				)
				void trackTriggerSkipped({
					workspaceId: trigger.workspaceId,
					triggerId: trigger.id,
					agentId: trigger.targetActorId,
					triggerType: trigger.type,
					reason: 'scope_matched_zero',
				})
				await this.recordCronSkip(trigger, tick, 'scope_matched_nothing')
				return
			}
		}

		// Idempotency claim, same table and same reason as the event path: during a
		// rolling deploy the old and new instance both hold this cron job, and the
		// old one only stops once the new one is healthy. Every cron tick would
		// otherwise start two sessions. A cron tick has no events row, so its key
		// is the negative of the tick's unix seconds; real event ids are positive
		// bigserials and can never collide with it. The 30-day purge covers these
		// rows too.
		const claimed = await this.db
			.insert(triggerDispatches)
			.values({ triggerId: trigger.id, eventId: -Math.floor(tick.getTime() / 1000) })
			.onConflictDoNothing()
			.returning({ triggerId: triggerDispatches.triggerId })
		if (claimed.length === 0) {
			logger.info(
				`Cron trigger '${trigger.name}' tick ${tick.toISOString()} already fired by another process`,
			)
			await this.recordCronSkip(trigger, tick, 'already_claimed')
			return
		}
		// The trigger is firing: the run of skipped ticks is over.
		this.cronBackoffSkips.delete(trigger.id)

		// Ask whether this daily heartbeat has anything to do and log the answer. After the claim, so
		// one instance writes it, and before trigger_fired is recorded, so the last run is still the
		// previous one. Fails open, like the idle check.
		const precheck = await this.recordHeartbeatPrecheck(trigger, tick)

		// Opt-in skip: only when the trigger sets skip_when_nothing_due and the pre-check found
		// nothing due. A failed check (null) or any reason, floor_reached included, runs as today.
		// No trigger_fired is written, so the last run stays the last real one and the floor holds.
		if (config.skip_when_nothing_due === true && precheck?.wouldSkip === true) {
			logger.info(`Heartbeat '${trigger.name}' skipped — pre-check found nothing due`)
			await recordEvent(this.db, {
				workspaceId: trigger.workspaceId,
				actorId: trigger.targetActorId,
				action: 'trigger_skipped',
				entityType: 'trigger',
				entityId: trigger.id,
				data: { trigger_name: trigger.name, reason: 'precheck idle' },
			})
			return
		}

		logger.info(`Cron trigger '${trigger.name}' firing`)

		const eventData: Record<string, unknown> = {
			trigger_name: trigger.name,
			prompt: trigger.actionPrompt,
			target_actor_id: trigger.targetActorId,
		}
		if (scopeMatches) eventData.scope_matches = scopeMatches

		await recordEvent(this.db, {
			workspaceId: trigger.workspaceId,
			actorId: trigger.targetActorId,
			action: 'trigger_fired',
			entityType: 'trigger',
			entityId: trigger.id,
			data: eventData,
		})

		const actionPrompt = scopeMatches
			? `${trigger.actionPrompt}\n\nScope matches: ${JSON.stringify(scopeMatches)}`
			: trigger.actionPrompt

		// driver_wake marks the run so DriverWaker reports whether it changed anything when it ends.
		// The tick lets the run be told how long it waited for a machine (lib/run-timing.ts).
		// requested_model is the model this trigger asks for, if any; the launch decides whether it
		// can run it.
		const driverWake = heartbeatWake(precheck, drivenOpen)
		const sessionConfig = {
			[SCHEDULED_FOR_CONFIG_KEY]: tick.toISOString(),
			...(driverWake ? { driver_wake: driverWake } : {}),
			...requestedModelConfig(config.model, 'trigger'),
		}

		const started = this.startSession({
			workspaceId: trigger.workspaceId,
			actorId: trigger.targetActorId,
			callerKind: 'trigger',
			actionPrompt,
			triggerId: trigger.id,
			triggerType: trigger.type,
			createdBy: trigger.createdBy,
			// Cron trigger: the scope may or may not match an object. NULL is the
			// correct value when no single originating object exists (spec §3.3,
			// cron/reminder rows).
			initiatedFromObjectId: null,
			config: sessionConfig,
			await: 'none',
		}).catch((err) =>
			this.handleSessionCreateFailure(trigger.workspaceId, err, trigger.name, trigger).catch(
				(persistErr) =>
					logger.error('handleSessionCreateFailure persistence failed', {
						workspaceId: trigger.workspaceId,
						trigger: trigger.name,
						error: String(persistErr),
					}),
			),
		)
		track(started)
	}

	/**
	 * A cron tick on a handler trigger: run the named handler, record the run, and for
	 * 'handler_then_session' start one session with the list the handler found, or none when the
	 * list is empty. Takes the same per-tick claim as the session path, so two instances holding
	 * the job (a rolling deploy) run the handler once.
	 */
	private async fireHandlerTrigger(
		trigger: typeof triggers.$inferSelect,
		tick: Date,
		action: Exclude<TriggerCronAction, { kind: 'session' }>,
	): Promise<void> {
		const claimed = await this.db
			.insert(triggerDispatches)
			.values({ triggerId: trigger.id, eventId: -Math.floor(tick.getTime() / 1000) })
			.onConflictDoNothing()
			.returning({ triggerId: triggerDispatches.triggerId })
		if (claimed.length === 0) {
			logger.info(
				`Cron trigger '${trigger.name}' tick ${tick.toISOString()} already fired by another process`,
			)
			return
		}

		logger.info(`Cron trigger '${trigger.name}' running handler '${action.handler.name}'`)
		const run = await runHandler({ db: this.db, trigger }, action)
		const matches = run.result?.matches ?? []
		const sessionPrompt = run.result?.sessionPrompt
		const startsSession =
			action.kind === 'handler_then_session' &&
			run.status === 'ok' &&
			(matches.length > 0 || !!sessionPrompt)

		await this.recordHandlerRun(trigger, run, {
			handler: action.handler.name,
			action_kind: action.kind,
			session_started: startsSession,
		}).catch((err) => logger.error('Recording handler run failed', { error: String(err) }))

		if (run.status === 'error') {
			logger.error(`Handler '${action.handler.name}' failed on trigger '${trigger.name}'`, {
				triggerId: trigger.id,
				error: run.error,
			})
			return
		}
		if (!startsSession) return

		await recordEvent(this.db, {
			workspaceId: trigger.workspaceId,
			actorId: trigger.targetActorId,
			action: 'trigger_fired',
			entityType: 'trigger',
			entityId: trigger.id,
			data: {
				trigger_name: trigger.name,
				prompt: trigger.actionPrompt,
				target_actor_id: trigger.targetActorId,
				handler: action.handler.name,
				handler_matches: matches,
			},
		})
		const started = this.startSession({
			workspaceId: trigger.workspaceId,
			actorId: trigger.targetActorId,
			callerKind: 'trigger',
			actionPrompt: sessionPrompt
				? `${trigger.actionPrompt}\n\n${sessionPrompt}`
				: `${trigger.actionPrompt}\n\nHandler matches: ${JSON.stringify(matches)}`,
			triggerId: trigger.id,
			triggerType: trigger.type,
			createdBy: trigger.createdBy,
			initiatedFromObjectId: null,
			await: 'none',
		}).catch((err) =>
			this.handleSessionCreateFailure(trigger.workspaceId, err, trigger.name, trigger).catch(
				(persistErr) =>
					logger.error('handleSessionCreateFailure persistence failed', {
						workspaceId: trigger.workspaceId,
						trigger: trigger.name,
						error: String(persistErr),
					}),
			),
		)
		track(started)
	}

	/**
	 * One event per handler run, written on the trigger the way a session's start and end are:
	 * start, end, result and error. The run is a record of what code did, not a session.
	 */
	private async recordHandlerRun(
		trigger: typeof triggers.$inferSelect,
		run: {
			status: 'ok' | 'error'
			startedAt: Date
			endedAt: Date
			result?: { summary: Record<string, unknown> }
			error?: string
		},
		extra: Record<string, unknown> = {},
	): Promise<void> {
		await recordEvent(this.db, {
			workspaceId: trigger.workspaceId,
			actorId: trigger.createdBy,
			action: 'handler_run',
			entityType: 'trigger',
			entityId: trigger.id,
			data: {
				trigger_name: trigger.name,
				status: run.status,
				started_at: run.startedAt.toISOString(),
				ended_at: run.endedAt.toISOString(),
				duration_ms: run.endedAt.getTime() - run.startedAt.getTime(),
				result: run.result?.summary ?? null,
				error: run.error ?? null,
				...extra,
			},
		})
	}

	/**
	 * The heartbeat pre-check (bet "Agents take the lead", sweep task, item 4). Writes what it found
	 * as a heartbeat_precheck event on the trigger and as driver_woken (source heartbeat, outcome
	 * skipped_nothing_due when it would skip). It does not stop a run itself: still record-only
	 * unless the trigger sets skip_when_nothing_due, which fireCronTrigger acts on. Setting that
	 * needs the owners' agreement.
	 */
	private async recordHeartbeatPrecheck(
		trigger: typeof triggers.$inferSelect,
		tick: Date,
	): Promise<PrecheckResult | null> {
		// Off means today's reach: only a heartbeat that carries the marker gets a pre-check.
		const isHeartbeat = heartbeatOpenWorkOn(trigger.workspaceId)
			? isHeartbeatTrigger(trigger)
			: isDailyHeartbeat(trigger)
		if (!isHeartbeat) return null
		try {
			const result = decidePrecheck(await readPrecheckFacts(this.db, trigger, tick))
			logger.info(
				`Heartbeat '${trigger.name}' pre-check: ${result.wouldSkip ? 'would have skipped' : 'has work'}`,
				{ trigger_id: trigger.id, reasons: result.reasons },
			)
			await recordEvent(this.db, {
				workspaceId: trigger.workspaceId,
				actorId: trigger.targetActorId,
				action: 'heartbeat_precheck',
				entityType: 'trigger',
				entityId: trigger.id,
				data: {
					would_skip: result.wouldSkip,
					reasons: result.reasons,
					last_run_at: result.facts.lastRunAt?.toISOString() ?? null,
					overdue: result.facts.overdue,
					missing: result.facts.missing,
					other_actor_events: result.facts.otherActorEvents,
					new_insights: result.facts.newInsights,
				},
			})
			if (result.wouldSkip) {
				void trackDriverWoken({
					workspaceId: trigger.workspaceId,
					agentId: trigger.targetActorId,
					source: 'heartbeat',
					reason: 'nothing_due',
					outcome: 'skipped_nothing_due',
				})
			}
			return result
		} catch (err) {
			logger.warn(`Heartbeat '${trigger.name}' pre-check failed, running anyway: ${String(err)}`)
			return null
		}
	}

	private async queryScopeMatches(
		workspaceId: string,
		scope: CronScope,
	): Promise<{ id: string; title: string | null }[]> {
		return await queryCronScopeMatches(this.db, workspaceId, scope, SCOPE_MATCH_LIMIT)
	}

	private async loadReminders() {
		const reminderTriggers = await this.db
			.select()
			.from(triggers)
			.where(and(eq(triggers.type, 'reminder'), eq(triggers.enabled, true)))

		for (const trigger of reminderTriggers) {
			this.scheduleReminder(trigger)
		}
	}

	/**
	 * Hydrate `triggerFailures` from `trigger_cooldowns` at boot — reads every
	 * row whose `backoff_until` is still in the future and whose trigger still
	 * exists (§3.2, §7.1).
	 *
	 * A DB read failure THROWS: booting with empty Maps against a live DB is
	 * exactly the deploy-wipe bug this table exists to prevent (§6.3).
	 */
	private async loadCooldowns(): Promise<void> {
		const now = new Date()
		let rows: {
			triggerId: string
			count: number
			lastFailedAt: Date
			backoffUntil: Date
			reason: string | null
		}[]
		try {
			rows = await this.db
				.select({
					triggerId: triggerCooldowns.triggerId,
					count: triggerCooldowns.count,
					lastFailedAt: triggerCooldowns.lastFailedAt,
					backoffUntil: triggerCooldowns.backoffUntil,
					reason: triggerCooldowns.reason,
				})
				.from(triggerCooldowns)
				.innerJoin(triggers, eq(triggers.id, triggerCooldowns.triggerId))
				.where(gt(triggerCooldowns.backoffUntil, now))
		} catch (err) {
			logger.error('Failed to load trigger cooldowns from DB', { error: String(err) })
			throw err
		}

		let loaded = 0
		for (const row of rows) {
			this.triggerFailures.set(row.triggerId, {
				count: row.count,
				lastFailedAt: row.lastFailedAt,
				backoffUntil: row.backoffUntil,
				reason: row.reason ?? undefined,
			})
			loaded++
		}
		logger.info(`Trigger cooldowns loaded — ${loaded} active`)
	}

	/**
	 * Same as loadCooldowns, but for `workspace_suppressions`. Read failures
	 * throw for the same fail-fast reason.
	 */
	private async loadSuppressions(): Promise<void> {
		const now = new Date()
		let rows: {
			workspaceId: string
			suppressedUntil: Date
			reason: string
		}[]
		try {
			rows = await this.db
				.select({
					workspaceId: workspaceSuppressions.workspaceId,
					suppressedUntil: workspaceSuppressions.suppressedUntil,
					reason: workspaceSuppressions.reason,
				})
				.from(workspaceSuppressions)
				.where(gt(workspaceSuppressions.suppressedUntil, now))
		} catch (err) {
			logger.error('Failed to load workspace suppressions from DB', { error: String(err) })
			throw err
		}

		let loaded = 0
		for (const row of rows) {
			this.workspaceSuppressions.set(row.workspaceId, {
				until: row.suppressedUntil,
				reason: row.reason,
			})
			loaded++
		}
		logger.info(`Workspace suppressions loaded — ${loaded} active`)
	}

	/**
	 * Sweep expired cooldown / suppression rows more than 1h past their
	 * expiry timestamp, and idempotency-claim rows older than 30 days.
	 * Keeps all three tables bounded (§3.2 + §3.4). Failures here log but
	 * do not throw — sweep is a cleanup, not a correctness gate.
	 */
	private async sweepExpiredCooldowns(): Promise<void> {
		const cutoff = new Date(Date.now() - COOLDOWN_SWEEP_GRACE_MS)
		try {
			await this.db.delete(triggerCooldowns).where(lt(triggerCooldowns.backoffUntil, cutoff))
		} catch (err) {
			logger.warn('Trigger cooldown sweep failed', { error: String(err) })
		}
		try {
			await this.db
				.delete(workspaceSuppressions)
				.where(lt(workspaceSuppressions.suppressedUntil, cutoff))
		} catch (err) {
			logger.warn('Workspace suppression sweep failed', { error: String(err) })
		}
		const dispatchCutoff = new Date(Date.now() - DISPATCH_SWEEP_RETENTION_MS)
		try {
			await this.db
				.delete(triggerDispatches)
				.where(lt(triggerDispatches.dispatchedAt, dispatchCutoff))
		} catch (err) {
			logger.warn('Trigger dispatch sweep failed', { error: String(err) })
		}
		try {
			await sweepQueueRetention(this.db, new Date())
		} catch (err) {
			logger.warn('Trigger event queue retention sweep failed', { error: String(err) })
		}
	}

	/**
	 * Parks an event that is about to be dropped so it replays when the window
	 * lifts (tech spec §4.2). The queue's own
	 * audit events are never parked — see QUEUE_EVENT_ENTITY_TYPE.
	 */
	private async holdDroppedEvent(
		event: PgEvent,
		opts: Parameters<typeof enqueueDroppedEvent>[2],
	): Promise<void> {
		if (event.entity_type === QUEUE_EVENT_ENTITY_TYPE) return
		await enqueueDroppedEvent(this.db, event, opts)
	}

	/**
	 * Replays one trigger's held events in event_id order (§4.3). Skipped while
	 * the trigger is back inside a window or its workspace is suppressed — the
	 * rows stay pending for the next lift or sweep.
	 */
	private async drainTriggerQueue(
		triggerId: string,
		source: TriggerQueueDrainSource,
	): Promise<void> {
		await this.runDrain(
			`trigger:${triggerId}`,
			{ triggerId },
			source,
			(workspaceId) => {
				const backoff = this.triggerFailures.get(triggerId)
				return (
					(backoff !== undefined && backoff.backoffUntil > new Date()) ||
					this.isWorkspaceSuppressed(workspaceId)
				)
			},
			(event) => this.handleEvent(event, { onlyTriggerId: triggerId }),
		)
	}

	/**
	 * Replays a workspace's suppression-held events through the full matcher
	 * (§4.3): it re-checks the trigger list and each trigger's cooldown, so an
	 * event whose trigger is cooling moves on to that trigger's own queue.
	 */
	private async drainWorkspaceQueue(
		workspaceId: string,
		source: TriggerQueueDrainSource,
	): Promise<void> {
		await this.runDrain(
			`workspace:${workspaceId}`,
			{ workspaceId },
			source,
			(ws) => this.isWorkspaceSuppressed(ws),
			(event) => this.handleEvent(event),
		)
	}

	private async runDrain(
		scopeKey: string,
		scope: Parameters<typeof drainQueue>[1],
		source: TriggerQueueDrainSource,
		isHeld: (workspaceId: string) => boolean,
		replay: (event: PgEvent) => Promise<void>,
	): Promise<void> {
		if (this.drainingScopes.has(scopeKey)) return
		this.drainingScopes.add(scopeKey)
		try {
			const replayed = await drainQueue(this.db, scope, {
				source,
				isHeld,
				replay,
			})
			if (replayed > 0)
				logger.info(`Trigger event queue drained — ${replayed} replayed`, { scopeKey, source })
		} finally {
			this.drainingScopes.delete(scopeKey)
		}
	}

	/**
	 * 30s safety net (§4.4): drains any trigger or workspace whose held events
	 * have reached their replay_after, which is how a backoff or retry_at_x
	 * window that simply EXPIRED — no success event, no settings change to lift
	 * it — gets its events back.
	 */
	private async sweepEventQueue(): Promise<void> {
		const now = new Date()
		for (const triggerId of await findDueTriggerIds(this.db, now)) {
			await this.drainTriggerQueue(triggerId, 'sweep')
		}
		for (const workspaceId of await findDueWorkspaceIds(this.db, now)) {
			await this.drainWorkspaceQueue(workspaceId, 'sweep')
		}
		for (const triggerId of await findDueBatchTriggerIds(this.db, now)) {
			await this.flushTriggerBatch(triggerId)
		}
	}

	/**
	 * Starts one session for the batch a trigger has collected, once its window has
	 * closed. Held while the trigger is cooling or the workspace is suppressed (the rows
	 * stay pending), and dropped when the trigger is gone or switched off.
	 */
	private async flushTriggerBatch(triggerId: string): Promise<void> {
		const scopeKey = `batch:${triggerId}`
		if (this.drainingScopes.has(scopeKey)) return
		this.drainingScopes.add(scopeKey)
		try {
			const [trigger] = await this.db.select().from(triggers).where(eq(triggers.id, triggerId))
			if (!trigger || !trigger.enabled || trigger.type !== 'event') {
				await discardBatch(this.db, triggerId)
				return
			}
			const backoff = this.triggerFailures.get(triggerId)
			if (
				(backoff !== undefined && backoff.backoffUntil > new Date()) ||
				this.isWorkspaceSuppressed(trigger.workspaceId)
			) {
				return
			}
			const handed = await flushBatch(this.db, triggerId, (events) =>
				this.dispatchBatch(trigger, events),
			)
			if (handed > 0) {
				logger.info(`Trigger '${trigger.name}' batch flushed — ${handed} events in one session`)
			}
		} catch (err) {
			logger.error('Trigger batch flush failed — leaving rows pending', {
				triggerId,
				error: String(err),
			})
		} finally {
			this.drainingScopes.delete(scopeKey)
		}
	}

	/** Starts the one session for a closed batch; the prompt carries every event. */
	private async dispatchBatch(
		trigger: typeof triggers.$inferSelect,
		events: PgEvent[],
	): Promise<void> {
		const withData: Array<PgEvent & { data: Record<string, unknown> | null }> = []
		for (const e of events) withData.push({ ...e, data: await this.fetchEventData(e.event_id) })

		await recordEvent(this.db, {
			workspaceId: trigger.workspaceId,
			actorId: trigger.targetActorId,
			action: 'trigger_fired',
			entityType: 'trigger',
			entityId: trigger.id,
			data: {
				trigger_name: trigger.name,
				prompt: trigger.actionPrompt,
				target_actor_id: trigger.targetActorId,
				source_event: events[0],
				batch_size: events.length,
				source_event_ids: events.map((e) => e.event_id),
			},
		})

		const prompt =
			events.length === 1
				? `${trigger.actionPrompt}\n\nTriggering event: ${JSON.stringify(withData[0])}`
				: `${trigger.actionPrompt}\n\nThese ${events.length} events were collected in one batch window. Handle each one in turn, as if it had arrived alone. Triggering events: ${JSON.stringify(withData)}`
		const initiatedFrom = await loadInitiatedFromObject(this.db, events[0]?.entity_id)
		let handle: Awaited<ReturnType<typeof startSession>>
		try {
			handle = await this.startSession({
				workspaceId: trigger.workspaceId,
				actorId: trigger.targetActorId,
				callerKind: 'trigger',
				actionPrompt: prompt,
				triggerId: trigger.id,
				triggerType: trigger.type,
				createdBy: trigger.createdBy,
				...initiatedFrom,
				await: 'none',
			})
		} catch (err) {
			await this.handleSessionCreateFailure(trigger.workspaceId, err, trigger.name, trigger)
			// A pause keeps the batch for when it lifts; any other failure drops it, as a
			// single event's failed start always has.
			if (this.isWorkspaceSuppressed(trigger.workspaceId)) throw err
			return
		}

		// Diagnostic stamps only; the held rows and the dispatch claims are the guarantee.
		const eventIds = events.map((e) => Number(e.event_id))
		await this.db
			.update(triggerDispatches)
			.set({ sessionId: handle.sessionId })
			.where(
				and(
					eq(triggerDispatches.triggerId, trigger.id),
					inArray(triggerDispatches.eventId, eventIds),
				),
			)
			.catch((err) =>
				logger.debug('Could not stamp trigger_dispatches.session_id for batch', {
					triggerId: trigger.id,
					sessionId: handle.sessionId,
					error: String(err),
				}),
			)
		const entityIds = [
			...new Set(events.map((e) => e.entity_id).filter((id) => id && UUID_RE.test(id))),
		]
		if (entityIds.length > 0) {
			await this.db
				.update(objects)
				.set({ activeSessionId: handle.sessionId, updatedAt: new Date() })
				.where(inArray(objects.id, entityIds))
				.catch((err) =>
					logger.debug('Could not link batch objects to active session', {
						sessionId: handle.sessionId,
						error: String(err),
					}),
				)
		}
	}

	private scheduleReminder(trigger: typeof triggers.$inferSelect, attempt = 0) {
		const config = trigger.config as Record<string, unknown>
		const scheduledAt = new Date(config.scheduled_at as string)
		const remaining = Math.max(0, scheduledAt.getTime() - Date.now())
		// setTimeout treats a delay above 2^31-1 ms (~24.8 days) as 1 ms, which
		// would fire a far-future reminder at once. Arm at most MAX_TIMEOUT_MS and
		// re-arm from the timer callback until the real time is in range.
		const delay = attempt > 0 ? REMINDER_START_RETRY_MS : Math.min(remaining, MAX_TIMEOUT_MS)
		const clamped = attempt === 0 && remaining > MAX_TIMEOUT_MS

		const timeout = setTimeout(async () => {
			if (clamped) {
				this.scheduleReminder(trigger)
				return
			}
			this.reminderTimeouts.delete(trigger.id)
			try {
				const outcome = await track(this.fireReminder(trigger.id))
				if (outcome === 'start_failed' && attempt + 1 < REMINDER_START_MAX_ATTEMPTS) {
					this.scheduleReminder(trigger, attempt + 1)
				}
			} catch (err) {
				logger.error(`Reminder trigger '${trigger.name}' failed to fire`, {
					triggerId: trigger.id,
					error: String(err),
				})
			}
		}, delay)

		this.reminderTimeouts.set(trigger.id, timeout)
	}

	/**
	 * Fires one reminder. Reads the row again first, because the copy captured
	 * when the timer was armed can be hours or weeks old: a reminder that was
	 * disabled or deleted since must do nothing. The (trigger_id, event_id) claim
	 * in trigger_dispatches stops a second instance (rolling deploy) from firing
	 * the same reminder; the key is the negative of the scheduled time in unix
	 * seconds, the same scheme cron uses, so it cannot collide with an event id.
	 * The reminder is disabled only after the session row exists. When the start
	 * fails the claim is released and the reminder stays enabled, so it is retried
	 * and, failing that, fires again at the next boot.
	 *
	 * Deliberately NOT gated on isWorkspaceSuppressed: a reminder is one-shot, so
	 * skipping it here would drop it permanently rather than defer it. It still
	 * routes a start failure through handleSessionCreateFailure so an over-cap
	 * reminder is classified (and can open a pause) rather than paging.
	 */
	private async fireReminder(triggerId: string): Promise<'fired' | 'skipped' | 'start_failed'> {
		const [trigger] = await this.db.select().from(triggers).where(eq(triggers.id, triggerId))
		if (!trigger || !trigger.enabled || trigger.type !== 'reminder') return 'skipped'

		const config = trigger.config as {
			scheduled_at: string
			object_id?: string
			step_id?: string
			model?: string
			/** The model named for the wake-up session by schedule_next_step. */
			session_model?: string
		}
		const scheduledAt = new Date(config.scheduled_at)

		// A reminder pinned to a step is only worth acting on near its time. A late
		// one (boot after downtime, queued behind a deploy) leaves the step open for
		// the sweep rather than waking the owner on stale facts.
		if (config.step_id && Date.now() - scheduledAt.getTime() > REMINDER_MAX_LATE_MS) {
			await this.skipReminder(trigger, 'late')
			return 'skipped'
		}

		// A rescheduled reminder keeps its row, but a timer armed from the old copy can still fire
		// first. The update event arms the right timer, so this one does nothing and stays enabled.
		if (scheduledAt.getTime() - Date.now() > REMINDER_EARLY_FIRE_TOLERANCE_MS) return 'skipped'

		// A reminder pinned to a step only means something while the step is open. Closed,
		// replaced or blocked since, there is nobody to wake.
		if (config.step_id) {
			const [step] = await this.db
				.select({ status: nextSteps.status })
				.from(nextSteps)
				.where(eq(nextSteps.id, config.step_id))
			if (!step || step.status !== 'open') {
				await this.skipReminder(trigger, 'step_closed')
				return 'skipped'
			}
		}

		let objectLine = ''
		if (config.object_id) {
			const [object] = await this.db
				.select({ id: objects.id, title: objects.title, status: objects.status })
				.from(objects)
				.where(and(eq(objects.id, config.object_id), eq(objects.workspaceId, trigger.workspaceId)))
			if (!object) {
				await this.skipReminder(trigger, 'object_missing')
				return 'skipped'
			}
			objectLine = `\n\nThis wake-up is for the object "${object.title ?? ''}" (id ${object.id}, status ${object.status ?? 'none'}).${
				config.step_id ? ` Its next step is ${config.step_id}.` : ''
			}`
		}

		const claimKey = -Math.floor(scheduledAt.getTime() / 1000)
		const claimed = await this.db
			.insert(triggerDispatches)
			.values({ triggerId: trigger.id, eventId: claimKey })
			.onConflictDoNothing()
			.returning({ triggerId: triggerDispatches.triggerId })
		if (claimed.length === 0) {
			logger.info(`Reminder trigger '${trigger.name}' already fired by another process`)
			return 'skipped'
		}

		logger.info(`Reminder trigger '${trigger.name}' firing`)

		await recordEvent(this.db, {
			workspaceId: trigger.workspaceId,
			actorId: trigger.targetActorId,
			action: 'trigger_fired',
			entityType: 'trigger',
			entityId: trigger.id,
			data: {
				trigger_name: trigger.name,
				prompt: trigger.actionPrompt,
				target_actor_id: trigger.targetActorId,
				scheduled_at: config.scheduled_at,
				object_id: config.object_id ?? null,
				step_id: config.step_id ?? null,
			},
		})

		try {
			await this.startSession({
				workspaceId: trigger.workspaceId,
				actorId: trigger.targetActorId,
				callerKind: 'trigger',
				actionPrompt: `${trigger.actionPrompt}${objectLine}`,
				triggerId: trigger.id,
				triggerType: trigger.type,
				createdBy: trigger.createdBy,
				// Null for an unpinned reminder: there is no originating object.
				initiatedFromObjectId: config.object_id ?? null,
				// The scheduled time, so the run can be told how long it waited for a machine. A model named
				// when the wake-up was scheduled wins over the trigger's own; the launch decides whether it
				// can run it.
				config: {
					[SCHEDULED_FOR_CONFIG_KEY]: scheduledAt.toISOString(),
					...(requestedModelConfig(config.session_model, 'session') ??
						requestedModelConfig(config.model, 'trigger')),
				},
				await: 'none',
			})
		} catch (err) {
			await this.db
				.delete(triggerDispatches)
				.where(
					and(eq(triggerDispatches.triggerId, trigger.id), eq(triggerDispatches.eventId, claimKey)),
				)
			await this.handleSessionCreateFailure(trigger.workspaceId, err, trigger.name, trigger).catch(
				(persistErr) =>
					logger.error('handleSessionCreateFailure persistence failed', {
						workspaceId: trigger.workspaceId,
						trigger: trigger.name,
						error: String(persistErr),
					}),
			)
			return 'start_failed'
		}

		await this.disableReminder(trigger.id)
		if (config.step_id) {
			await this.db
				.update(nextSteps)
				.set({ wakeCount: sql`${nextSteps.wakeCount} + 1`, lastWokenAt: new Date() })
				.where(eq(nextSteps.id, config.step_id))
		}
		return 'fired'
	}

	private async disableReminder(triggerId: string) {
		await this.db
			.update(triggers)
			.set({ enabled: false, updatedAt: new Date() })
			.where(eq(triggers.id, triggerId))
	}

	/** Gives up on a reminder without starting a session: records why, then disables it. */
	private async skipReminder(trigger: typeof triggers.$inferSelect, reason: string) {
		logger.info(`Reminder trigger '${trigger.name}' skipped (${reason})`)
		await recordEvent(this.db, {
			workspaceId: trigger.workspaceId,
			actorId: trigger.targetActorId,
			action: 'trigger_skipped',
			entityType: 'trigger',
			entityId: trigger.id,
			data: { trigger_name: trigger.name, reason },
		})
		await this.disableReminder(trigger.id)
	}
}

/**
 * Whether a heartbeat in this workspace runs on a quiet day while its owner drives open work. Off
 * (the default) keeps today's behaviour in every part of the heartbeat path.
 */
function heartbeatOpenWorkOn(workspaceId: string): boolean {
	return isFlagEnabledForWorkspace(workspaceId, FLAGS.DRIVER_HEARTBEAT_OPEN_WORK)
}

/**
 * The marker a heartbeat run carries so DriverWaker reports, when the run ends, whether it changed
 * anything. Null when there is nothing to report: the pre-check could not run and the owner drives
 * nothing open. A run that was only started because the owner drives open work, and had no other
 * reason, says so instead of "nothing due".
 */
export function heartbeatWake(
	precheck: PrecheckResult | null,
	drivenOpen: DrivenOpenObject | null,
): { source: 'heartbeat'; reasons: DriverWakeReason[]; object?: DrivenOpenObject } | null {
	if (!precheck && !drivenOpen) return null
	const reasons: DriverWakeReason[] =
		precheck && !precheck.wouldSkip
			? precheck.reasons
			: drivenOpen
				? ['drives_open_work']
				: ['nothing_due']
	return { source: 'heartbeat', reasons, ...(drivenOpen ? { object: drivenOpen } : {}) }
}

/**
 * True when no person has acted in the trigger's workspace since the trigger
 * last fired (or since it was created, if it never has). A person acting is a
 * human-authored event, or a session a person started themselves (a chat
 * message starts one but is authored by the agent, so events alone miss it).
 * Agent and trigger activity does not count: that is exactly the spend this
 * guard exists to stop.
 */
export async function isWorkspaceIdleSinceLastRun(
	db: Database,
	trigger: Pick<typeof triggers.$inferSelect, 'id' | 'workspaceId' | 'createdAt'>,
): Promise<boolean> {
	const [lastFired] = await db
		.select({ createdAt: events.createdAt })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, trigger.workspaceId),
				eq(events.entityId, trigger.id),
				eq(events.action, 'trigger_fired'),
			),
		)
		.orderBy(desc(events.id))
		.limit(1)
	const since = lastFired?.createdAt ?? trigger.createdAt
	// No reference point means we cannot tell, so do not skip.
	if (!since) return false

	const [humanEvent] = await db
		.select({ id: events.id })
		.from(events)
		.innerJoin(actors, eq(actors.id, events.actorId))
		.where(
			and(
				eq(events.workspaceId, trigger.workspaceId),
				gt(events.createdAt, since),
				eq(actors.type, 'human'),
			),
		)
		.limit(1)
	if (humanEvent) return false

	const [humanSession] = await db
		.select({ id: sessions.id })
		.from(sessions)
		.innerJoin(actors, eq(actors.id, sessions.createdBy))
		.where(
			and(
				eq(sessions.workspaceId, trigger.workspaceId),
				isNull(sessions.triggerId),
				gt(sessions.createdAt, since),
				eq(actors.type, 'human'),
			),
		)
		.limit(1)
	return !humanSession
}

export interface CronScope extends ObjectFieldFilters {
	entity_type: string
	/** Any of these statuses. */
	status?: string[]
	metadata_eq?: Record<string, string>
	metadata_before_now?: string
}

/**
 * Query `objects` for the rows matching a cron trigger scope filter, scoped
 * to the trigger's workspace. Exported so integration tests can exercise the
 * JSONB metadata predicates and `timestamptz` cast against real Postgres —
 * mocked-DB unit tests can't catch a mis-cast or a JSONB coercion pitfall.
 */
export async function queryCronScopeMatches(
	db: Database,
	workspaceId: string,
	scope: CronScope,
	limit: number,
): Promise<{ id: string; title: string | null }[]> {
	const conditions: SQL[] = [
		eq(objects.workspaceId, workspaceId),
		eq(objects.type, scope.entity_type),
	]
	if (scope.status && scope.status.length > 0) {
		conditions.push(inArray(objects.status, scope.status))
	}
	conditions.push(...buildObjectFieldFilterConditions(scope))
	if (scope.metadata_eq) {
		for (const [key, value] of Object.entries(scope.metadata_eq)) {
			// Field name pre-validated by schema; guard against a hand-crafted
			// DB row that bypassed validation before inlining via sql.raw.
			if (!SAFE_METADATA_FIELD_NAME_RE.test(key)) continue
			conditions.push(sql`${objects.metadata}->>${sql.raw(`'${key}'`)} = ${value}`)
		}
	}
	if (scope.metadata_before_now) {
		const field = scope.metadata_before_now
		if (SAFE_METADATA_FIELD_NAME_RE.test(field)) {
			conditions.push(sql`(${objects.metadata}->>${sql.raw(`'${field}'`)})::timestamptz < now()`)
		}
	}
	return await db
		.select({ id: objects.id, title: objects.title })
		.from(objects)
		.where(and(...conditions))
		.limit(limit)
}

/**
 * Parse the `scope` block off a cron trigger config. Rejects anything that
 * isn't a plain object with an `entity_type` string plus optional
 * `metadata_eq` / `metadata_before_now`. Field names are pinned to
 * `SAFE_METADATA_FIELD_NAME_RE` so a hand-crafted DB row that skipped Zod
 * validation can never leak into the `sql.raw` path.
 */
export function parseCronScope(raw: unknown): CronScope | null {
	if (!raw || typeof raw !== 'object') return null
	const s = raw as Record<string, unknown>
	if (typeof s.entity_type !== 'string' || s.entity_type.length === 0) return null
	const scope: CronScope = { entity_type: s.entity_type }
	if (s.metadata_eq && typeof s.metadata_eq === 'object') {
		const eq: Record<string, string> = {}
		for (const [k, v] of Object.entries(s.metadata_eq as Record<string, unknown>)) {
			if (SAFE_METADATA_FIELD_NAME_RE.test(k) && typeof v === 'string') eq[k] = v
		}
		if (Object.keys(eq).length > 0) scope.metadata_eq = eq
	}
	if (
		typeof s.metadata_before_now === 'string' &&
		SAFE_METADATA_FIELD_NAME_RE.test(s.metadata_before_now)
	) {
		scope.metadata_before_now = s.metadata_before_now
	}
	const status = (Array.isArray(s.status) ? s.status : [s.status]).filter(
		(v): v is string => typeof v === 'string' && v.length > 0,
	)
	if (status.length > 0) scope.status = status
	// The four field filters share one definition with the list read. Entries that do not parse
	// are dropped one by one: a dropped entry widens the gate, so a bad row fires, never stalls.
	const empty = pickFieldNames(s.metadata_empty)
	if (empty.length > 0) scope.metadata_empty = empty
	const notEmpty = pickFieldNames(s.metadata_not_empty)
	if (notEmpty.length > 0) scope.metadata_not_empty = notEmpty
	if (s.metadata_older_than_days && typeof s.metadata_older_than_days === 'object') {
		const older: Record<string, number> = {}
		for (const [k, v] of Object.entries(s.metadata_older_than_days as Record<string, unknown>)) {
			if (
				SAFE_METADATA_FIELD_NAME_RE.test(k) &&
				typeof v === 'number' &&
				Number.isInteger(v) &&
				v >= 0 &&
				v <= OBJECT_FILTER_MAX_DAYS
			) {
				older[k] = v
			}
		}
		if (Object.keys(older).length > 0) scope.metadata_older_than_days = older
	}
	if (Array.isArray(s.metadata_compare)) {
		const compare: MetadataCompare[] = []
		for (const c of s.metadata_compare as Record<string, unknown>[]) {
			if (
				c &&
				typeof c.field === 'string' &&
				SAFE_METADATA_FIELD_NAME_RE.test(c.field) &&
				typeof c.op === 'string' &&
				(METADATA_COMPARE_OPS as readonly string[]).includes(c.op) &&
				typeof c.value === 'number' &&
				Number.isFinite(c.value)
			) {
				compare.push({ field: c.field, op: c.op as MetadataCompareOp, value: c.value })
			}
		}
		if (compare.length > 0) scope.metadata_compare = compare
	}
	return scope
}

function pickFieldNames(raw: unknown): string[] {
	if (!Array.isArray(raw)) return []
	return raw.filter(
		(v): v is string => typeof v === 'string' && SAFE_METADATA_FIELD_NAME_RE.test(v),
	)
}

export interface ObjectData {
	status?: string
	metadata?: Record<string, unknown>
}

export function getObjectFromData(data: Record<string, unknown> | null | undefined): {
	current?: ObjectData
	previous?: ObjectData
} {
	if (!data) return {}

	// updated / status_changed events have { previous, updated }
	if (data.previous && data.updated) {
		return {
			current: data.updated as ObjectData,
			previous: data.previous as ObjectData,
		}
	}

	// created events have the full object directly
	return { current: data as ObjectData }
}

/** Virtual key on object-update events: ids of the flows the object sits in. */
export const LOOP_IDS_KEY = 'loop_ids'

/**
 * True when a trigger's `conditions` name the virtual `loop_ids` key, so the
 * runner knows to load the object's flow membership before matching. Conditions
 * only: a `filter` entry is strict equality, which never matches a list.
 */
export function namesLoopIds(conditions: unknown): boolean {
	return (
		Array.isArray(conditions) &&
		conditions.some(
			(c) => !!c && typeof c === 'object' && (c as TriggerCondition).field === LOOP_IDS_KEY,
		)
	)
}

export interface TriggerCondition {
	field: string
	operator: string
	value?: unknown
}

/**
 * Resolve a dotted field path against a record. Returns undefined if any step is missing.
 * Example: resolvePath({ event: { channel: 'C1' } }, 'event.channel') === 'C1'
 */
export function resolvePath(
	root: Record<string, unknown> | null | undefined,
	path: string,
): unknown {
	if (!root) return undefined
	const parts = path.split('.')
	let cur: unknown = root
	for (const part of parts) {
		if (cur === null || cur === undefined) return undefined
		if (typeof cur !== 'object') return undefined
		cur = (cur as Record<string, unknown>)[part]
	}
	return cur
}

/**
 * Result of running the matcher v2 filter body against one event. On a miss,
 * `missShape` is the short label carried into `trigger_match_failed` so the
 * bet #8 dashboard can separate array-value dead triggers from scalar
 * mismatches on healthy triggers from missing hydration paths (§Observability
 * in the product spec).
 */
export type FilterMatchResult =
	| { matches: true }
	| {
			matches: false
			missShape: 'array_value_mismatch' | 'scalar_mismatch' | 'path_missing' | 'array_empty'
			failedKey: string
	  }

/**
 * Matcher v2 (tech spec §2.1). Semantics per filter entry:
 *  - Scalar value  → strict equality against `resolvePath(root, key)`.
 *  - Array value   → any-of: matches when the resolved actual is `===` any
 *    element of the array.
 *  - Empty array   → matches nothing (a filter that says "one of []" cannot
 *    fire; classify separately from `array_value_mismatch` so ops can spot
 *    the config bug).
 *  - Missing path  → `resolvePath` returned undefined; kept distinct from a
 *    value mismatch so a hydration slip does not read as a bad config.
 *
 * Short-circuits on first miss so a long filter map does not pay for every
 * entry when the first already disqualifies the event. Exported (over
 * inlined) so the matcher can be pinned as a contract-style spec table
 * separately from the trigger-runner boot dance.
 */
export function evaluateFilterV2(
	filter: Record<string, unknown>,
	root: Record<string, unknown>,
): FilterMatchResult {
	for (const [key, value] of Object.entries(filter)) {
		const actual = resolvePath(root, key)
		if (Array.isArray(value)) {
			if (value.length === 0) return { matches: false, missShape: 'array_empty', failedKey: key }
			if (value.includes(actual)) continue
			return {
				matches: false,
				missShape: actual === undefined ? 'path_missing' : 'array_value_mismatch',
				failedKey: key,
			}
		}
		if (actual === value) continue
		return {
			matches: false,
			missShape: actual === undefined ? 'path_missing' : 'scalar_mismatch',
			failedKey: key,
		}
	}
	return { matches: true }
}

/**
 * Resolve a condition field against the data root. Tries the literal/dotted path first;
 * if it doesn't resolve, falls back to `root.metadata[field]` so existing internal-object
 * triggers (which assumed an implicit metadata lookup) keep working.
 */
function resolveConditionField(
	root: Record<string, unknown> | null | undefined,
	field: string,
): unknown {
	const direct = resolvePath(root, field)
	if (direct !== undefined) return direct
	if (root && typeof root === 'object' && 'metadata' in root) {
		const metadata = (root as { metadata?: Record<string, unknown> }).metadata
		if (metadata && typeof metadata === 'object') {
			return metadata[field]
		}
	}
	return undefined
}

export function evaluateConditions(
	conditions: TriggerCondition[],
	data: Record<string, unknown> | null | undefined,
): boolean {
	return conditions.every((c) => evaluateCondition(c, data))
}

export function evaluateCondition(
	condition: TriggerCondition,
	data: Record<string, unknown> | null | undefined,
): boolean {
	const fieldValue = resolveConditionField(data, condition.field)
	const condValue = condition.value

	switch (condition.operator) {
		case 'is_set':
			return fieldValue !== null && fieldValue !== undefined
		case 'is_not_set':
			return fieldValue === null || fieldValue === undefined
		case 'equals':
			// biome-ignore lint/suspicious/noDoubleEquals: loose comparison for number/string coercion
			return fieldValue == condValue
		case 'not_equals':
			// biome-ignore lint/suspicious/noDoubleEquals: loose comparison for number/string coercion
			return fieldValue != condValue
		case 'greater_than':
			return Number(fieldValue) > Number(condValue)
		case 'less_than':
			return Number(fieldValue) < Number(condValue)
		case 'before': {
			const d = new Date(String(fieldValue))
			const t = new Date(String(condValue))
			return !Number.isNaN(d.getTime()) && !Number.isNaN(t.getTime()) && d < t
		}
		case 'after': {
			const d = new Date(String(fieldValue))
			const t = new Date(String(condValue))
			return !Number.isNaN(d.getTime()) && !Number.isNaN(t.getTime()) && d > t
		}
		case 'within_days': {
			const d = new Date(String(fieldValue))
			if (Number.isNaN(d.getTime())) return false
			const days = Number(condValue)
			if (Number.isNaN(days)) return false
			const diff = d.getTime() - Date.now()
			return diff >= 0 && diff <= days * 86_400_000
		}
		case 'contains':
			if (Array.isArray(fieldValue)) {
				return fieldValue.includes(condValue)
			}
			return String(fieldValue ?? '').includes(String(condValue ?? ''))
		case 'in': {
			if (!Array.isArray(condValue)) return false
			if (fieldValue === null || fieldValue === undefined) return false
			return condValue.includes(fieldValue)
		}
		case 'not_in': {
			if (!Array.isArray(condValue)) return true
			if (fieldValue === null || fieldValue === undefined) return true
			return !condValue.includes(fieldValue)
		}
		default:
			return false
	}
}

// ─── CommentDispatcher ─────────────────────────────────────────────────────
//
// Subscriber for the `commented` action on `object` entities — the internal
// event shape the shaping spec calls `comment_posted`. Owns the single code
// path for comment→dispatch, running the always-a-responder fallback ladder
// end to end with STOP semantics after the first matching case:
//   • noop_suppressed — `data.metadata.suppress_auto_dispatch === true` short-
//     circuits BEFORE mention / case 2 / case 3, so a bespoke-dispatch caller
//     (e.g. signup-welcome) can stamp the escape hatch on its own comment.
//   • noop_suppressed (agent author) — an agent's mention-free comment dispatches
//     nobody: it returns before case 0 / 2 / 3 (`isAgentMentionFreeComment`).
//   • case 1a mention — agent-actor mention → needs_input notification + agent
//     session; human-actor mention → needs_input notification only. Suppressed
//     when the mentioned actor authored the parent comment (`noop_self_authored`).
//   • case 0 self-authored — the object's own driver authored the comment.
//     Runs FIRST, before case 2 and case 3: there is nobody to ping, because
//     the driver wrote the comment itself. `noop_self_authored` with no
//     dispatch. Without this guard the comment falls past case 2 (whose shared
//     eligibility predicate excludes `driver === commenter`) into case 3, which
//     only checks the CoS for self-authorship — so a driven object would get a
//     CoS session for a comment its own driver wrote.
//   • case 2 driver fallback — no mentions AND joined `objects.driver` on
//     `event.entity_id` is non-null AND ≠ author AND ≠ parent-comment author.
//     Silent dispatch via `sessionManager.createSession(...)` with
//     `triggerSource: 'comment_fallback'` + `sourceCommentEventId`.
//   • case 3 CoS fallback — no eligible driver. Dispatch to the workspace
//     Chief of Staff (spec-fixed actor id) with a wrapped routing prompt
//     (object title + id — not the raw comment) so CoS routes rather than
//     answers. Suppressed when CoS authored the comment or its parent
//     (`noop_self_authored`). Two shapes reach it once case 0 and case 2 have
//     claimed theirs: a genuinely driver-less object, and one whose driver
//     authored the parent comment (loop-safety option (a) below). The routing
//     prompt opens differently for those two, so it never claims "no driver"
//     for an object that has one.
//
// Structured as a class in the same shape as `OrphanThreadDetector` in
// `orphan-thread-detector.ts` — one entry method (`handleEvent`) with focused
// helpers, and its own PgNotifyBridge listener registered on `start()`.
// Wired in `index.ts` alongside `TriggerRunner` / `OrphanThreadDetector`.
//
// Every handled event fires a `comment_responder_resolved` PostHog event
// alongside the structured log line — so Product Validator can attribute the
// drop in `orphan_thread_detected` to specific resolver cases in aggregate.

/** Case tag emitted in the structured per-event log line + PostHog event. */
export type CommentDispatchCase = CommentResponderCase

interface CommentEventData {
	content?: unknown
	mentions?: unknown
	parentEventId?: unknown
	/** Session the author was running, from X-Maskin-Session-Id (lib/comments.ts). A claim only. */
	authorSessionId?: unknown
	metadata?: {
		suppress_auto_dispatch?: unknown
		suppress_dispatch_actor_ids?: unknown
		/** Set on the comment a finished helper posts back to its sender (services/helper-return.ts). */
		helper_return?: unknown
	} | null
}

/**
 * The single source of truth for "case 2 will dispatch the object's driver for
 * this comment". Both the ladder below and the thread-reply spawn in
 * `routes/events.ts` consult it, so the two can't drift into disagreeing about
 * whether a given comment has already been handled — a disagreement there is
 * exactly what queues two sessions for one comment.
 *
 * `mentionCount` is a parameter rather than an assumption because the two
 * callers sit on opposite sides of the mention early-return: the ladder only
 * ever reaches `handleFallback` for a mention-free comment (so it passes 0),
 * while the route has to answer the question before that branch is taken.
 */
export function isCommentFallbackDriverEligible(ctx: {
	driverId: string | null
	commenterId: string
	parentAuthorId: string | null
	mentionCount: number
}): boolean {
	if (ctx.mentionCount > 0) return false
	if (!ctx.driverId) return false
	if (ctx.driverId === ctx.commenterId) return false
	if (ctx.driverId === ctx.parentAuthorId) return false
	return true
}

/**
 * The single source of truth for "an agent's mention-free comment dispatches
 * nobody". The ladder's case 2 / case 3 wake and the thread-reply auto-spawn in
 * `routes/events.ts` both consult it, so the rule lives in one spot and the two
 * paths can't drift apart. Pure on purpose: the callers learn the actor type
 * differently (the subscriber reads it off the event, the POST handler already
 * has it in context), so only the predicate is shared, not a lookup.
 */
export function isAgentMentionFreeComment(ctx: {
	actorType: string | null | undefined
	mentionCount: number
}): boolean {
	return ctx.actorType === 'agent' && ctx.mentionCount === 0
}

export class CommentDispatcher {
	private handler: ((event: PgEvent) => void) | null = null

	private readonly startSession: typeof startSession

	/** deps.startSession: see TriggerRunner. Production passes nothing. */
	constructor(
		private db: Database,
		private bridge: PgNotifyBridge,
		_sessionManager: SessionManager,
		deps: { startSession?: typeof startSession } = {},
	) {
		this.startSession = deps.startSession ?? startSession
	}

	start(): void {
		if (this.handler) return
		this.handler = (event: PgEvent) => {
			if (!this.matches(event)) return
			track(this.handleEvent(event)).catch((err) =>
				logger.error('Comment dispatch failed', {
					eventId: event.event_id,
					error: err instanceof Error ? err.message : String(err),
				}),
			)
		}
		this.bridge.on('event', this.handler)
		logger.info('Comment dispatcher started')
	}

	stop(): void {
		if (this.handler) {
			this.bridge.off('event', this.handler)
			this.handler = null
		}
	}

	private matches(event: PgEvent): boolean {
		return event.entity_type === 'object' && event.action === 'commented'
	}

	async handleEvent(event: PgEvent): Promise<void> {
		const eventIdNum = Number(event.event_id)
		if (!Number.isFinite(eventIdNum)) return

		const [row] = await this.db
			.select({ actorId: events.actorId, data: events.data, actorType: actors.type })
			.from(events)
			.leftJoin(actors, eq(actors.id, events.actorId))
			.where(eq(events.id, eventIdNum))
			.limit(1)
		if (!row) return

		const data = (row.data ?? {}) as CommentEventData
		const commenterId = row.actorId

		// Bespoke-dispatch escape hatch. A caller that spawns its own session
		// for a comment (e.g. a future signup flow that threads a specific
		// prompt through session-manager directly) can stamp
		// `data.metadata.suppress_auto_dispatch = true` on the comment to
		// prevent the resolver from double-dispatching a generic case-2/case-3
		// session on top. Short-circuits BEFORE the mention / case-2 / case-3
		// branches so nothing downstream can dispatch on a suppressed comment.
		if (
			data.metadata &&
			(data.metadata as { suppress_auto_dispatch?: unknown }).suppress_auto_dispatch === true
		) {
			await this.emitResolved(event, eventIdNum, commenterId, 'noop_suppressed', null)
			return
		}

		const mentions = normalizeMentionsList(data.mentions)
		const parentEventId = normalizeParentEventId(data.parentEventId)
		const parentAuthorId = parentEventId ? await this.parentAuthorId(parentEventId) : null
		// Per-actor form of the escape hatch above. A caller that has already
		// wired a bespoke notification + session for ONE mentioned actor names
		// it here, so that actor keeps every other consequence of being a real
		// mention — auto-subscribe (`lib/comments.ts`) and thread participation
		// (`routes/events.ts`) — while only the generic dispatch is skipped.
		// `lib/onboarding/signup-welcome.ts` is the caller this exists for.
		const suppressedActorIds = new Set(
			normalizeMentionsList(data.metadata?.suppress_dispatch_actor_ids),
		)

		if (mentions.length > 0) {
			await this.handleMentions({
				event,
				eventIdNum,
				workspaceId: event.workspace_id,
				commenterId,
				objectId: event.entity_id,
				mentions,
				parentAuthorId,
				parentEventId,
				suppressedActorIds,
				content: typeof data.content === 'string' ? data.content : '',
				helperReturnSessionId:
					typeof data.metadata?.helper_return === 'string' ? data.metadata.helper_return : null,
				authorSessionId: typeof data.authorSessionId === 'string' ? data.authorSessionId : null,
			})
			return
		}

		// An agent's mention-free comment is low-attention: it dispatches nobody,
		// neither the driver (case 2) nor the Chief of Staff (case 3). Agents
		// @mention whoever they need. Human comments fall through unchanged.
		if (isAgentMentionFreeComment({ actorType: row.actorType, mentionCount: mentions.length })) {
			await this.emitResolved(event, eventIdNum, commenterId, 'noop_suppressed', null)
			return
		}

		// No mention → run the case-2 / case-3 fallback ladder. Non-UUID entity
		// ids (slack channel keys, etc.) never resolve to an object row, so
		// skip the join and the whole ladder — nothing here applies to
		// non-object comments (the `matches()` gate already narrows most of
		// them; this covers stray callers that push non-uuid entity ids).
		if (!UUID_RE.test(event.entity_id)) return

		await this.handleFallback({
			event,
			eventIdNum,
			workspaceId: event.workspace_id,
			commenterId,
			entityId: event.entity_id,
			content: typeof data.content === 'string' ? data.content : '',
			parentAuthorId,
			parentEventId,
		})
	}

	private async handleMentions(ctx: {
		event: PgEvent
		eventIdNum: number
		workspaceId: string
		commenterId: string
		objectId: string
		mentions: string[]
		parentAuthorId: string | null
		parentEventId: number | null
		suppressedActorIds: Set<string>
		content: string
		helperReturnSessionId: string | null
		authorSessionId: string | null
	}): Promise<void> {
		// The commenter rides along in the same lookup so the loop guards can tell
		// an agent-authored mention from a human one without an extra query. The
		// join marks which rows are members of this workspace: a mention of an
		// actor from another workspace is dropped below, so it gets no
		// notification and no session. The commenter is read whether or not it is
		// a member, so the loop guards never lose track of an agent author.
		const lookedUp = await this.db
			.select({ id: actors.id, type: actors.type, memberWorkspaceId: workspaceMembers.workspaceId })
			.from(actors)
			.leftJoin(
				workspaceMembers,
				and(
					eq(workspaceMembers.actorId, actors.id),
					eq(workspaceMembers.workspaceId, ctx.workspaceId),
				),
			)
			.where(inArray(actors.id, [...ctx.mentions, ctx.commenterId]))
		const commenterIsAgent = lookedUp.some((a) => a.id === ctx.commenterId && a.type === 'agent')
		const mentionedActors = lookedUp
			.filter((a) => a.memberWorkspaceId !== null)
			.map((a) => ({ id: a.id, type: a.type }))

		// Preserve caller ordering (mentions may contain duplicates or ids that
		// don't resolve to a member of this workspace; both cases quietly drop out
		// here).
		const actorById = new Map(mentionedActors.map((a) => [a.id, a]))
		const seen = new Set<string>()
		let anyDispatched = false
		let anyLostClaim = false
		let anyNoopSelfAuthored = false
		let anySuppressed = false

		for (const mentionId of ctx.mentions) {
			if (seen.has(mentionId)) continue
			seen.add(mentionId)
			const actor = actorById.get(mentionId)
			if (!actor) continue

			// Bespoke dispatch already wired by the caller — skip the generic
			// one, but leave the mention itself intact.
			if (ctx.suppressedActorIds.has(actor.id)) {
				this.log(ctx.event, 'noop_suppressed', actor.id)
				anySuppressed = true
				continue
			}

			if (ctx.parentAuthorId && actor.id === ctx.parentAuthorId) {
				this.log(ctx.event, 'noop_self_authored', actor.id)
				anyNoopSelfAuthored = true
				continue
			}

			const result = await this.dispatchMention({
				event: ctx.event,
				eventId: ctx.eventIdNum,
				workspaceId: ctx.workspaceId,
				commenterId: ctx.commenterId,
				objectId: ctx.objectId,
				actor,
				content: ctx.content,
				parentEventId: ctx.parentEventId,
				commenterIsAgent,
				helperReturnSessionId: ctx.helperReturnSessionId,
				authorSessionId: ctx.authorSessionId,
			})
			if (result === 'lost_claim') anyLostClaim = true
			else anyDispatched = true
		}

		// Another copy of the app holds every mention in this comment (a rolling deploy runs two).
		// It emits the resolved event; saying nothing here keeps the count to one per comment.
		if (anyLostClaim && !anyDispatched) {
			logger.info('Comment dispatch lost claim', {
				event_id: ctx.event.event_id,
				kind: 'mention',
				dedupe_hit: true,
				workspace_id: ctx.workspaceId,
			})
			return
		}

		// Emit a single `comment_responder_resolved` per handled event. If ALL
		// resolved mentions were suppressed by the loop-safety guard (parent-
		// author == mentioned actor), tag it `noop_self_authored`. Otherwise
		// tag it `case_1_mention` — a mention that couldn't resolve to an
		// actor row still captures resolver intent, not dispatch success.
		let finalCase: CommentDispatchCase = 'case_1_mention'
		if (!anyDispatched && anyNoopSelfAuthored) finalCase = 'noop_self_authored'
		else if (!anyDispatched && anySuppressed) finalCase = 'noop_suppressed'
		await this.emitResolved(ctx.event, ctx.eventIdNum, ctx.commenterId, finalCase, null)
	}

	private async handleFallback(ctx: {
		event: PgEvent
		eventIdNum: number
		workspaceId: string
		commenterId: string
		entityId: string
		content: string
		parentAuthorId: string | null
		parentEventId: number | null
	}): Promise<void> {
		const [obj] = await this.db
			.select({ driver: objects.driver })
			.from(objects)
			.where(eq(objects.id, ctx.entityId))
			.limit(1)
		const driverId = obj?.driver ?? null

		// A person's answer to a decision card starts only the agent that asked it, and the
		// thread-reply spawn in routes/events.ts does that. The driver and the Chief of Staff
		// stand down, so one tap does not wake two agents (the "Clark Knøsen" double reply).
		if (ctx.parentEventId !== null) {
			const askerId = await findDecisionCardAsker(this.db, {
				workspaceId: ctx.workspaceId,
				objectId: ctx.entityId,
				threadRootEventId: ctx.parentEventId,
			})
			if (askerId) {
				await this.emitResolved(
					ctx.event,
					ctx.eventIdNum,
					ctx.commenterId,
					'noop_suppressed',
					askerId,
				)
				return
			}
		}

		// Case 0 — the driver authored the comment itself. Guard-first: resolved
		// BEFORE case 2 and case 3 so nothing downstream can claim a comment the
		// object's own driver already wrote. Case 2 would decline this shape
		// anyway (`isCommentFallbackDriverEligible` excludes driver === commenter)
		// and case 3 only checks the CoS for self-authorship, so without this the
		// ladder would dispatch a CoS session for a self-authored comment on a
		// driven object. `noop_self_authored` is exactly the tag that intended.
		if (driverId && driverId === ctx.commenterId) {
			await this.emitResolved(
				ctx.event,
				ctx.eventIdNum,
				ctx.commenterId,
				'noop_self_authored',
				null,
			)
			return
		}

		// Case 2 — driver fallback. Loop-safety option (a): also blocked when
		// the driver authored the PARENT comment we're replying to — otherwise
		// an agent that drives its own bet would ping itself on every reply.
		if (
			driverId &&
			isCommentFallbackDriverEligible({
				driverId,
				commenterId: ctx.commenterId,
				parentAuthorId: ctx.parentAuthorId,
				// `handleEvent` returns to the mention branch for any comment that
				// carries mentions, so the ladder is only ever reached mention-free.
				mentionCount: 0,
			})
		) {
			const dispatched = await this.dispatchCommentFallback({
				workspaceId: ctx.workspaceId,
				actorId: driverId,
				sourceCommentEventId: ctx.eventIdNum,
				entityId: ctx.entityId,
				actionPrompt: buildCommentFallbackPrompt({
					entityId: ctx.entityId,
					commenterActorId: ctx.commenterId,
					content: ctx.content,
					parentEventId: ctx.parentEventId,
				}),
			})
			// Another copy of the app holds the claim and reports this comment: stay quiet, so a
			// rolling deploy does not count it twice.
			if (dispatched === 'lost_claim') return
			// Only claim the case when a session actually exists — otherwise the
			// metric reads as "driver was dispatched" for a comment nobody
			// answered, which is precisely the failure the bet is measuring.
			await this.emitResolved(
				ctx.event,
				ctx.eventIdNum,
				ctx.commenterId,
				dispatched === 'dispatched' ? 'case_2_driver_fallback' : 'noop_no_responder',
				dispatched === 'dispatched' ? driverId : null,
			)
			return
		}

		// Case 3 — Chief of Staff fallback. The wrapped routing prompt is what
		// stops CoS from silently answering questions the actual owner should
		// route (spec §Product decisions the human owns).
		const cosActorId = await this.chiefOfStaffId(ctx.workspaceId)

		// No Chief of Staff seeded in this workspace — there is no responder of
		// last resort, so report the gap honestly rather than tagging a
		// case_3_cos_fallback that never dispatched. A workspace in this state
		// is the only remaining shape where a comment goes unanswered, so it is
		// exactly what the bet's watch window needs to see.
		if (!cosActorId) {
			logger.warn('No Chief of Staff in workspace — comment has no responder', {
				workspace_id: ctx.workspaceId,
				object_id: ctx.entityId,
				source_comment_event_id: ctx.eventIdNum,
			})
			await this.emitResolved(ctx.event, ctx.eventIdNum, ctx.commenterId, 'noop_no_responder', null)
			return
		}

		if (cosActorId === ctx.commenterId || cosActorId === ctx.parentAuthorId) {
			await this.emitResolved(
				ctx.event,
				ctx.eventIdNum,
				ctx.commenterId,
				'noop_self_authored',
				null,
			)
			return
		}

		const dispatched = await this.dispatchCommentFallback({
			workspaceId: ctx.workspaceId,
			actorId: cosActorId,
			sourceCommentEventId: ctx.eventIdNum,
			entityId: ctx.entityId,
			actionPrompt: await this.buildChiefOfStaffRoutingPrompt({
				entityId: ctx.entityId,
				commenterActorId: ctx.commenterId,
				content: ctx.content,
				driverId,
				parentEventId: ctx.parentEventId,
			}),
		})
		if (dispatched === 'lost_claim') return
		await this.emitResolved(
			ctx.event,
			ctx.eventIdNum,
			ctx.commenterId,
			dispatched === 'dispatched' ? 'case_3_cos_fallback' : 'noop_no_responder',
			dispatched === 'dispatched' ? cosActorId : null,
		)
	}

	private chiefOfStaffId(workspaceId: string): Promise<string | null> {
		return findChiefOfStaffId(this.db, workspaceId)
	}

	private async dispatchCommentFallback(ctx: {
		workspaceId: string
		actorId: string
		sourceCommentEventId: number
		entityId: string
		actionPrompt: string
	}): Promise<'dispatched' | 'lost_claim' | 'not_dispatched'> {
		// A person's Pause holds against the fallback too, for the driver and the Chief of Staff.
		if (await isActorHumanPaused(this.db, ctx.actorId)) {
			logger.info('Comment fallback held: agent is paused by a person', {
				workspace_id: ctx.workspaceId,
				actor_id: ctx.actorId,
				object_id: ctx.entityId,
				source_comment_event_id: ctx.sourceCommentEventId,
			})
			return 'not_dispatched'
		}
		// The fallback is the responder of last resort: it stands down when the thread-reply
		// auto-spawn (routes/events.ts) has claimed, or is claiming, this actor for this comment.
		// The claim is a primary-key INSERT, so it holds even when the two run ~50ms apart.
		const claimed = await claimCommentResponder(this.db, {
			sourceCommentEventId: ctx.sourceCommentEventId,
			actorId: ctx.actorId,
			claimedBy: 'comment_fallback',
		})
		if (!claimed) {
			logger.info('Comment fallback stood down: another responder session holds the claim', {
				workspace_id: ctx.workspaceId,
				actor_id: ctx.actorId,
				object_id: ctx.entityId,
				source_comment_event_id: ctx.sourceCommentEventId,
			})
			// A responder exists for this comment, so it is not an unanswered one. If the claim is
			// held by another copy of this dispatcher, that copy reports the comment as resolved, so
			// this one must not. If the thread-reply spawn holds it, nobody else reports, so this
			// copy does, as before.
			const holder = await getCommentResponderClaimHolder(this.db, {
				sourceCommentEventId: ctx.sourceCommentEventId,
				actorId: ctx.actorId,
			})
			return holder === 'comment_fallback' ? 'lost_claim' : 'dispatched'
		}
		try {
			const initiatedFrom = await loadInitiatedFromObject(this.db, ctx.entityId)
			await this.startSession({
				workspaceId: ctx.workspaceId,
				actorId: ctx.actorId,
				callerKind: 'trigger',
				actionPrompt: ctx.actionPrompt,
				createdBy: ctx.actorId,
				triggerSource: 'comment_fallback',
				sourceCommentEventId: ctx.sourceCommentEventId,
				config: {
					comment_fallback: {
						object_id: ctx.entityId,
						source_comment_event_id: ctx.sourceCommentEventId,
					},
				},
				...initiatedFrom,
				await: 'none',
			})
			return 'dispatched'
		} catch (err) {
			logger.error('Failed to create comment-fallback session', {
				workspaceId: ctx.workspaceId,
				actorId: ctx.actorId,
				sourceCommentEventId: ctx.sourceCommentEventId,
				error: err instanceof Error ? err.message : String(err),
			})
			await releaseCommentResponderClaim(this.db, {
				sourceCommentEventId: ctx.sourceCommentEventId,
				actorId: ctx.actorId,
			})
			return 'not_dispatched'
		}
	}

	private async buildChiefOfStaffRoutingPrompt(ctx: {
		entityId: string
		commenterActorId: string
		content: string
		driverId: string | null
		parentEventId: number | null
	}): Promise<string> {
		const [row] = await this.db
			.select({ title: objects.title })
			.from(objects)
			.where(eq(objects.id, ctx.entityId))
			.limit(1)
		const title = row?.title ?? '(untitled object)'
		// Two shapes reach case 3 once case 0 and case 2 have claimed theirs, and
		// the opening line is branched so neither is told a falsehood: a genuinely
		// driver-less object, and one whose driver authored the parent comment
		// (loop-safety option (a) — case 2 declines it by design). Only the first
		// gets the "no driver" line; claiming it for an object that has a driver
		// would send CoS hunting for an owner to assign when one already exists.
		const opening = ctx.driverId
			? 'A comment was posted on an object whose driver wrote the comment it replies to — you are being pinged as the responder of last resort. Decide: forward to a specialist, or answer directly.'
			: 'A comment was posted on an object that has no driver — you are being pinged as the responder of last resort. Decide: assign a driver, forward to a specialist, or answer directly.'
		// Every id is on its own labelled line rather than inlined in prose —
		// a bare uuid inside a sentence reads ambiguously (object? comment?
		// actor?), so the agent has to guess what to pass to get_objects. Same
		// labelled shape as `buildCommentFallbackPrompt` for the driver case.
		return [
			opening,
			'',
			`Object ID: ${ctx.entityId}`,
			`Object title: ${title}`,
			`Commenter actor ID: ${ctx.commenterActorId}`,
			'Comment content:',
			'"""',
			ctx.content,
			'"""',
			...threadReplyLines(ctx.parentEventId),
		].join('\n')
	}

	private async emitResolved(
		event: PgEvent,
		eventIdNum: number,
		commentAuthorId: string,
		kind: CommentDispatchCase,
		resolvedActorId: string | null,
	): Promise<void> {
		// Structured log line — always fires, so the resolver's decisions are
		// traceable in prod logs even if PostHog is unavailable. The `dedupe_hit`
		// field is a v1 placeholder (frozen at false, spec §Idempotency) — kept
		// in the log shape so a future dedupe layer can flip it without
		// changing the format.
		logger.info('Comment responder resolved', {
			event_id: event.event_id,
			case: kind,
			resolved_actor_id: resolvedActorId,
			workspace_id: event.workspace_id,
			object_id: event.entity_id,
			dedupe_hit: false,
		})
		await trackCommentResponderResolved({
			workspaceId: event.workspace_id,
			sourceCommentEventId: eventIdNum,
			commentAuthorId,
			case: kind,
			resolvedActorId,
		})
	}

	private async parentAuthorId(parentEventId: number): Promise<string | null> {
		const [row] = await this.db
			.select({ actorId: events.actorId })
			.from(events)
			.where(eq(events.id, parentEventId))
			.limit(1)
		return row?.actorId ?? null
	}

	private async dispatchMention(ctx: {
		event: PgEvent
		eventId: number
		workspaceId: string
		commenterId: string
		objectId: string
		actor: { id: string; type: string }
		content: string
		parentEventId: number | null
		commenterIsAgent: boolean
		helperReturnSessionId: string | null
		authorSessionId: string | null
	}): Promise<'dispatched' | 'lost_claim'> {
		// One comment event wakes one mentioned actor once. During a rolling deploy
		// the old and new instance both run this dispatcher on the same NOTIFY, so
		// the notification row is the claim: the first transaction writes it, the
		// second waits on the lock, finds it and stops. Without this the second
		// instance writes a second notification and starts a second session.
		const notification = await this.db.transaction(async (tx) => {
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtextextended(${`mention:${ctx.eventId}:${ctx.actor.id}`}, 0))`,
			)
			const [existing] = await tx
				.select({ id: notifications.id })
				.from(notifications)
				.where(
					and(
						eq(notifications.targetActorId, ctx.actor.id),
						eq(notifications.objectId, ctx.objectId),
						sql`${notifications.metadata}->>'comment_event_id' = ${String(ctx.eventId)}`,
					),
				)
				.limit(1)
			if (existing) {
				logger.info('Comment mention already dispatched by another process', {
					eventId: ctx.eventId,
					actorId: ctx.actor.id,
				})
				return null
			}
			const [created] = await insertNotificationsWithEvents(tx, {
				workspaceId: ctx.workspaceId,
				actorId: ctx.commenterId,
				rows: [
					{
						workspaceId: ctx.workspaceId,
						type: 'needs_input' as const,
						title: '@mentioned by comment',
						content: ctx.content,
						// Lets the push policy tell an agent's plain mention from a card that needs a decision.
						metadata: {
							comment_event_id: ctx.eventId,
							source: 'comment_mention',
							from_agent: ctx.commenterIsAgent,
						},
						sourceActorId: ctx.commenterId,
						targetActorId: ctx.actor.id,
						objectId: ctx.objectId,
						status: 'pending' as const,
					},
				],
			})
			return created
		})

		// null: another process already dispatched this mention, nothing left to do.
		if (notification === null) return 'lost_claim'

		if (!notification) {
			logger.warn('Comment mention notification not created', {
				eventId: ctx.eventId,
				actorId: ctx.actor.id,
			})
			return 'dispatched'
		}

		this.log(ctx.event, 'case_1_mention', ctx.actor.id)

		if (ctx.actor.type !== 'agent') return 'dispatched'

		// A person's Pause holds against a mention too. Like a blocked loop guard, the
		// notification above stays, so the mention is waiting when the agent resumes.
		const [mentionedAgent] = await this.db
			.select({ agentState: actors.agentState, metadata: actors.metadata, name: actors.name })
			.from(actors)
			.where(eq(actors.id, ctx.actor.id))
			.limit(1)
		if (mentionedAgent && isHumanPaused(mentionedAgent)) {
			logger.info('Mention held: agent is paused by a person', {
				event_id: ctx.event.event_id,
				resolved_actor_id: ctx.actor.id,
				object_id: ctx.objectId,
			})
			return 'dispatched'
		}

		// Loop guards. Only agent-authored mentions are limited: a human can always
		// wake an agent. A blocked mention keeps its notification (written above),
		// it just does not start a session.
		let isHelperReturn = false
		// Depth the woken session carries in config.hop_depth. A session woken by a
		// return inherits the depth of the helper that returned, so a sender that
		// keeps re-delegating cannot reset the chain.
		let hopDepth: number | undefined
		if (ctx.commenterIsAgent) {
			// The helper_return marker is plain comment metadata, so it is only
			// believed when the named session is this author's, has taken its return
			// claim, and this comment is that session's return: to its sender, on the
			// return object, not used before. Anything else is an ordinary mention.
			const verifiedReturn =
				ctx.helperReturnSessionId !== null
					? await verifyHelperReturn(this.db, {
							sessionId: ctx.helperReturnSessionId,
							commenterId: ctx.commenterId,
							mentionedActorId: ctx.actor.id,
							objectId: ctx.objectId,
							commentEventId: ctx.eventId,
						})
					: null
			isHelperReturn = verifiedReturn !== null
			if (verifiedReturn) hopDepth = verifiedReturn.hopDepth
			const decision = await evaluateAgentMentionGuards(this.db, {
				workspaceId: ctx.workspaceId,
				commentEventId: ctx.eventId,
				commenterId: ctx.commenterId,
				mentionedActorId: ctx.actor.id,
				objectId: ctx.objectId,
				content: ctx.content,
				isHelperReturn,
			})
			if (!decision.allowed) {
				logger.info('Mention blocked by loop guard', {
					event_id: ctx.event.event_id,
					reason: decision.reason,
					resolved_actor_id: ctx.actor.id,
					object_id: ctx.objectId,
				})
				return 'dispatched'
			}
		}

		// A flow can opt in to "a handover is a task, a mention starts nothing". The notification
		// above stays; the agent that needs the work creates a task, which starts its owner.
		if (
			ctx.commenterIsAgent &&
			!isHelperReturn &&
			(await mentionStartsNoRun(this.db, {
				workspaceId: ctx.workspaceId,
				objectId: ctx.objectId,
				mentionedAgentName: mentionedAgent?.name ?? null,
			}))
		) {
			logger.info('Mention starts no run: the flow hands over by task', {
				event_id: ctx.event.event_id,
				resolved_actor_id: ctx.actor.id,
				object_id: ctx.objectId,
			})
			return 'dispatched'
		}

		// Link the mentioned agent's session to the session the author was running,
		// so its outcome can be sent back. A return never links: the session it wakes
		// must have no link of its own, or returns could chain.
		let spawnedBySessionId: string | undefined
		let originConversationId: string | null = null
		let notifyOnComplete = false
		if (!isHelperReturn) {
			const link = await resolveSpawnLink(this.db, {
				claimedSessionId: ctx.authorSessionId,
				authenticatedActorId: ctx.commenterId,
				workspaceId: ctx.workspaceId,
				objectId: ctx.objectId,
			})
			if (link.linked) {
				spawnedBySessionId = link.spawnedBySessionId
				hopDepth = link.hopDepth
				originConversationId = link.originConversationId
				// Handed off from a 1-1 chat: the person is waiting in that chat, so the
				// outcome goes back there, not only into the object thread.
				notifyOnComplete = await returnsToChatByDefault(this.db, {
					senderSessionId: link.spawnedBySessionId,
					senderConversationId: link.senderConversationId,
					creatorId: ctx.commenterId,
					workspaceId: ctx.workspaceId,
				})
			}
		}

		const initiatedFrom = await loadInitiatedFromObject(this.db, ctx.objectId)
		// A mention on a bet that links the agent's own task is that task's work: say so, so a wake
		// that starts from the task (created at todo) does not start a second session.
		const coveredTaskIds = await loadTasksNamedInComment(this.db, {
			workspaceId: ctx.workspaceId,
			agentId: ctx.actor.id,
			commentObjectId: ctx.objectId,
			content: ctx.content,
		}).catch((err) => {
			logger.warn('Could not read the tasks a mention names', {
				objectId: ctx.objectId,
				error: String(err),
			})
			return [] as string[]
		})
		const started = this.startSession({
			workspaceId: ctx.workspaceId,
			actorId: ctx.actor.id,
			callerKind: 'trigger',
			actionPrompt: buildMentionPrompt({
				objectId: ctx.objectId,
				commenterActorId: ctx.commenterId,
				content: ctx.content,
				notificationId: notification.id,
				parentEventId: ctx.parentEventId,
			}),
			config: {
				// Who asked: launch puts the sender line above the prompt, so the stored
				// prompt (and the session's title) starts with what the work is.
				sent_by_actor_id: ctx.commenterId,
				mention: {
					object_id: ctx.objectId,
					commenter_actor_id: ctx.commenterId,
					notification_id: notification.id,
					comment_event_id: ctx.eventId,
					...(isHelperReturn ? { helper_return: true } : {}),
				},
				...(hopDepth ? { hop_depth: hopDepth } : {}),
				...(originConversationId ? { origin_conversation_id: originConversationId } : {}),
				...(notifyOnComplete ? { notify_on_complete: true } : {}),
				...(coveredTaskIds.length > 0 ? { covers_object_ids: coveredTaskIds } : {}),
			},
			spawnedBySessionId,
			triggerSource: 'comment_fallback',
			sourceCommentEventId: ctx.eventId,
			createdBy: ctx.commenterId,
			...initiatedFrom,
			await: 'none',
		}).catch((err) => {
			const fields = {
				agentId: ctx.actor.id,
				objectId: ctx.objectId,
				notificationId: notification.id,
				error: String(err),
			}
			// A workspace over its plan cap is the cap working as designed, not a
			// fault, so keep it out of Sentry (same split as handleSessionCreateFailure).
			if (err instanceof PlanCapExceededError) {
				logger.warn('Mentioned agent session blocked by plan cap', fields)
				return
			}
			logger.error('Failed to create session for @mentioned agent', fields)
		})
		// Tracked so the drain waits for the session row of a mention it has already claimed.
		track(started)
		return 'dispatched'
	}

	private log(event: PgEvent, kind: CommentDispatchCase, resolvedActorId: string): void {
		logger.info('Comment dispatch', {
			event_id: event.event_id,
			case: kind,
			resolved_actor_id: resolvedActorId,
			workspace_id: event.workspace_id,
			object_id: event.entity_id,
		})
	}
}

/**
 * Standard @-mention prompt handed to an agent whose case-1 dispatch fires
 * from `CommentDispatcher`. Kept alongside the dispatcher so the prompt and
 * the notification-id it references are edited in one place.
 */
export function buildMentionPrompt(ctx: {
	senderLine?: string
	objectId: string
	commenterActorId: string
	content: string
	notificationId: string
	parentEventId: number | null
}): string {
	return [
		...(ctx.senderLine ? [ctx.senderLine, ''] : []),
		commentPromptHeadline('Mentioned in a comment', ctx.content),
		'',
		'You were @mentioned in a comment on an object. Read the comment and the object context, then decide what the right response is. The response can be any combination of:',
		'  - taking an action (updating the object, creating related work, running a tool, kicking off another session, etc.)',
		'  - posting a comment reply (to answer, discuss, acknowledge, or report what you did)',
		'  - doing nothing, if no response is warranted',
		'',
		"Let the context guide you — what is being asked explicitly, what's implied by the thread, and what would actually be useful. Action and comment aren't mutually exclusive: it's often right to do the work and post a short comment about it, or to comment first and then act, or just one or the other. Pick whatever genuinely fits.",
		'',
		`Object ID: ${ctx.objectId}`,
		`Commenter actor ID: ${ctx.commenterActorId}`,
		'Comment content:',
		'"""',
		ctx.content,
		'"""',
		'',
		`Once you have done whatever you decided to do (including if that's nothing), mark notification ${ctx.notificationId} as resolved.`,
		...threadReplyLines(ctx.parentEventId),
	].join('\n')
}

/** Coerce the `mentions` field off comment event data into a string[]. */
export function normalizeMentionsList(raw: unknown): string[] {
	if (!Array.isArray(raw)) return []
	return raw.filter((m): m is string => typeof m === 'string' && m.length > 0)
}

/**
 * Parse `data.parentEventId`. Accepts a number or a numeric string (Drizzle
 * JSONB round-trips bigints as strings in some paths); anything else —
 * including NaN/Infinity/0 — becomes null so the caller treats the comment as
 * thread root.
 */
export function normalizeParentEventId(raw: unknown): number | null {
	if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
	if (typeof raw === 'string' && raw.length > 0) {
		const n = Number(raw)
		if (Number.isFinite(n) && n > 0) return n
	}
	return null
}

/**
 * Prompt lines telling a dispatched agent that the comment it is answering
 * sits inside an existing thread, and how to reply into that thread instead of
 * starting a new top-level comment.
 *
 * Returns an empty array when the triggering comment was itself top-level —
 * there the new comment IS the thread, so there is nothing to say. The lines
 * begin with a blank separator so call sites can spread the result
 * unconditionally. The id is the thread root: the route collapses a reply to
 * its root before storing, so passing it back as `parent_event_id` is
 * idempotent and can never nest a thread deeper.
 */
export function threadReplyLines(parentEventId: number | null): string[] {
	if (parentEventId === null) return []
	return [
		'',
		`Thread parent event ID: ${parentEventId}`,
		`The comment you are responding to is a reply inside an existing thread. Reply in that thread — pass parent_event_id: ${parentEventId} to create_comment — instead of starting a new top-level comment.`,
	]
}

/**
 * Prompt handed to the driver on case-2 dispatch. Deliberately terse — the
 * driver knows their own object; the important part is the comment itself.
 */
export function buildCommentFallbackPrompt(ctx: {
	entityId: string
	commenterActorId: string
	content: string
	parentEventId: number | null
}): string {
	return [
		'A comment was posted on an object you drive that was NOT @mentioning anyone — you are being pinged as the driver of last resort. Read the comment and decide what the right response is: reply in the thread, take an action, or nothing (silence is a valid outcome).',
		'',
		`Object ID: ${ctx.entityId}`,
		`Commenter actor ID: ${ctx.commenterActorId}`,
		'Comment content:',
		'"""',
		ctx.content,
		'"""',
		...threadReplyLines(ctx.parentEventId),
	].join('\n')
}
