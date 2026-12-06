import { describe, expect, it } from 'vitest'
import {
	cronScopeSchema,
	objectFieldFiltersFromQuery,
	objectFieldFiltersToQuery,
	objectListQuerySchema,
	parseCompareParam,
	parseFieldListParam,
	parseOlderThanDaysParam,
} from '../index'

describe('parseFieldListParam', () => {
	it('splits a comma list of field names', () => {
		expect(parseFieldListParam('pool_id, owner')).toEqual({ ok: true, value: ['pool_id', 'owner'] })
	})

	it('refuses a name that is not a safe field name', () => {
		expect(parseFieldListParam("a'b").ok).toBe(false)
		expect(parseFieldListParam('2fast').ok).toBe(false)
	})

	it('refuses an empty list', () => {
		expect(parseFieldListParam(' , ').ok).toBe(false)
	})
})

describe('parseOlderThanDaysParam', () => {
	it('reads field:days pairs', () => {
		expect(parseOlderThanDaysParam('posted_at:7,review_by:30')).toEqual({
			ok: true,
			value: { posted_at: 7, review_by: 30 },
		})
	})

	it.each(['posted_at', 'posted_at:-1', 'posted_at:1.5', 'posted_at:x', 'posted_at:7:1', ':7'])(
		'refuses %s',
		(raw) => {
			expect(parseOlderThanDaysParam(raw).ok).toBe(false)
		},
	)

	it('refuses a window beyond the cap', () => {
		expect(parseOlderThanDaysParam('posted_at:99999').ok).toBe(false)
	})
})

describe('parseCompareParam', () => {
	it('reads field:op:number entries, negatives and decimals included', () => {
		expect(parseCompareParam('score:gte:50,delta:lt:-2.5')).toEqual({
			ok: true,
			value: [
				{ field: 'score', op: 'gte', value: 50 },
				{ field: 'delta', op: 'lt', value: -2.5 },
			],
		})
	})

	it.each(['score:between:5', 'score:gt', 'score:gt:abc', 'score:gt:', 'score:gt:1:2', "a'b:gt:1"])(
		'refuses %s',
		(raw) => {
			expect(parseCompareParam(raw).ok).toBe(false)
		},
	)
})

describe('query string round trip', () => {
	it('turns structured filters into query params and back', () => {
		const filters = {
			metadata_empty: ['pool_id'],
			metadata_not_empty: ['owner', 'email'],
			metadata_older_than_days: { last_checked_at: 7 },
			metadata_compare: [{ field: 'score', op: 'gte' as const, value: 50 }],
		}
		expect(objectFieldFiltersFromQuery(objectFieldFiltersToQuery(filters))).toEqual(filters)
	})

	it('leaves out filters that are not given', () => {
		expect(objectFieldFiltersToQuery({})).toEqual({})
		expect(objectFieldFiltersFromQuery({})).toEqual({})
	})
})

describe('objectListQuerySchema field filters', () => {
	it('accepts the four filter params', () => {
		const parsed = objectListQuerySchema.parse({
			metadata_empty: 'pool_id',
			metadata_not_empty: 'owner',
			metadata_older_than_days: 'last_checked_at:7',
			metadata_compare: 'score:gte:50',
		})
		expect(parsed.metadata_compare).toBe('score:gte:50')
	})

	it('rejects a malformed filter instead of dropping it', () => {
		expect(() => objectListQuerySchema.parse({ metadata_compare: 'score:huge:5' })).toThrow()
		expect(() => objectListQuerySchema.parse({ metadata_empty: "x'y" })).toThrow()
	})
})

describe('cronScopeSchema field filters', () => {
	it('accepts status as one value or a list, and the four filters', () => {
		const scope = cronScopeSchema.parse({
			entity_type: 'task',
			status: ['todo', 'in_progress'],
			metadata_empty: ['pool_id'],
			metadata_not_empty: ['owner'],
			metadata_older_than_days: { last_checked_at: 7 },
			metadata_compare: [{ field: 'score', op: 'gte', value: 50 }],
		})
		expect(scope.status).toEqual(['todo', 'in_progress'])
		expect(cronScopeSchema.parse({ entity_type: 'task', status: 'todo' }).status).toBe('todo')
	})

	it('rejects an unsafe field name, a bad operator and a negative window', () => {
		expect(() => cronScopeSchema.parse({ entity_type: 'task', metadata_empty: ["a'b"] })).toThrow()
		expect(() =>
			cronScopeSchema.parse({
				entity_type: 'task',
				metadata_compare: [{ field: 'score', op: 'between', value: 1 }],
			}),
		).toThrow()
		expect(() =>
			cronScopeSchema.parse({ entity_type: 'task', metadata_older_than_days: { posted_at: -1 } }),
		).toThrow()
	})
})
