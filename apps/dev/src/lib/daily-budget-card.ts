/**
 * daily-budget-card.ts — the text of the morning budget card (daily budget, slice 1a).
 *
 * Pure: facts in, words out, so the numbers on the card can be tested without a database. The
 * scheduler reads the facts (`services/daily-budget-card-scheduler.ts`); nothing here is stored.
 *
 * Every amount is a percent of the plan's monthly allowance: no tokens and no dollars reach the
 * card. The scheduler turns each session's cost into that percent before it gets here.
 *
 * Cost is "unknown", never zero: a session whose cost the platform did not record is counted
 * apart from the ones that have a number, and a trigger with no known cost reads "Estimate
 * unknown" instead of 0%.
 */

import { type UiLanguage, storedDailyBudgetSchema, toPercentBudget } from '@maskin/shared'
import { t } from './i18n/translate'

export interface BudgetTarget {
	/** Percent of the plan's monthly allowance, per day. */
	amount: number
}

/** What the sessions of one trigger did over a window. `null` triggerId = not started by one. */
export interface TriggerWindowStats {
	triggerId: string | null
	name: string
	runs: number
	/** Runs that carry a cost number. */
	knownRuns: number
	/** Sum of the cost of the known runs, in percent of the plan. */
	spent: number
}

export interface DayTotals {
	runs: number
	knownRuns: number
	spent: number
}

export interface TriggerProjection {
	name: string
	/** Projected spend for the month, or null when no run of this trigger has a known cost. */
	monthly: number | null
}

export interface MonthForecast {
	/** Sum of the triggers whose cost is known. */
	monthly: number
	monthTarget: number
	/** monthly / monthTarget */
	share: number
	/** At or over 80% of the month target. */
	warn: boolean
	/** Highest projected spend first, at most five, unknown-cost triggers last. */
	heaviest: TriggerProjection[]
	/** Triggers that fire but have no known cost, so the total leaves them out. */
	unknownTriggers: number
}

export const WARN_SHARE = 0.8
export const HEAVIEST_COUNT = 5

/**
 * Recent average cost per run, times how often the trigger fires, projected over the month.
 * `lookbackDays` is the length of the window `stats` covers; `daysInMonth` the month being
 * projected. A trigger with no known-cost run has no projection (null), not zero.
 */
export function projectMonth(
	stats: TriggerWindowStats[],
	target: BudgetTarget,
	lookbackDays: number,
	daysInMonth: number,
): MonthForecast {
	const projections: TriggerProjection[] = stats.map((s) => {
		if (s.knownRuns === 0) return { name: s.name, monthly: null }
		const avgPerRun = s.spent / s.knownRuns
		const runsPerDay = s.runs / lookbackDays
		return { name: s.name, monthly: avgPerRun * runsPerDay * daysInMonth }
	})
	const monthly = projections.reduce((sum, p) => sum + (p.monthly ?? 0), 0)
	const monthTarget = target.amount * daysInMonth
	const heaviest = [...projections]
		.sort((a, b) => (b.monthly ?? -1) - (a.monthly ?? -1) || a.name.localeCompare(b.name))
		.slice(0, HEAVIEST_COUNT)
	return {
		monthly,
		monthTarget,
		share: monthTarget > 0 ? monthly / monthTarget : 0,
		warn: monthTarget > 0 && monthly >= WARN_SHARE * monthTarget,
		heaviest,
		unknownTriggers: projections.filter((p) => p.monthly === null).length,
	}
}

/**
 * "3.3%", "12%", "<0.1%" for a small non-zero share so real use never reads as 0%. In Danish the
 * decimal is a comma and a space comes before the sign: "3,3 %", "12 %", "<0,1 %".
 */
export function formatPercent(value: number, language: UiLanguage = 'en'): string {
	const da = language === 'da'
	const sign = da ? ' %' : '%'
	if (!(value > 0)) return `0${sign}`
	if (value < 0.1) return da ? `<0,1${sign}` : `<0.1${sign}`
	const rounded = Number((Math.round(value * 10) / 10).toFixed(1))
	return `${da ? String(rounded).replace('.', ',') : rounded}${sign}`
}

/** Ten-cell bar; at least one cell shows once anything is spent, all ten stay full past 100%. */
export function bar(share: number): string {
	const cells = 10
	const filled = share <= 0 ? 0 : Math.min(cells, Math.max(1, Math.round(share * cells)))
	return '█'.repeat(filled) + '░'.repeat(cells - filled)
}

function runs(n: number, language: UiLanguage): string {
	return t(language, 'budget.run', { count: n })
}

export interface BudgetCardInput {
	target: BudgetTarget
	yesterday: DayTotals
	today: DayTotals
	forecast: MonthForecast
	/** True while per-trigger totals from "Show what a session cost" have not shipped. */
	approximate: boolean
	/** A line about an older target that could not be converted, when there is one. */
	note?: string
	/** What is held for later. Left out, the card has no day plan. */
	plan?: DayPlan
}

export interface BudgetCardText {
	headline: string
	rationale: string
}

/** Yesterday's line: what ran and how much of the plan it used, with unknown cost said out loud. */
export function yesterdayLine(day: DayTotals, language: UiLanguage = 'en'): string {
	if (day.runs === 0) return t(language, 'budget.yesterday.none')
	const ran = runs(day.runs, language)
	if (day.knownRuns === 0) return t(language, 'budget.yesterday.unknown', { ran })
	const cost = formatPercent(day.spent, language)
	const missing = day.runs - day.knownRuns
	return missing > 0
		? t(language, 'budget.yesterday.costMissing', { ran, cost, missing })
		: t(language, 'budget.yesterday.cost', { ran, cost })
}

export function todayLine(
	day: DayTotals,
	target: BudgetTarget,
	language: UiLanguage = 'en',
): string {
	return t(language, 'budget.today', {
		bar: bar(day.spent / target.amount),
		spent: formatPercent(day.spent, language),
		target: formatPercent(target.amount, language),
	})
}

export function forecastLines(
	f: MonthForecast,
	approximate: boolean,
	language: UiLanguage = 'en',
): string[] {
	const label = t(language, approximate ? 'budget.forecast.labelApprox' : 'budget.forecast.label')
	if (f.monthly === 0 && f.unknownTriggers > 0) {
		return [t(language, 'budget.forecast.noCost', { label })]
	}
	const lines = [
		t(language, 'budget.forecast.total', {
			label,
			monthly: formatPercent(f.monthly, language),
			target: formatPercent(f.monthTarget, language),
		}),
	]
	if (f.warn) {
		lines.push(t(language, f.share >= 1 ? 'budget.forecast.over' : 'budget.forecast.warn'))
	}
	const named = f.heaviest.map(
		(p) =>
			`- ${p.name}: ${p.monthly === null ? t(language, 'budget.estimateUnknown') : formatPercent(p.monthly, language)}`,
	)
	if (named.length > 0) {
		lines.push(`${t(language, 'budget.forecast.heaviest')}\n${named.join('\n')}`)
	}
	if (f.unknownTriggers > 0 && f.monthly > 0) {
		lines.push(t(language, 'budget.forecast.unknownTriggers', { count: f.unknownTriggers }))
	}
	return lines
}

/** One line of the day plan. `estimate` is a percent of the plan, or null for "Estimate unknown". */
export interface PlanItem {
	title: string
	estimate: number | null
}

/** What is waiting, as the card reads it. Held items are in the order they will start. */
export interface DayPlanInput {
	running: PlanItem[]
	held: PlanItem[]
	/** Percent of the plan spent so far today. */
	spentToday: number
	/** Percent of the plan a day may use before new work stops (target times the stop share). */
	stopAt: number
	/** True when yesterday used up its day, so what waits now waited for that. */
	stoppedYesterday: boolean
}

export interface DayPlan {
	running: PlanItem[]
	waiting: PlanItem[]
	wontFit: PlanItem[]
	/** Today's spend has already reached the stop point: no new work starts today. */
	stoppedToday: boolean
	stoppedYesterday: boolean
}

/**
 * Splits the held work into what fits in today's room and what does not. Room is what is left
 * under the stop point. Items go in start order; an item with a known estimate fits while the
 * running total stays inside the room, and an item with an unknown estimate counts as fitting as
 * long as there is any room, because nothing says it will not.
 */
export function planDay(input: DayPlanInput): DayPlan {
	const room = input.stopAt - input.spentToday
	const stoppedToday = room <= 0
	const waiting: PlanItem[] = []
	const wontFit: PlanItem[] = []
	let used = 0
	for (const item of input.held) {
		if (stoppedToday || (item.estimate !== null && used + item.estimate > room)) {
			wontFit.push(item)
			continue
		}
		used += item.estimate ?? 0
		waiting.push(item)
	}
	return {
		running: input.running,
		waiting,
		wontFit,
		stoppedToday,
		stoppedYesterday: input.stoppedYesterday,
	}
}

/** How many items one list shows before it says "and N more". */
export const PLAN_LIST_LIMIT = 5

function itemLine(item: PlanItem, language: UiLanguage): string {
	return item.estimate === null
		? t(language, 'budget.plan.itemUnknown', { title: item.title })
		: t(language, 'budget.plan.item', {
				title: item.title,
				estimate: formatPercent(item.estimate, language),
			})
}

function listBlock(heading: string, items: PlanItem[], language: UiLanguage): string[] {
	if (items.length === 0) return []
	const shown = items.slice(0, PLAN_LIST_LIMIT).map((item) => itemLine(item, language))
	const more = items.length - shown.length
	return [
		`${heading}:\n${[...shown, ...(more > 0 ? [t(language, 'budget.plan.more', { count: more })] : [])].join('\n')}`,
	]
}

/**
 * The day plan lines for the card: what runs, what waits and what will not fit, then one plain
 * sentence on where the day stands. Empty when nothing is held, so a card with no held work reads
 * as it did before.
 */
export function dayPlanLines(plan: DayPlan, language: UiLanguage = 'en'): string[] {
	const heldCount = plan.waiting.length + plan.wontFit.length
	if (heldCount === 0) return []
	const lines = [
		...listBlock(t(language, 'budget.plan.running'), plan.running, language),
		...listBlock(t(language, 'budget.plan.waiting'), plan.waiting, language),
		...listBlock(t(language, 'budget.plan.wontFit'), plan.wontFit, language),
	]
	if (plan.stoppedToday) {
		lines.push(t(language, 'budget.plan.stopped', { count: plan.wontFit.length }))
	} else if (plan.wontFit.length > 0) {
		lines.push(t(language, 'budget.plan.close', { count: plan.wontFit.length }))
	} else {
		lines.push(t(language, 'budget.plan.onTrack', { count: plan.waiting.length }))
	}
	if (plan.stoppedYesterday) {
		lines.push(t(language, 'budget.plan.stoppedYesterday'))
	}
	return lines
}

export function buildBudgetCard(
	input: BudgetCardInput,
	language: UiLanguage = 'en',
): BudgetCardText {
	const { target, yesterday, today, forecast, approximate, note, plan } = input
	return {
		headline: yesterdayLine(yesterday, language),
		rationale: [
			todayLine(today, target, language),
			...forecastLines(forecast, approximate, language),
			...(plan ? dayPlanLines(plan, language) : []),
			...(note ? [note] : []),
		].join('\n\n'),
	}
}

/**
 * The target as the target-setting task stores it on the workspace: `settings.daily_budget`
 * (`storedDailyBudgetSchema` in @maskin/shared: unit, amount, stop_share, timezone), turned into
 * percent of the plan. `capCents` is the plan limit; an older dollar target is converted with it,
 * and a token target (or an unknown limit) falls back to the default percent, which `note` says
 * on the card. The timezone is an IANA name and lives with the target; there is no general
 * workspace timezone. This is the one place that reads that shape. Off (null) when the key is
 * absent or does not parse, so a workspace with no target gets no card.
 */
export function readBudgetSettings(
	settings: unknown,
	capCents: number | null,
): {
	target: BudgetTarget
	timezone: string
	stopShare: number
	note: string | null
	/** The same note in the reader's language. */
	noteFor: (language: UiLanguage) => string | null
} | null {
	const parsed = storedDailyBudgetSchema.safeParse(
		(settings as { daily_budget?: unknown } | null)?.daily_budget,
	)
	if (!parsed.success) return null
	const { budget, earlier } = toPercentBudget(parsed.data, capCents)
	const noteFor = (language: UiLanguage) =>
		earlier && !earlier.converted
			? t(language, 'budget.note.earlier', { percent: formatPercent(budget.amount, language) })
			: null
	return {
		target: { amount: budget.amount },
		timezone: budget.timezone,
		stopShare: budget.stop_share,
		note: noteFor('en'),
		noteFor,
	}
}
