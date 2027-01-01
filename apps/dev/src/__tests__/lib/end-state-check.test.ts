import { describe, expect, it } from 'vitest'
import {
	END_STATE_CHECK_MAX_AGE_MS,
	MAX_END_STATE_CHECKS,
	addEndStateCheck,
	countReached,
	endStateCheckKey,
	parseEndStateCheck,
	parseEndStateChecks,
	readWorkList,
} from '../../lib/end-state-check'

const NOW = new Date('2026-12-22T12:00:00.000Z')

const stored = (overrides: Record<string, unknown> = {}) => ({
	kind: 'gmail_inbox_count',
	account: 'me@example.com',
	target: 0,
	registered_at: '2026-12-22T11:00:00.000Z',
	...overrides,
})

describe('parseEndStateCheck', () => {
	it('reads a stored check', () => {
		expect(parseEndStateCheck(stored(), NOW)).toEqual(stored())
	})

	it('is null when the chat has none', () => {
		expect(parseEndStateCheck(null, NOW)).toBeNull()
		expect(parseEndStateCheck(undefined, NOW)).toBeNull()
	})

	it('is null for a kind it does not know, a bad target or a missing account', () => {
		expect(parseEndStateCheck(stored({ kind: 'anything_else' }), NOW)).toBeNull()
		expect(parseEndStateCheck(stored({ target: -1 }), NOW)).toBeNull()
		expect(parseEndStateCheck(stored({ target: 1.5 }), NOW)).toBeNull()
		expect(parseEndStateCheck(stored({ account: '' }), NOW)).toBeNull()
		expect(parseEndStateCheck('inbox zero', NOW)).toBeNull()
	})

	it('stops counting once it is older than a day', () => {
		const justInside = new Date(NOW.getTime() - END_STATE_CHECK_MAX_AGE_MS).toISOString()
		const justOutside = new Date(NOW.getTime() - END_STATE_CHECK_MAX_AGE_MS - 1).toISOString()
		expect(parseEndStateCheck(stored({ registered_at: justInside }), NOW)).not.toBeNull()
		expect(parseEndStateCheck(stored({ registered_at: justOutside }), NOW)).toBeNull()
	})
})

const listOf = (overrides: Record<string, unknown> = {}) => ({
	kind: 'work_list',
	items: [
		{ text: 'File the receipts', state: 'open' },
		{ text: 'Pick the supplier', state: 'needs_person', person: 'Magnus' },
		{ text: 'Archive the old mail', state: 'done' },
	],
	registered_at: '2026-12-22T11:00:00.000Z',
	...overrides,
})

const objectsOf = (overrides: Record<string, unknown> = {}) => ({
	kind: 'objects_count',
	object_type: 'task',
	statuses: ['todo'],
	driver: null,
	comparison: 'at_most',
	target: 0,
	registered_at: '2026-12-22T11:00:00.000Z',
	...overrides,
})

describe('parseEndStateChecks', () => {
	it('reads a list of the three kinds, and a bare check from before the list as a list of one', () => {
		expect(parseEndStateChecks([stored(), objectsOf(), listOf()], NOW)).toHaveLength(3)
		expect(parseEndStateChecks(stored(), NOW)).toEqual([stored()])
		expect(parseEndStateChecks(null, NOW)).toEqual([])
		expect(parseEndStateChecks('inbox zero', NOW)).toEqual([])
	})

	it('drops an expired or invalid entry and keeps the rest', () => {
		const old = '2026-12-20T11:00:00.000Z'
		const checks = parseEndStateChecks(
			[stored({ registered_at: old }), listOf(), { kind: 'nope' }, objectsOf({ target: -1 })],
			NOW,
		)
		expect(checks.map((c) => c.kind)).toEqual(['work_list'])
	})

	it('refuses a needs_person item with no person, an empty list and an unknown state', () => {
		const item = (extra: Record<string, unknown>) =>
			listOf({ items: [{ text: 'x', state: 'needs_person', ...extra }] })
		expect(parseEndStateChecks([item({})], NOW)).toEqual([])
		expect(parseEndStateChecks([item({ person: 'Magnus' })], NOW)).toHaveLength(1)
		expect(parseEndStateChecks([listOf({ items: [] })], NOW)).toEqual([])
		expect(
			parseEndStateChecks([listOf({ items: [{ text: 'x', state: 'blocked' }] })], NOW),
		).toEqual([])
	})

	it('holds at most the cap', () => {
		const many = Array.from({ length: MAX_END_STATE_CHECKS + 3 }, (_, i) =>
			stored({ account: `a${i}@example.com` }),
		)
		expect(parseEndStateChecks(many, NOW)).toHaveLength(MAX_END_STATE_CHECKS)
	})

	it('keeps parseEndStateCheck as the first live check', () => {
		expect(parseEndStateCheck([objectsOf(), stored()], NOW)?.kind).toBe('objects_count')
	})
})

describe('addEndStateCheck', () => {
	const input = { kind: 'work_list' as const, items: [{ text: 'a', state: 'open' as const }] }

	it('adds to the list instead of replacing it', () => {
		const next = addEndStateCheck([stored()], input, NOW)
		expect(next?.map((c) => c.kind)).toEqual(['gmail_inbox_count', 'work_list'])
		expect(next?.[1]?.registered_at).toBe(NOW.toISOString())
	})

	it('replaces an earlier check for the same thing: the list as a whole, the same inbox, the same query', () => {
		const withList = addEndStateCheck([stored(), listOf()], input, NOW)
		expect(withList?.filter((c) => c.kind === 'work_list')).toHaveLength(1)
		const inbox = addEndStateCheck(
			[stored()],
			{ kind: 'gmail_inbox_count', account: 'ME@example.com', target: 5 },
			NOW,
		)
		expect(inbox).toHaveLength(1)
		expect(inbox?.[0]).toMatchObject({ target: 5 })
		const query = { ...objectsOf(), registered_at: undefined } as never
		expect(addEndStateCheck([objectsOf({ target: 9 })], query, NOW)).toHaveLength(1)
	})

	it('treats another status set, driver or comparison as another check', () => {
		const key = endStateCheckKey(objectsOf() as never)
		expect(endStateCheckKey(objectsOf({ statuses: ['done'] }) as never)).not.toBe(key)
		expect(
			endStateCheckKey(objectsOf({ driver: '00000000-0000-0000-0000-000000000001' }) as never),
		).not.toBe(key)
		expect(endStateCheckKey(objectsOf({ comparison: 'at_least' }) as never)).not.toBe(key)
	})

	it('refuses a sixth check, and drops expired ones first', () => {
		const five = Array.from({ length: MAX_END_STATE_CHECKS }, (_, i) =>
			stored({ account: `a${i}@example.com`, registered_at: '2026-12-22T11:30:00.000Z' }),
		)
		expect(addEndStateCheck(five, input, NOW)).toBeNull()
		const oneExpired = [
			stored({ account: 'old@example.com', registered_at: '2026-12-20T00:00:00.000Z' }),
			...five.slice(1),
		]
		expect(addEndStateCheck(oneExpired, input, NOW)).toHaveLength(MAX_END_STATE_CHECKS)
	})
})

describe('readWorkList and countReached', () => {
	it('splits open items from items waiting on a named person, and ignores done ones', () => {
		const [list] = parseEndStateChecks([listOf()], NOW)
		if (list?.kind !== 'work_list') throw new Error('not a list')
		expect(readWorkList(list)).toEqual({
			open: ['File the receipts'],
			waiting: [{ text: 'Pick the supplier', person: 'Magnus' }],
		})
	})

	it('reads at_most and at_least', () => {
		expect(countReached(0, { comparison: 'at_most', target: 0 })).toBe(true)
		expect(countReached(1, { comparison: 'at_most', target: 0 })).toBe(false)
		expect(countReached(3, { comparison: 'at_least', target: 3 })).toBe(true)
		expect(countReached(2, { comparison: 'at_least', target: 3 })).toBe(false)
	})
})
