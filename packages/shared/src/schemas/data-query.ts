import { z } from 'zod'
import { OBJECT_FILTER_MAX_ENTRIES } from './object-filters'
import { SAFE_METADATA_FIELD_NAME_RE } from './objects'

/**
 * Read-only aggregation over objects — the one query shape behind the MCP
 * `query_data` tool, `GET /api/data/query`, and the data bridge a custom loop
 * view calls through `window.maskin.query(name)`. Aggregation runs in SQL; a
 * caller only ever gets grouped numbers back, never object rows.
 */

/**
 * Groups in one response when the caller does not say. A query can have any number of groups;
 * the rest come back through `next_cursor`, one page at a time.
 */
export const DATA_QUERY_PAGE_SIZE = 50

/** Most groups a caller may ask for in one page. */
export const DATA_QUERY_MAX_PAGE_SIZE = 1000

/** Most metadata equality filters one query may carry. */
export const DATA_QUERY_MAX_METADATA_FILTERS = 10

// A function, not a shared constant: the MCP tool schemas must not contain a $ref, and
// zod-to-json-schema emits one when the same schema instance appears twice.
const metadataField = () =>
	z
		.string()
		.max(64)
		.regex(SAFE_METADATA_FIELD_NAME_RE, 'Metadata field names are letters, digits and underscores')

export const DATA_QUERY_TIME_UNITS = ['hour', 'day', 'week', 'month'] as const
export type DataQueryTimeUnit = (typeof DATA_QUERY_TIME_UNITS)[number]

const GROUP_BY_RE =
	/^(status|type|metadata\.[a-zA-Z][a-zA-Z0-9_]*|(created_at|updated_at)\.(hour|day|week|month))$/

/**
 * A date bound that moves with the clock: `now`, `now-<N><unit>` (a rolling window, e.g.
 * `now-7d`) or `today`, `today-<N><unit>` (midnight today in the query's timezone, so
 * `today-7d` is a seven-calendar-day window). Units: h, d, w, mo (`today` takes d, w, mo).
 * It is resolved by the database each time the query runs, so a view declaring it is
 * always current without anyone rewriting it.
 */
const RELATIVE_BOUND_RE = /^(now|today)(?:-(\d{1,4})(h|d|w|mo))?$/

export type RelativeBound = { base: 'now' | 'today'; amount: number; unit: 'h' | 'd' | 'w' | 'mo' }

/** Parses a relative bound; null when the value is not one (e.g. an ISO datetime). */
export function parseRelativeBound(value: string): RelativeBound | null {
	const m = RELATIVE_BOUND_RE.exec(value)
	if (!m) return null
	const base = m[1] as RelativeBound['base']
	const unit = (m[3] ?? 'd') as RelativeBound['unit']
	if (base === 'today' && unit === 'h') return null
	return { base, amount: m[2] ? Number(m[2]) : 0, unit }
}

// A function for the same $ref reason: two filters sharing one list instance would emit a $ref.
const emptyFieldList = () =>
	z
		.array(z.string().regex(SAFE_METADATA_FIELD_NAME_RE))
		.min(1)
		.max(OBJECT_FILTER_MAX_ENTRIES)
		.optional()

// A function for the same $ref reason as metadataField above.
const dateBound = () =>
	z
		.union([
			z.string().datetime(),
			z
				.string()
				.refine((v) => parseRelativeBound(v) !== null, 'Use an ISO datetime or now-7d / today-30d'),
		])
		.describe(
			'A fixed ISO datetime or a moving bound: "now-24h", "now-7d", "now-3mo" (rolling) or "today", "today-7d" (from midnight in `timezone`).',
		)

/**
 * A calendar day bound for a date held inside an item's data: `YYYY-MM-DD`, or `today` /
 * `today-<N><unit>` (units d, w, mo) resolved to a calendar day in the query's timezone.
 */
const DAY_BOUND_RE = /^\d{4}-\d{2}-\d{2}$/

/** Parses a day bound; null when it is neither a calendar day nor a `today` bound. */
export function parseDayBound(value: string): { iso: string } | { relative: RelativeBound } | null {
	if (DAY_BOUND_RE.test(value)) {
		const parsed = new Date(`${value}T00:00:00Z`)
		return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
			? { iso: value }
			: null
	}
	const rel = parseRelativeBound(value)
	return rel?.base === 'today' ? { relative: rel } : null
}

// A function for the same $ref reason as metadataField above.
const dayBound = () =>
	z
		.string()
		.refine((v) => parseDayBound(v) !== null, 'Use a day like 2026-12-07, or today / today-7d')

/** Most date fields one query may filter on. */
export const DATA_QUERY_MAX_METADATA_DATE_FILTERS = 5

const isValidTimeZone = (tz: string) => {
	try {
		new Intl.DateTimeFormat('en', { timeZone: tz })
		return true
	} catch {
		return false
	}
}

export const dataQueryFiltersSchema = z
	.object({
		status: z
			.union([z.string().min(1).max(64), z.array(z.string().min(1).max(64)).min(1).max(20)])
			.optional()
			.describe('One status, or a list of statuses to match.'),
		metadata: z
			.record(metadataField(), z.union([z.string().max(256), z.number(), z.boolean()]))
			.refine((m) => Object.keys(m).length <= DATA_QUERY_MAX_METADATA_FILTERS, {
				message: `At most ${DATA_QUERY_MAX_METADATA_FILTERS} metadata filters`,
			})
			.optional()
			.describe('Exact-match filters on metadata fields, e.g. { "priority": "P1" }.'),
		metadata_empty: emptyFieldList().describe(
			'Count only objects where every listed field is empty: a metadata key (missing, null, "" or []) or one of title, content, status, driver. e.g. ["business_type"].',
		),
		metadata_not_empty: emptyFieldList().describe(
			'Count only objects where every listed field holds a value (metadata key, title, content, status or driver).',
		),
		metadata_date: z
			.record(
				metadataField(),
				z
					.object({
						on_or_after: dayBound().optional(),
						on_or_before: dayBound().optional(),
					})
					.strict()
					.refine((r) => r.on_or_after !== undefined || r.on_or_before !== undefined, {
						message: 'Give on_or_after, on_or_before or both',
					}),
			)
			.refine((m) => Object.keys(m).length <= DATA_QUERY_MAX_METADATA_DATE_FILTERS, {
				message: `At most ${DATA_QUERY_MAX_METADATA_DATE_FILTERS} date filters`,
			})
			.optional()
			.describe(
				'Count only objects whose date field inside metadata falls in a window of calendar days, both ends included, in `timezone`. A day is "2026-12-07" or "today", "today-7d". The field holds YYYY-MM-DD or an ISO datetime (its first ten characters are the day); anything else never matches. e.g. { "call_at": { "on_or_after": "2026-12-01", "on_or_before": "today" } }.',
			),
		created_after: dateBound().optional(),
		created_before: dateBound().optional(),
		updated_after: dateBound().optional(),
		updated_before: dateBound().optional(),
	})
	.strict()

export const dataQuerySpecSchema = z
	.object({
		scope: z
			.union([z.literal('workspace'), z.string().uuid()])
			.default('workspace')
			.describe('"workspace" for every object, or a loop id to count only that loop\'s members.'),
		type: z
			.string()
			.min(1)
			.max(64)
			.regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/)
			.describe('Object type to query, e.g. "task", "bet", "insight" or a custom type.'),
		filters: dataQueryFiltersSchema.optional(),
		group_by: z
			.string()
			.max(80)
			.regex(
				GROUP_BY_RE,
				'group_by is "status", "type", "metadata.<field>" or "created_at|updated_at.<hour|day|week|month>"',
			)
			.optional()
			.describe(
				'"status", "type", "metadata.<field>" or a time bucket "created_at.day" (also updated_at; hour, day, week, month), oldest first. Omit for one overall total.',
			),
		timezone: z
			.string()
			.max(64)
			.refine(isValidTimeZone, 'timezone must be an IANA name such as "Europe/Oslo"')
			.optional()
			.describe(
				'IANA timezone for time buckets and "today" bounds, e.g. "Europe/Oslo". Defaults to UTC.',
			),
		aggregate: z
			.object({
				op: z.enum(['count', 'sum', 'avg']),
				field: metadataField()
					.optional()
					.describe('Numeric metadata field to sum or average. Required for sum and avg.'),
			})
			.strict()
			.refine((a) => a.op === 'count' || !!a.field, {
				message: 'sum and avg need a numeric metadata field',
				path: ['field'],
			})
			.optional()
			.describe('Defaults to { op: "count" }.'),
	})
	.strict()

export type DataQuerySpec = z.infer<typeof dataQuerySpecSchema>
export type DataQueryInput = z.input<typeof dataQuerySpecSchema>

export const dataQueryResultSchema = z.object({
	groups: z.array(
		z.object({
			key: z.string().nullable(),
			count: z.number(),
			/** The count for `count`, else the sum/average (null when no row had a number). */
			value: z.number().nullable(),
		}),
	),
	total: z.object({ count: z.number(), value: z.number().nullable() }),
	/** Pass back as `cursor` for the next page of groups; null on the last page. */
	next_cursor: z.string().nullable(),
	/** Always false: the row scan is no longer capped. Kept so older callers keep parsing. */
	rows_truncated: z.boolean(),
	/** True while `next_cursor` is set, i.e. this page is not the whole answer. */
	groups_truncated: z.boolean(),
})

export type DataQueryResult = z.infer<typeof dataQueryResultSchema>
