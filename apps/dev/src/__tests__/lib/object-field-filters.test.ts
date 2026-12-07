import { PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'
import { buildObjectFieldFilterConditions } from '../../lib/object-field-filters'
import { parseCronScope } from '../../services/trigger-runner'

const dialect = new PgDialect()
const render = (filters: Parameters<typeof buildObjectFieldFilterConditions>[0]) =>
	buildObjectFieldFilterConditions(filters).map((c) => dialect.sqlToQuery(c))

describe('buildObjectFieldFilterConditions', () => {
	it('builds nothing for no filters', () => {
		expect(render({})).toEqual([])
	})

	it('binds day counts and numbers as parameters, never inline', () => {
		const [older, compare] = render({
			metadata_older_than_days: { last_checked_at: 7 },
			metadata_compare: [{ field: 'score', op: 'gte', value: 50 }],
		})
		expect(older?.params).toEqual([7])
		expect(compare?.params).toEqual([50])
		expect(compare?.sql).toContain('>=')
	})

	it('guards each cast with a CASE so a text value cannot throw', () => {
		const [older, compare] = render({
			metadata_older_than_days: { last_checked_at: 7 },
			metadata_compare: [{ field: 'score', op: 'lt', value: 3 }],
		})
		expect(older?.sql).toContain('case when')
		expect(compare?.sql).toContain('case when')
	})

	it('tests a built-in column, not a metadata key, for title, content, status and driver', () => {
		const out = render({ metadata_empty: ['content', 'driver', 'pool_id'] })
		expect(out[0]?.sql).toContain('"content"')
		expect(out[0]?.sql).not.toContain('->')
		expect(out[1]?.sql).toContain('"driver" is null')
		expect(out[2]?.sql).toContain("->'pool_id'")
	})

	it('drops a filter whose field name is not safe', () => {
		expect(render({ metadata_empty: ["a'; drop table objects; --"] })).toEqual([])
	})
})

describe('parseCronScope with the new filters', () => {
	it('keeps valid status and field filters', () => {
		expect(
			parseCronScope({
				entity_type: 'task',
				status: ['todo', 'in_progress'],
				metadata_empty: ['pool_id'],
				metadata_not_empty: ['owner'],
				metadata_older_than_days: { last_checked_at: 7 },
				metadata_compare: [{ field: 'score', op: 'gte', value: 50 }],
			}),
		).toEqual({
			entity_type: 'task',
			status: ['todo', 'in_progress'],
			metadata_empty: ['pool_id'],
			metadata_not_empty: ['owner'],
			metadata_older_than_days: { last_checked_at: 7 },
			metadata_compare: [{ field: 'score', op: 'gte', value: 50 }],
		})
	})

	it('reads a single status string', () => {
		expect(parseCronScope({ entity_type: 'task', status: 'todo' })?.status).toEqual(['todo'])
	})

	it('drops bad entries one by one, which widens the gate and never stalls it', () => {
		expect(
			parseCronScope({
				entity_type: 'task',
				metadata_empty: ['ok_field', "bad'field", 7],
				metadata_older_than_days: { a: -1, b: 3, 'c d': 2 },
				metadata_compare: [
					{ field: 'score', op: 'between', value: 1 },
					{ field: 'score', op: 'lt', value: Number.NaN },
					{ field: 'score', op: 'lt', value: 4 },
				],
			}),
		).toEqual({
			entity_type: 'task',
			metadata_empty: ['ok_field'],
			metadata_older_than_days: { b: 3 },
			metadata_compare: [{ field: 'score', op: 'lt', value: 4 }],
		})
	})
})
