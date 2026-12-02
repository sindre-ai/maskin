import { describe, expect, it } from 'vitest'
import { actualReadAt, withActualReadStamp } from '../lib/target-read-date'

const now = new Date('2026-12-02T10:00:00.000Z')

describe('withActualReadStamp', () => {
	it('stamps the read date when the number is saved', () => {
		const out = withActualReadStamp({ source: 'Weekly', target: 10 }, { actual: 4 }, now)
		expect(out).toEqual({
			source: 'Weekly',
			target: 10,
			actual: 4,
			actual_read_at: now.toISOString(),
		})
	})

	it('moves the date when the same number is saved again', () => {
		const out = withActualReadStamp(
			{ actual: 4, actual_read_at: '2026-11-01T00:00:00.000Z' },
			{ actual: 4 },
			now,
		)
		expect(out.actual_read_at).toBe(now.toISOString())
	})

	it('keeps the stored date when the patch has no number', () => {
		const out = withActualReadStamp(
			{ actual: 4, actual_read_at: '2026-11-01T00:00:00.000Z' },
			{ source: 'New text' },
			now,
		)
		expect(out.actual_read_at).toBe('2026-11-01T00:00:00.000Z')
	})

	it('ignores a date sent by the caller', () => {
		const out = withActualReadStamp(null, { actual_read_at: '2020-01-01T00:00:00.000Z' }, now)
		expect(out.actual_read_at).toBeUndefined()
	})
})

describe('actualReadAt', () => {
	it('returns a valid stored date and nothing otherwise', () => {
		expect(actualReadAt({ actual_read_at: '2026-12-02T10:00:00.000Z' })).toBe(
			'2026-12-02T10:00:00.000Z',
		)
		expect(actualReadAt({ actual_read_at: 'nope' })).toBeUndefined()
		expect(actualReadAt({})).toBeUndefined()
		expect(actualReadAt(null)).toBeUndefined()
	})
})
