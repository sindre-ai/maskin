import { z } from 'zod'

/**
 * Why a session started. Recorded once per session in `sessions.config.start_reason` by
 * startSession(), the one entry point. A caller that knows better than the classifier (the sweep,
 * a wake on change, a sent-back turn) passes its own `config.start_reason`.
 *
 * `person`          a person asked: a chat turn, or a request/mention/reply written by a human
 * `agent_request`   another agent asked: an @mention, a thread reply, a spawn
 * `trigger_event`   an event trigger fired (a state change)
 * `trigger_cron`    a cron trigger fired
 * `self_wakeup`     a one-shot reminder the agent set for itself
 * `task_restart`    the platform restarted a session that ended with its task still in progress
 * `retry`           the retry scheduler re-ran a failed session
 * `sweep`           the sweep for overdue next steps
 * `driver_wake`     the driver was woken because something it drives changed
 * `sent_back`       the end-of-turn check sent the turn back
 * `continue`        the judge said an attempt should go on and the platform started the next one
 * `internal`        onboarding, bootstrap and other platform-made sessions
 */
export const SESSION_START_REASONS = [
	'person',
	'agent_request',
	'trigger_event',
	'trigger_cron',
	'self_wakeup',
	'task_restart',
	'retry',
	'sweep',
	'driver_wake',
	'sent_back',
	'continue',
	'internal',
] as const

export const sessionStartReasonSchema = z.enum(SESSION_START_REASONS)
export type SessionStartReason = z.infer<typeof sessionStartReasonSchema>

/** Reasons the daily budget and the quiet-run notice count: nobody asked for these runs in the moment. */
export const SELF_STARTED_REASONS: readonly SessionStartReason[] = [
	'agent_request',
	'trigger_event',
	'trigger_cron',
	'self_wakeup',
	'task_restart',
	'sweep',
	'driver_wake',
	'sent_back',
	'continue',
]

/**
 * How important a session is when the day's budget is used up. One scale, written once, so the
 * Admission bet can adopt it (daily token budget, task "Park work at the daily limit").
 *
 * `urgent`  a person started it or a person waits on it: never held, whatever the day has spent
 * `normal`  work for an open task, an answer, a restart or a retry
 * `low`     scheduled runs, self-set wake-ups and sweeps
 *
 * ASSUMED mapping (Strategist's first cut): `internal` (onboarding, bootstrap, platform-made
 * sessions) is urgent so the platform never holds its own setup, and `sent_back` and
 * `driver_wake` are normal because a task is open behind them.
 */
export const SESSION_IMPORTANCES = ['urgent', 'normal', 'low'] as const
export type SessionImportance = (typeof SESSION_IMPORTANCES)[number]

export const IMPORTANCE_BY_START_REASON: Record<SessionStartReason, SessionImportance> = {
	person: 'urgent',
	internal: 'urgent',
	agent_request: 'normal',
	trigger_event: 'normal',
	task_restart: 'normal',
	retry: 'normal',
	sent_back: 'normal',
	continue: 'normal',
	driver_wake: 'normal',
	trigger_cron: 'low',
	self_wakeup: 'low',
	sweep: 'low',
}

/** Lower runs first. */
export const IMPORTANCE_RANK: Record<SessionImportance, number> = { urgent: 0, normal: 1, low: 2 }

/** Human-facing work (a chat turn, anything that belongs to a conversation) is urgent whatever started it. */
export function sessionImportance(
	reason: SessionStartReason,
	humanFacing: boolean,
): SessionImportance {
	return humanFacing ? 'urgent' : IMPORTANCE_BY_START_REASON[reason]
}

/** Reasons that continue earlier work on an object and so carry a cap in a row. */
export const CONTINUATION_REASONS: readonly SessionStartReason[] = [
	'self_wakeup',
	'task_restart',
	'sweep',
	'driver_wake',
	'sent_back',
	'continue',
]

/** At most this many automatic continuations of one reason in a row on one object. */
export const MAX_AUTOMATIC_CONTINUATIONS = 2

/** `continue` runs are the platform's own next run on a task, so they get a longer line. */
export const MAX_CONTINUE_SESSIONS_IN_A_ROW = 5

/** The most automatic runs of this reason in a row on one object. */
export function maxContinuationsInARow(reason: SessionStartReason): number {
	return reason === 'continue' ? MAX_CONTINUE_SESSIONS_IN_A_ROW : MAX_AUTOMATIC_CONTINUATIONS
}

/**
 * The daily token budget per agent for self-started runs. Stored under
 * `settings.agent_daily_budget`; absent means no per-agent limit is enforced (the amount is set
 * by a person, not by the platform). `per_agent` wins over `default_tokens`. The day is the
 * workspace's budget day (`settings.daily_budget.timezone`, UTC when there is none).
 *
 * `warn_only_until` maps an agent id to a time. Until then that agent's runs are never refused at
 * the limit: the 80% warning and an over-the-limit warning still go out. From that time on the
 * stop applies by itself, with no change needed.
 */
export const agentDailyBudgetSchema = z.object({
	default_tokens: z.number().int().positive().max(1_000_000_000_000).optional(),
	per_agent: z
		.record(z.string().uuid(), z.number().int().positive().max(1_000_000_000_000))
		.optional(),
	warn_only_until: z.record(z.string().uuid(), z.string().datetime({ offset: true })).optional(),
})

export type AgentDailyBudget = z.infer<typeof agentDailyBudgetSchema>
