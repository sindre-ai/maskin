import { describe, expect, it } from 'vitest'
import { END_STATE_CHECK_MAX_AGE_MS, parseEndStateCheck } from '../../lib/end-state-check'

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
