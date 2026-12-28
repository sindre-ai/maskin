import type { Database } from '@maskin/db'
import type { DataQueryInput, DataQueryResult, LoopTargetView } from '@maskin/shared'
import { dataQuerySpecSchema } from '@maskin/shared'
import { runDataQuery, withDataQuerySlot } from '../routes/data-query'
import { logger } from './logger'

/** Call days (today, this week, last 30 days) start at midnight in this zone. */
const CALL_DAY_TIME_ZONE = 'Europe/Copenhagen'

type DayBounds = { today: string; weekStart: string; thirtyDaysStart: string }

/** Calendar dates (YYYY-MM-DD) in Copenhagen: today, this week's Monday, and
 * the first day of the 30 calendar days that end today. */
export function callDayBounds(now: Date): DayBounds {
	const today = new Intl.DateTimeFormat('en-CA', {
		timeZone: CALL_DAY_TIME_ZONE,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
	}).format(now)
	const todayUtc = new Date(`${today}T00:00:00Z`)
	const shiftDays = (days: number) =>
		new Date(todayUtc.getTime() + days * 86_400_000).toISOString().slice(0, 10)
	const sinceMonday = (todayUtc.getUTCDay() + 6) % 7
	return { today, weekStart: shiftDays(-sinceMonday), thirtyDaysStart: shiftDays(-29) }
}

/** The window a call-day metric counts over: first and last calendar day, both included. */
export type CallWindow = { from: string; to: string }

type MetricSpec = Omit<DataQueryInput, 'scope' | 'timezone' | 'aggregate'>

type MetricDefinition = {
	/** True when the metric counts calls over the window, so a window asked for changes its number. */
	windowed?: boolean
	/**
	 * The queries to run, as the same specs a view sends to the data query. Scope is always the
	 * flow. The call-day metrics count over the window passed in, the rest ignore it.
	 */
	queries: (window: CallWindow) => MetricSpec[]
	/** The number, from one result per query. The first total unless the metric says otherwise. */
	count?: (results: DataQueryResult[]) => number
}

const calls = { type: 'contact', filters: { metadata: { call_done: true } } } as const
const inWindow = (w: CallWindow): MetricSpec => ({
	type: 'contact',
	filters: {
		metadata: { call_done: true },
		metadata_date: { call_at: { on_or_after: w.from, on_or_before: w.to } },
	},
})
const BOOKED = ['meeting_booked', 'converted']

/**
 * The named metrics a flow target can read live, as `metric:phone_sales.<key>`. Each is one or
 * more data queries over the people (contact objects) linked to the flow, from flags the sales
 * agents keep on them, so a target and a view asking the same question show the same number.
 *
 * - call_done is a true/false flag and call_at the Copenhagen date of the call (YYYY-MM-DD, or a
 *   longer ISO string whose first ten characters are that date).
 * - calls_total and the call-day metrics are a floor: call_done is one flag per person, so a
 *   redial or a callback counts once. They stay a floor until a call log is the source.
 * - A flag matches only a real true (a text "true" does not), as in a view.
 */
const PHONE_SALES_METRICS: Record<string, MetricDefinition> = {
	calls_total: { queries: () => [calls] },
	calls_today: { windowed: true, queries: (w) => [inWindow(w)] },
	calls_this_week: { windowed: true, queries: (w) => [inWindow(w)] },
	calls_last_30_days: { windowed: true, queries: (w) => [inWindow(w)] },
	call_ready: {
		queries: () => [
			{ type: 'contact', filters: { status: 'qualified', metadata: { next_channel: 'call' } } },
		],
	},
	meetings_booked: {
		queries: () => [{ type: 'contact', filters: { status: BOOKED } }],
	},
	// in_conversation only means someone was contacted (voicemail and no answer included),
	// so interest is a positive reply, or a booked meeting, which implies one. Booked people
	// who also replied positive are in the first count already, so only the others are added.
	interested: {
		queries: () => [
			{ type: 'contact', filters: { metadata: { reply_class: 'positive' } } },
			{ type: 'contact', filters: { status: BOOKED }, group_by: 'metadata.reply_class' },
		],
		count: ([positive, booked]) =>
			(positive?.total.count ?? 0) +
			(booked?.groups ?? []).reduce((n, g) => (g.key === 'positive' ? n : n + g.count), 0),
	},
	owners_reached: {
		queries: () => [{ type: 'contact', filters: { metadata: { owner_reached: true } } }],
	},
}

const METRIC_SOURCE_RE = /^metric:phone_sales\.([a-z0-9_]+)$/

const QUERY_SOURCE_PREFIX = 'query:'

/**
 * What a target source counts: a named metric, or `query:<json>` holding the same spec a view
 * sends to the data query, without its scope (always the flow). Null for any other source, or
 * when the JSON is not a valid query, so the row stays hand-typed.
 */
function definitionOf(source: string): MetricDefinition | null {
	const key = METRIC_SOURCE_RE.exec(source)?.[1]
	if (key !== undefined) return PHONE_SALES_METRICS[key] ?? null
	if (!source.startsWith(QUERY_SOURCE_PREFIX)) return null
	let json: unknown
	try {
		json = JSON.parse(source.slice(QUERY_SOURCE_PREFIX.length))
	} catch {
		return null
	}
	if (typeof json !== 'object' || json === null || Array.isArray(json)) return null
	const parsed = dataQuerySpecSchema.safeParse({ ...json, scope: 'workspace' })
	if (!parsed.success) return null
	const { scope: _scope, timezone: _timezone, ...spec } = parsed.data
	return {
		queries: () => [spec],
		count: ([result]) => result?.total.value ?? 0,
	}
}

type FlowWithTargets = { id: string; targets: LoopTargetView[] | null }

/**
 * Replaces `actual` with a live count on every target whose source is a known
 * `metric:phone_sales.<key>` or a `query:<json>` data query, ignoring the stored number, and sets `manual` on every
 * row: false for those, true for the rest. A row that already carries a checked
 * `reading` keeps the reading's number (`manual` false), and the live count fills in
 * only where there is none. Runs on the finished targets of each flow, so it does not
 * matter where the rows came from. Other rows (plain-text sources, event: sources, unknown
 * metric keys) keep the stored number.
 *
 * Each count is a data query scoped to the flow, the same engine the custom views use. The call-day
 * metrics (today, this week, last 30 days) count over their own window unless `window` is
 * given: then they count the calls from its first to its last day, both included. A failed query is
 * logged and that row keeps its stored number.
 */
export async function applyLiveTargets(
	db: Database,
	workspaceId: string,
	flows: FlowWithTargets[],
	now: Date = new Date(),
	window?: CallWindow,
): Promise<void> {
	const wanted: Array<{ flow: FlowWithTargets; row: LoopTargetView; metric: MetricDefinition }> = []
	for (const flow of flows) {
		for (const row of flow.targets ?? []) {
			// Manual until a live count replaces the number below (also if that query fails).
			row.manual = true
			if (row.reading) {
				row.manual = false
				row.readAt = undefined
				continue
			}
			const metric = definitionOf(row.source)
			if (metric !== null) wanted.push({ flow, row, metric })
		}
	}
	if (wanted.length === 0) return

	const days = callDayBounds(now)
	const fixedWindows: Record<string, CallWindow> = {
		calls_today: { from: days.today, to: days.today },
		calls_this_week: { from: days.weekStart, to: days.today },
		calls_last_30_days: { from: days.thirtyDaysStart, to: days.today },
	}

	// One count per flow and metric, however many rows ask for it.
	const counts = new Map<string, Promise<number | null>>()
	const countFor = (
		flowId: string,
		source: string,
		metric: MetricDefinition,
	): Promise<number | null> => {
		const id = `${flowId}\u0000${source}`
		let pending = counts.get(id)
		if (!pending) {
			const key = METRIC_SOURCE_RE.exec(source)?.[1] ?? ''
			const callWindow = window ?? fixedWindows[key] ?? { from: days.today, to: days.today }
			pending = Promise.all(
				metric.queries(callWindow).map((query) => {
					const spec = dataQuerySpecSchema.parse({
						...query,
						scope: flowId,
						timezone: CALL_DAY_TIME_ZONE,
					})
					return withDataQuerySlot(() => runDataQuery(db, workspaceId, spec))
				}),
			)
				.then((results) => (metric.count ? metric.count(results) : (results[0]?.total.count ?? 0)))
				.catch((err) => {
					logger.warn('Live flow target count failed; showing the stored number', {
						workspaceId,
						flowId,
						source,
						error: String(err),
					})
					return null
				})
			counts.set(id, pending)
		}
		return pending
	}

	await Promise.all(
		wanted.map(async ({ flow, row, metric }) => {
			const count = await countFor(flow.id, row.source, metric)
			if (count === null) return
			// A flow with no people linked yet has no rows: its live count is 0.
			row.actual = count
			row.manual = false
			row.readAt = undefined
			if (window && metric.windowed) row.windowed = true
		}),
	)
}
