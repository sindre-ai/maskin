import { objects } from '@maskin/db/schema'
import {
	type MetadataCompareOp,
	type ObjectFieldFilters,
	SAFE_METADATA_FIELD_NAME_RE,
} from '@maskin/shared'
import { type SQL, sql } from 'drizzle-orm'

// SQL for the metadata filters a cron scope and the object list share (see
// packages/shared/src/schemas/object-filters.ts). Field names are inlined with `sql.raw`, so each
// one is checked again here: a hand-written trigger row can skip the Zod schema. A name that fails
// the check drops that one filter, which only makes the gate wider (it fires), never narrower.
//
// Casts are guarded with CASE. Postgres may evaluate AND terms in any order, so a plain
// `(metadata->>'f')::numeric` next to a "looks like a number" test can still throw on a text value.

const COMPARE_SQL: Record<MetadataCompareOp, string> = {
	gt: '>',
	gte: '>=',
	lt: '<',
	lte: '<=',
	eq: '=',
	ne: '<>',
}

/**
 * Where each field lives in SQL. The object list reads the Drizzle columns; query_data aliases the
 * table as `o` and passes raw references, because `"objects"."x"` is invalid next to `objects o`.
 */
export interface ObjectFieldRefs {
	metadata: SQL
	title: SQL
	content: SQL
	status: SQL
	driver: SQL
}

const TABLE_REFS: ObjectFieldRefs = {
	metadata: sql`${objects.metadata}`,
	title: sql`${objects.title}`,
	content: sql`${objects.content}`,
	status: sql`${objects.status}`,
	driver: sql`${objects.driver}`,
}

/** For `FROM objects o`. */
export const ALIASED_OBJECT_REFS: ObjectFieldRefs = {
	metadata: sql`o.metadata`,
	title: sql`o.title`,
	content: sql`o.content`,
	status: sql`o.status`,
	driver: sql`o.driver`,
}

/**
 * Built-in fields that metadata_empty and metadata_not_empty also accept, so one filter reaches
 * every property of an object. A metadata key with one of these names is shadowed by the column.
 */
const BUILTIN_FIELDS = ['title', 'content', 'status', 'driver'] as const
type BuiltinField = (typeof BUILTIN_FIELDS)[number]
const isBuiltin = (field: string): field is BuiltinField =>
	(BUILTIN_FIELDS as readonly string[]).includes(field)

const metaField = (refs: ObjectFieldRefs, field: string): SQL =>
	sql`${refs.metadata}->'${sql.raw(field)}'`
const metaText = (refs: ObjectFieldRefs, field: string): SQL =>
	sql`${refs.metadata}->>'${sql.raw(field)}'`

/**
 * A built-in column is empty when it is null or blank (a driver is a uuid, so only null). Any other
 * name is a metadata key: missing, JSON null, "", [] or {}. The same test the Objects page uses for
 * "no value".
 */
function isEmptyField(refs: ObjectFieldRefs, field: string): SQL {
	if (isBuiltin(field)) {
		if (field === 'driver') return sql`(${refs.driver} is null)`
		return sql`(${refs[field]} is null or btrim(${refs[field]}) = '')`
	}
	const v = metaField(refs, field)
	return sql`(${v} is null or ${v} in ('null'::jsonb, '""'::jsonb, '[]'::jsonb, '{}'::jsonb))`
}

export function buildObjectFieldFilterConditions(
	filters: ObjectFieldFilters,
	refs: ObjectFieldRefs = TABLE_REFS,
): SQL[] {
	const conditions: SQL[] = []

	for (const field of filters.metadata_empty ?? []) {
		if (!SAFE_METADATA_FIELD_NAME_RE.test(field)) continue
		conditions.push(isEmptyField(refs, field))
	}
	for (const field of filters.metadata_not_empty ?? []) {
		if (!SAFE_METADATA_FIELD_NAME_RE.test(field)) continue
		conditions.push(sql`not ${isEmptyField(refs, field)}`)
	}
	for (const [field, days] of Object.entries(filters.metadata_older_than_days ?? {})) {
		if (!SAFE_METADATA_FIELD_NAME_RE.test(field)) continue
		if (!Number.isInteger(days) || days < 0) continue
		// A value that is not a date never matches: the CASE yields NULL and NULL < x is not true.
		conditions.push(
			sql`(case when ${metaText(refs, field)} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' then (${metaText(refs, field)})::timestamptz end) < now() - make_interval(days => ${days}::int)`,
		)
	}
	for (const { field, op, value } of filters.metadata_compare ?? []) {
		if (!SAFE_METADATA_FIELD_NAME_RE.test(field)) continue
		const symbol = COMPARE_SQL[op]
		if (!symbol || !Number.isFinite(value)) continue
		conditions.push(
			sql`(case when ${metaText(refs, field)} ~ '^-?[0-9]+([.][0-9]+)?([eE][-+]?[0-9]+)?$' then (${metaText(refs, field)})::numeric end) ${sql.raw(symbol)} ${value}::numeric`,
		)
	}
	return conditions
}
