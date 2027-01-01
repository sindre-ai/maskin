import i18n from '@/lib/i18n'
import type { LoopTargetPeriodUnit } from '@maskin/shared'

const tp = (key: string, options: Record<string, unknown> = {}) =>
	i18n.t(`leftovers:mergechat.period.${key}`, options)

/**
 * The period a flow page shows its numbers for: Targets on the Overview and every custom view
 * that reads dates. One value per page, kept in the address (?period=last_week, or
 * ?period=custom&from=2026-11-16&to=2026-11-24) so a copied link opens the same window.
 *
 * Days are calendar days in the workspace time zone, weeks run Monday to Sunday, and a period
 * that ends today moves with the clock.
 */

/** The workspace time zone. The server counts calls in the same zone. */
export const FLOW_TIME_ZONE = 'Europe/Copenhagen'

export const PERIOD_IDS = [
	'today',
	'yesterday',
	'this_week',
	'last_week',
	'last_7_days',
	'this_month',
	'last_month',
	'last_30_days',
	'custom',
] as const
export type PeriodId = (typeof PERIOD_IDS)[number]

export const DEFAULT_PERIOD_ID: PeriodId = 'last_7_days'

/** Longest custom range, in days. */
export const MAX_CUSTOM_DAYS = 366

export const PERIOD_LABELS: Record<PeriodId, string> = {
	get today() {
		return tp('label.today')
	},
	get yesterday() {
		return tp('label.yesterday')
	},
	get this_week() {
		return tp('label.this_week')
	},
	get last_week() {
		return tp('label.last_week')
	},
	get last_7_days() {
		return tp('label.last_7_days')
	},
	get this_month() {
		return tp('label.this_month')
	},
	get last_month() {
		return tp('label.last_month')
	},
	get last_30_days() {
		return tp('label.last_30_days')
	},
	get custom() {
		return tp('label.custom')
	},
}

/** What a person has chosen. `from` and `to` (YYYY-MM-DD) only matter for a custom range. */
export type FlowPeriod = { id: PeriodId; from?: string; to?: string }

/** First and last calendar day (YYYY-MM-DD), both included. */
export type DayRange = { from: string; to: string }

export const DEFAULT_PERIOD: FlowPeriod = { id: DEFAULT_PERIOD_ID }

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const DAY_MS = 86_400_000

const toUtc = (day: string) => new Date(`${day}T00:00:00Z`)
const fromUtc = (date: Date) => date.toISOString().slice(0, 10)

export function isDay(value: unknown): value is string {
	return typeof value === 'string' && DAY_RE.test(value) && fromUtc(toUtc(value)) === value
}

export function addDays(day: string, days: number): string {
	return fromUtc(new Date(toUtc(day).getTime() + days * DAY_MS))
}

export function daysBetween(from: string, to: string): number {
	return Math.round((toUtc(to).getTime() - toUtc(from).getTime()) / DAY_MS) + 1
}

/** Today's calendar day in the workspace time zone. */
export function todayIn(now: Date = new Date(), timeZone: string = FLOW_TIME_ZONE): string {
	return new Intl.DateTimeFormat('en-CA', {
		timeZone,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
	}).format(now)
}

function monthStart(day: string): string {
	return `${day.slice(0, 7)}-01`
}

/** The first and last day of a period, for the moment `now`. Null for a custom range with no valid days. */
export function resolvePeriod(period: FlowPeriod, now: Date = new Date()): DayRange | null {
	const today = todayIn(now)
	const monday = addDays(today, -((toUtc(today).getUTCDay() + 6) % 7))
	switch (period.id) {
		case 'today':
			return { from: today, to: today }
		case 'yesterday':
			return { from: addDays(today, -1), to: addDays(today, -1) }
		case 'this_week':
			return { from: monday, to: today }
		case 'last_week':
			return { from: addDays(monday, -7), to: addDays(monday, -1) }
		case 'last_7_days':
			return { from: addDays(today, -6), to: today }
		case 'this_month':
			return { from: monthStart(today), to: today }
		case 'last_month': {
			const lastOfPrevious = addDays(monthStart(today), -1)
			return { from: monthStart(lastOfPrevious), to: lastOfPrevious }
		}
		case 'last_30_days':
			return { from: addDays(today, -29), to: today }
		case 'custom':
			return isCustomRangeValid(period.from, period.to, now)
				? { from: period.from as string, to: period.to as string }
				: null
	}
}

/** The reason a custom range is refused, or null when it can be applied. */
export function customRangeProblem(
	from: string,
	to: string,
	now: Date = new Date(),
): string | null {
	if (!isDay(from) || !isDay(to) || from > to) return tp('pickFirstLast')
	if (to > todayIn(now)) return tp('pickUpToToday')
	if (daysBetween(from, to) > MAX_CUSTOM_DAYS) return tp('pickFewer', { max: MAX_CUSTOM_DAYS })
	return null
}

function isCustomRangeValid(from: unknown, to: unknown, now: Date): boolean {
	return isDay(from) && isDay(to) && customRangeProblem(from, to, now) === null
}

/** The search part of the address. */
export type PeriodSearch = { period?: PeriodId; from?: string; to?: string }

/** Reads the address. Anything unknown or broken falls back to Last 7 days. */
export function periodFromSearch(
	search: Record<string, unknown>,
	now: Date = new Date(),
): FlowPeriod {
	const id = PERIOD_IDS.find((p) => p === search.period)
	if (!id) return DEFAULT_PERIOD
	if (id !== 'custom') return { id }
	const { from, to } = search
	return isCustomRangeValid(from, to, now)
		? { id, from: from as string, to: to as string }
		: DEFAULT_PERIOD
}

/** Cleans the search of a route: what is kept is what `periodFromSearch` accepts. */
export function validatePeriodSearch(search: Record<string, unknown>): PeriodSearch {
	const period = periodFromSearch(search)
	if (period.id === DEFAULT_PERIOD_ID && search.period !== DEFAULT_PERIOD_ID) return {}
	return period.id === 'custom'
		? { period: 'custom', from: period.from, to: period.to }
		: { period: period.id }
}

/** What goes in the address for a period. The default leaves the address clean. */
export function periodToSearch(period: FlowPeriod): PeriodSearch {
	if (period.id === DEFAULT_PERIOD_ID) return {}
	return period.id === 'custom'
		? { period: 'custom', from: period.from, to: period.to }
		: { period: period.id }
}

/** True when two choices are the same: same preset, or a custom range over the same days. */
export function samePeriod(a: FlowPeriod, b: FlowPeriod): boolean {
	return a.id === b.id && (a.id !== 'custom' || (a.from === b.from && a.to === b.to))
}

function part(day: string) {
	return {
		y: day.slice(0, 4),
		m: tp(`month.${Number(day.slice(5, 7))}`),
		d: Number(day.slice(8)),
	}
}

/** "4 to 10 Dec", "30 Nov to 6 Dec", and across years "28 Dec 2026 to 3 Jan 2027". One day: "10 Dec". */
export function formatRange({ from, to }: DayRange): string {
	const a = part(from)
	const b = part(to)
	const dm = (p: typeof a) => tp('dayMonth', { d: p.d, m: p.m })
	const dmy = (p: typeof a) => tp('dayMonthYear', { d: p.d, m: p.m, y: p.y })
	if (from === to) return dm(b)
	if (a.y !== b.y) return tp('rangeTo', { a: dmy(a), b: dmy(b) })
	if (a.m === b.m) return tp('rangeTo', { a: tp('dayOnly', { d: a.d }), b: dm(b) })
	return tp('rangeTo', { a: dm(a), b: dm(b) })
}

/** A target counted per day, week or month is on pace only when the period is that same span. */
const PERIODS_OF_UNIT: Record<LoopTargetPeriodUnit, readonly PeriodId[]> = {
	day: ['today', 'yesterday'],
	week: ['this_week', 'last_week'],
	month: ['this_month', 'last_month'],
}

export function periodMatchesUnit(period: PeriodId, unit: LoopTargetPeriodUnit): boolean {
	return PERIODS_OF_UNIT[unit].includes(period)
}

/** The instant a calendar day starts in `timeZone`, as an ISO string. */
export function dayStartIso(day: string, timeZone: string = FLOW_TIME_ZONE): string {
	const guess = toUtc(day).getTime()
	const offsetAt = (instant: number) => {
		const parts = new Intl.DateTimeFormat('en-US', {
			timeZone,
			hourCycle: 'h23',
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit',
		}).formatToParts(new Date(instant))
		const get = (type: string) => Number(parts.find((p) => p.type === type)?.value)
		const local = Date.UTC(
			get('year'),
			get('month') - 1,
			get('day'),
			get('hour'),
			get('minute'),
			get('second'),
		)
		return local - Math.floor(instant / 1000) * 1000
	}
	// Local midnight is `guess` minus the zone's offset; the offset can differ across a clock change, so look twice.
	const first = guess - offsetAt(guess)
	return new Date(guess - offsetAt(first)).toISOString()
}

/** The bounds a view's query gets: the start of the first day, and the start of the day after the last. */
export function periodBoundsIso(range: DayRange): { start: string; endExclusive: string } {
	return { start: dayStartIso(range.from), endExclusive: dayStartIso(addDays(range.to, 1)) }
}
