/**
 * The "Run timing" line for sessions started by a cron or reminder trigger.
 *
 * A late-start rule in a trigger prompt ("exit if you start more than 20 minutes after the top of
 * the hour") counts time spent waiting for a machine as lateness. The run was admitted on time and
 * the hour is still running, so the line tells the agent when it was admitted and how long it
 * waited, and says to judge the rule from the admitted time. It is added only when the wait is a
 * minute or more.
 *
 * A retry after a usage limit is a new session with its own, later createdAt, so it reads as late.
 * Guard text, queue priority and settings are not touched.
 */

/** sessions.config key the trigger runner sets to the tick (cron) or scheduled time (reminder), ISO UTC. */
export const SCHEDULED_FOR_CONFIG_KEY = 'scheduled_for'

const MINUTE_MS = 60_000

export interface RunTimingInput {
	scheduledFor: Date
	/** sessions.createdAt: when the session was admitted. */
	admittedAt: Date
	/** When the session actually began running. */
	startedAt: Date
}

/** Whole minutes between admission and start, never negative. */
export function queueWaitMinutes(admittedAt: Date, startedAt: Date): number {
	return Math.max(0, Math.floor((startedAt.getTime() - admittedAt.getTime()) / MINUTE_MS))
}

/** The line, or null when the wait is under a minute. */
export function buildRunTimingLine(input: RunTimingInput): string | null {
	const wait = queueWaitMinutes(input.admittedAt, input.startedAt)
	if (wait < 1) return null
	return `Run timing: scheduled ${input.scheduledFor.toISOString()}, admitted ${input.admittedAt.toISOString()}, started ${input.startedAt.toISOString()}, queue wait ${wait} min. Judge any late-start rule from the admitted time, not from the moment you started.`
}

function readScheduledFor(config: unknown): Date | null {
	if (!config || typeof config !== 'object') return null
	const raw = (config as Record<string, unknown>)[SCHEDULED_FOR_CONFIG_KEY]
	if (typeof raw !== 'string') return null
	const at = new Date(raw)
	return Number.isNaN(at.getTime()) ? null : at
}

/**
 * The prompt the agent sees: the stored action prompt, plus the Run timing line for a trigger run
 * that waited. The stored prompt is never changed. startedAt null means this is not a first start
 * (a resume), so the line is left off.
 */
export function withRunTiming(
	session: { actionPrompt: string; config: unknown; createdAt: Date | null },
	startedAt: Date | null,
): string {
	const scheduledFor = readScheduledFor(session.config)
	if (!scheduledFor || !session.createdAt || !startedAt) return session.actionPrompt
	const line = buildRunTimingLine({ scheduledFor, admittedAt: session.createdAt, startedAt })
	return line ? `${session.actionPrompt}\n\n${line}` : session.actionPrompt
}
