import { describe, expect, it } from 'vitest'
import { BEHIND_PACE_FLOOR, deadlineOf, describeGap, paceGap } from '../../lib/behind-pace'

const DAY = 24 * 60 * 60_000
const now = new Date('2027-01-10T12:00:00.000Z')
const start = new Date(now.getTime() - 10 * DAY)
const deadline = new Date(now.getTime() + 10 * DAY)

const gap = (actual: number | null, over: Partial<Parameters<typeof paceGap>[0]> = {}) =>
	paceGap({ start, deadline, goal: 100, actual, now, ...over })

describe('paceGap', () => {
	it('names the gap to the straight line: halfway through, 50 is expected', () => {
		expect(gap(20)).toEqual({ expected: 50, actual: 20, goal: 100, gap: 30 })
	})

	it('is not behind at or above 90% of the line', () => {
		expect(gap(50 * BEHIND_PACE_FLOOR)).toBeNull()
		expect(gap(50)).toBeNull()
		expect(gap(80)).toBeNull()
		expect(gap(44.9)).not.toBeNull()
	})

	it('has no line without a deadline, a goal above 0 or an actual', () => {
		expect(gap(0, { deadline: null })).toBeNull()
		expect(gap(0, { goal: 0 })).toBeNull()
		expect(gap(0, { goal: null })).toBeNull()
		expect(gap(null)).toBeNull()
	})

	it('is silent after the deadline, where a person calls a miss', () => {
		expect(gap(0, { now: new Date(deadline.getTime() + 1) })).toBeNull()
	})

	it('expects nothing yet on the day the target is made', () => {
		expect(gap(0, { start: now })).toBeNull()
	})
})

describe('deadlineOf', () => {
	it('is the end of that day, and null for anything that is not a date', () => {
		expect(deadlineOf('2027-03-31')?.toISOString()).toBe('2027-03-31T23:59:59.999Z')
		expect(deadlineOf('soon')).toBeNull()
		expect(deadlineOf(undefined)).toBeNull()
	})
})

describe('describeGap', () => {
	it('puts the numbers and the deadline in one line', () => {
		const g = gap(20)
		if (!g) throw new Error('expected a gap')
		expect(describeGap('Paying customers', deadline, g)).toBe(
			'Paying customers: 20 of 100, should be about 50 by today, so 30 behind. Deadline 2027-01-20.',
		)
	})
})
