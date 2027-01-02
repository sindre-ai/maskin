import { localClock } from './local-time'

/**
 * Days on which no outbound phone call may be placed. Stored here, in the app, so the rule
 * does not depend on an agent reading a prompt. Dates are calendar days in Copenhagen, both
 * ends included.
 *
 * To add a day: add a row and ship it. Rows are never read from a prompt or from the caller.
 */
export interface NoCallDay {
	/** First day, `YYYY-MM-DD`. */
	from: string
	/** Last day, `YYYY-MM-DD`. Same as `from` for a single day. */
	to: string
	/** Shown to the caller when a call is refused. */
	reason: string
}

export const NO_CALL_TIMEZONE = 'Europe/Copenhagen'

export const NO_CALL_DAYS: readonly NoCallDay[] = [
	{ from: '2026-12-24', to: '2027-01-03', reason: 'Christmas and new year break' },
	{ from: '2027-03-25', to: '2027-03-25', reason: 'No-call day (Thursday 25 March 2027)' },
]

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** The no-call row that covers `date` (`YYYY-MM-DD`), or null. A malformed date matches nothing. */
export function findNoCallDay(
	date: string,
	days: readonly NoCallDay[] = NO_CALL_DAYS,
): NoCallDay | null {
	if (!DATE_RE.test(date)) return null
	return days.find((d) => date >= d.from && date <= d.to) ?? null
}

/** Today's calendar date in Copenhagen, or null when the clock is unreadable. */
export function copenhagenToday(now: Date): string | null {
	return localClock(now, NO_CALL_TIMEZONE)?.date ?? null
}

export type NoCallCheck = { ok: true } | { ok: false; date: string; day: NoCallDay }

/**
 * Checks every date that matters for one call: the day the call is planned for (when the task
 * names one) and today, because the dial itself happens today. Either one inside a no-call day
 * refuses the call. Fails closed: when today cannot be read the call is refused.
 */
export function checkNoCallDays(
	input: { scheduledFor?: string | null; now: Date },
	days: readonly NoCallDay[] = NO_CALL_DAYS,
): NoCallCheck {
	const today = copenhagenToday(input.now)
	if (!today) {
		return {
			ok: false,
			date: 'unknown',
			day: { from: '', to: '', reason: 'The date could not be read, so no call is placed' },
		}
	}
	for (const date of [input.scheduledFor, today]) {
		if (!date) continue
		const day = findNoCallDay(date, days)
		if (day) return { ok: false, date, day }
	}
	return { ok: true }
}
