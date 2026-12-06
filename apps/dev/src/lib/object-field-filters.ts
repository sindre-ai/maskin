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

const metaField = (field: string): SQL => sql`${objects.metadata}->'${sql.raw(field)}'`
const metaText = (field: string): SQL => sql`${objects.metadata}->>'${sql.raw(field)}'`

/** Missing, JSON null, "", [] or {}. The same test the Objects page uses for "no value". */
function isEmptyField(field: string): SQL {
	const v = metaField(field)
	return sql`(${v} is null or ${v} in ('null'::jsonb, '""'::jsonb, '[]'::jsonb, '{}'::jsonb))`
}

export function buildObjectFieldFilterConditions(filters: ObjectFieldFilters): SQL[] {
	const conditions: SQL[] = []

	for (const field of filters.metadata_empty ?? []) {
		if (!SAFE_METADATA_FIELD_NAME_RE.test(field)) continue
		conditions.push(isEmptyField(field))
	}
	for (const field of filters.metadata_not_empty ?? []) {
		if (!SAFE_METADATA_FIELD_NAME_RE.test(field)) continue
		conditions.push(sql`not ${isEmptyField(field)}`)
	}
	for (const [field, days] of Object.entries(filters.metadata_older_than_days ?? {})) {
		if (!SAFE_METADATA_FIELD_NAME_RE.test(field)) continue
		if (!Number.isInteger(days) || days < 0) continue
		// A value that is not a date never matches: the CASE yields NULL and NULL < x is not true.
		conditions.push(
			sql`(case when ${metaText(field)} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' then (${metaText(field)})::timestamptz end) < now() - make_interval(days => ${days}::int)`,
		)
	}
	for (const { field, op, value } of filters.metadata_compare ?? []) {
		if (!SAFE_METADATA_FIELD_NAME_RE.test(field)) continue
		const symbol = COMPARE_SQL[op]
		if (!symbol || !Number.isFinite(value)) continue
		conditions.push(
			sql`(case when ${metaText(field)} ~ '^-?[0-9]+([.][0-9]+)?([eE][-+]?[0-9]+)?$' then (${metaText(field)})::numeric end) ${sql.raw(symbol)} ${value}::numeric`,
		)
	}
	return conditions
}
