import { z } from 'zod'
import { SAFE_METADATA_FIELD_NAME_RE } from './metadata-field-name'

// Field filters on an object's metadata, beyond plain equality. One definition, two readers:
// the cron `scope` gate on a trigger (JSON, see `cronScopeSchema`) and the object list
// (`GET /api/objects` and `list_objects`, query strings). A scheduled job and a list read
// then agree on what "has work" means.
//
// Field names are inlined into SQL by the readers, so every one is pinned to
// `SAFE_METADATA_FIELD_NAME_RE`. Numbers and day counts are bound as parameters.

/** At most this many entries per filter. A gate is a short list, not a query language. */
export const OBJECT_FILTER_MAX_ENTRIES = 20

/** Longest "older than" window, about 100 years. Keeps the interval arithmetic in range. */
export const OBJECT_FILTER_MAX_DAYS = 36_500

export const METADATA_COMPARE_OPS = ['gt', 'gte', 'lt', 'lte', 'eq', 'ne'] as const
export type MetadataCompareOp = (typeof METADATA_COMPARE_OPS)[number]

export interface MetadataCompare {
	field: string
	op: MetadataCompareOp
	value: number
}

export interface ObjectFieldFilters {
	/** Field is missing, null, an empty string, an empty list or an empty object. */
	metadata_empty?: string[]
	/** The opposite of `metadata_empty`. */
	metadata_not_empty?: string[]
	/** Field holds a date more than N days in the past. A missing or non-date value never matches. */
	metadata_older_than_days?: Record<string, number>
	/** Field holds a number and the comparison holds. A missing or non-number value never matches. */
	metadata_compare?: MetadataCompare[]
}

const safeFieldName = z.string().regex(SAFE_METADATA_FIELD_NAME_RE)
const fieldList = z.array(safeFieldName).min(1).max(OBJECT_FILTER_MAX_ENTRIES)
const dayCount = z.number().int().min(0).max(OBJECT_FILTER_MAX_DAYS)

export const metadataCompareSchema = z.object({
	field: safeFieldName,
	op: z.enum(METADATA_COMPARE_OPS),
	value: z.number().finite(),
})

/** The JSON shape, spread into the cron scope schema. */
export const objectFieldFiltersShape = {
	metadata_empty: fieldList.optional(),
	metadata_not_empty: fieldList.optional(),
	metadata_older_than_days: z
		.record(safeFieldName, dayCount)
		.refine(
			(r) => Object.keys(r).length > 0 && Object.keys(r).length <= OBJECT_FILTER_MAX_ENTRIES,
			{
				message: `Give between 1 and ${OBJECT_FILTER_MAX_ENTRIES} fields.`,
			},
		)
		.optional(),
	metadata_compare: z.array(metadataCompareSchema).min(1).max(OBJECT_FILTER_MAX_ENTRIES).optional(),
}

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string }

const splitList = (raw: string): string[] =>
	raw
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean)

/** `metadata_empty=a,b` and `metadata_not_empty=a,b`: comma-separated field names. */
export function parseFieldListParam(raw: string): Parsed<string[]> {
	const parts = splitList(raw)
	if (parts.length === 0 || parts.length > OBJECT_FILTER_MAX_ENTRIES) {
		return { ok: false, message: `Give between 1 and ${OBJECT_FILTER_MAX_ENTRIES} field names.` }
	}
	for (const p of parts) {
		if (!SAFE_METADATA_FIELD_NAME_RE.test(p)) {
			return {
				ok: false,
				message: `Invalid field name '${p}'. Names start with a letter and hold only letters, numbers and underscores.`,
			}
		}
	}
	return { ok: true, value: parts }
}

/** `metadata_older_than_days=posted_at:7,review_by:30`: field, then a whole number of days. */
export function parseOlderThanDaysParam(raw: string): Parsed<Record<string, number>> {
	const parts = splitList(raw)
	if (parts.length === 0 || parts.length > OBJECT_FILTER_MAX_ENTRIES) {
		return {
			ok: false,
			message: `Give between 1 and ${OBJECT_FILTER_MAX_ENTRIES} field:days pairs.`,
		}
	}
	const out: Record<string, number> = {}
	for (const p of parts) {
		const [field, days, ...rest] = p.split(':')
		if (
			!field ||
			!SAFE_METADATA_FIELD_NAME_RE.test(field) ||
			days === undefined ||
			rest.length > 0
		) {
			return { ok: false, message: `Expected field:days, got '${p}'.` }
		}
		const n = Number(days)
		if (!/^\d+$/.test(days) || !Number.isInteger(n) || n > OBJECT_FILTER_MAX_DAYS) {
			return {
				ok: false,
				message: `Days for '${field}' must be a whole number from 0 to ${OBJECT_FILTER_MAX_DAYS}.`,
			}
		}
		out[field] = n
	}
	return { ok: true, value: out }
}

/** `metadata_compare=score:gte:50,age:lt:3.5`: field, operator (gt gte lt lte eq ne), number. */
export function parseCompareParam(raw: string): Parsed<MetadataCompare[]> {
	const parts = splitList(raw)
	if (parts.length === 0 || parts.length > OBJECT_FILTER_MAX_ENTRIES) {
		return {
			ok: false,
			message: `Give between 1 and ${OBJECT_FILTER_MAX_ENTRIES} field:op:number entries.`,
		}
	}
	const out: MetadataCompare[] = []
	for (const p of parts) {
		const [field, op, num, ...rest] = p.split(':')
		const value = num === undefined || num.trim() === '' ? Number.NaN : Number(num)
		if (
			!field ||
			!SAFE_METADATA_FIELD_NAME_RE.test(field) ||
			!(METADATA_COMPARE_OPS as readonly string[]).includes(op ?? '') ||
			!Number.isFinite(value) ||
			rest.length > 0
		) {
			return {
				ok: false,
				message: `Expected field:op:number with op one of ${METADATA_COMPARE_OPS.join(', ')}, got '${p}'.`,
			}
		}
		out.push({ field, op: op as MetadataCompareOp, value })
	}
	return { ok: true, value: out }
}

/** The four list query params, as they arrive in a query string. */
export interface ObjectFieldFilterQuery {
	metadata_empty?: string
	metadata_not_empty?: string
	metadata_older_than_days?: string
	metadata_compare?: string
}

/**
 * Turns the list query params into the same structured filters a cron scope holds. The query
 * schema already refuses a malformed value, so a value that fails here is simply left out.
 */
export function objectFieldFiltersFromQuery(q: ObjectFieldFilterQuery): ObjectFieldFilters {
	const filters: ObjectFieldFilters = {}
	if (q.metadata_empty) {
		const r = parseFieldListParam(q.metadata_empty)
		if (r.ok) filters.metadata_empty = r.value
	}
	if (q.metadata_not_empty) {
		const r = parseFieldListParam(q.metadata_not_empty)
		if (r.ok) filters.metadata_not_empty = r.value
	}
	if (q.metadata_older_than_days) {
		const r = parseOlderThanDaysParam(q.metadata_older_than_days)
		if (r.ok) filters.metadata_older_than_days = r.value
	}
	if (q.metadata_compare) {
		const r = parseCompareParam(q.metadata_compare)
		if (r.ok) filters.metadata_compare = r.value
	}
	return filters
}

/** Query-string value for a list read, the inverse of the parsers above. Used by the MCP tool. */
export function objectFieldFiltersToQuery(f: ObjectFieldFilters): ObjectFieldFilterQuery {
	const q: ObjectFieldFilterQuery = {}
	if (f.metadata_empty?.length) q.metadata_empty = f.metadata_empty.join(',')
	if (f.metadata_not_empty?.length) q.metadata_not_empty = f.metadata_not_empty.join(',')
	if (f.metadata_older_than_days && Object.keys(f.metadata_older_than_days).length > 0) {
		q.metadata_older_than_days = Object.entries(f.metadata_older_than_days)
			.map(([field, days]) => `${field}:${days}`)
			.join(',')
	}
	if (f.metadata_compare?.length) {
		q.metadata_compare = f.metadata_compare.map((c) => `${c.field}:${c.op}:${c.value}`).join(',')
	}
	return q
}

/**
 * Zod field for one of the four query params: a string that must parse. Used in the object
 * list query schema so a bad filter is a 400 at the edge, never a silently dropped gate.
 */
export function filterQueryParam(parse: (raw: string) => Parsed<unknown>) {
	return z
		.string()
		.optional()
		.superRefine((raw, ctx) => {
			if (raw === undefined) return
			const r = parse(raw)
			if (!r.ok) ctx.addIssue({ code: z.ZodIssueCode.custom, message: r.message })
		})
}
