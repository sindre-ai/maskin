import {
	customRangeProblem,
	dayStartIso,
	formatRange,
	periodBoundsIso,
	periodFromSearch,
	periodMatchesUnit,
	periodToSearch,
	resolvePeriod,
	samePeriod,
	validatePeriodSearch,
} from '@/lib/flow-period'
import { describe, expect, it } from 'vitest'

// Thursday 10 Dec 2026, late morning in Copenhagen: the example day in the spec.
const NOW = new Date('2026-12-10T10:30:00Z')

describe('resolvePeriod', () => {
	it.each([
		['today', '2026-12-10', '2026-12-10'],
		['yesterday', '2026-12-09', '2026-12-09'],
		['this_week', '2026-12-07', '2026-12-10'],
		['last_week', '2026-11-30', '2026-12-06'],
		['last_7_days', '2026-12-04', '2026-12-10'],
		['this_month', '2026-12-01', '2026-12-10'],
		['last_month', '2026-11-01', '2026-11-30'],
		['last_30_days', '2026-11-11', '2026-12-10'],
	] as const)('%s runs %s to %s', (id, from, to) => {
		expect(resolvePeriod({ id }, NOW)).toEqual({ from, to })
	})

	it('uses the Copenhagen day, not the UTC day, just after midnight', () => {
		// 23:30 UTC on 9 Dec is 00:30 on 10 Dec in Copenhagen.
		expect(resolvePeriod({ id: 'today' }, new Date('2026-12-09T23:30:00Z'))).toEqual({
			from: '2026-12-10',
			to: '2026-12-10',
		})
	})

	it('runs Monday to Sunday over a year end', () => {
		const sunday = new Date('2027-01-03T12:00:00Z')
		expect(resolvePeriod({ id: 'this_week' }, sunday)).toEqual({
			from: '2026-12-28',
			to: '2027-01-03',
		})
		expect(resolvePeriod({ id: 'last_month' }, new Date('2027-01-05T12:00:00Z'))).toEqual({
			from: '2026-12-01',
			to: '2026-12-31',
		})
	})

	it('takes a valid custom range and refuses the rest', () => {
		expect(resolvePeriod({ id: 'custom', from: '2026-11-16', to: '2026-11-24' }, NOW)).toEqual({
			from: '2026-11-16',
			to: '2026-11-24',
		})
		expect(resolvePeriod({ id: 'custom', from: '2026-11-24', to: '2026-11-16' }, NOW)).toBeNull()
		expect(resolvePeriod({ id: 'custom' }, NOW)).toBeNull()
	})
})

describe('customRangeProblem', () => {
	it('refuses a future day and a range over 366 days', () => {
		expect(customRangeProblem('2026-12-01', '2026-12-11', NOW)).toMatch(/up to today/)
		expect(customRangeProblem('2025-11-01', '2026-12-10', NOW)).toBe('Pick 366 days or fewer.')
		expect(customRangeProblem('2025-12-10', '2026-12-10', NOW)).toBe(null)
		expect(customRangeProblem('2025-12-09', '2026-12-10', NOW)).toBe('Pick 366 days or fewer.')
	})
})

describe('the address', () => {
	it('opens on Last 7 days when nothing, or something broken, is in the address', () => {
		expect(periodFromSearch({}, NOW)).toEqual({ id: 'last_7_days' })
		expect(periodFromSearch({ period: 'next_year' }, NOW)).toEqual({ id: 'last_7_days' })
		expect(
			periodFromSearch({ period: 'custom', from: '2026-12-20', to: '2026-12-21' }, NOW),
		).toEqual({
			id: 'last_7_days',
		})
	})

	it('round-trips a preset and a custom range, and keeps the default out of the address', () => {
		expect(periodFromSearch(periodToSearch({ id: 'last_week' }), NOW)).toEqual({ id: 'last_week' })
		const custom = { id: 'custom', from: '2026-11-16', to: '2026-11-24' } as const
		expect(periodToSearch(custom)).toEqual({
			period: 'custom',
			from: '2026-11-16',
			to: '2026-11-24',
		})
		expect(periodFromSearch(periodToSearch(custom), NOW)).toEqual(custom)
		expect(periodToSearch({ id: 'last_7_days' })).toEqual({})
		expect(validatePeriodSearch({ period: 'last_week', junk: 1 })).toEqual({ period: 'last_week' })
		expect(validatePeriodSearch({ period: 'nope' })).toEqual({})
	})

	it('counts the same choice as no change', () => {
		expect(samePeriod({ id: 'last_week' }, { id: 'last_week' })).toBe(true)
		expect(samePeriod({ id: 'last_week' }, { id: 'this_week' })).toBe(false)
		expect(
			samePeriod(
				{ id: 'custom', from: '2026-11-16', to: '2026-11-24' },
				{ id: 'custom', from: '2026-11-16', to: '2026-11-25' },
			),
		).toBe(false)
	})
})

describe('formatRange', () => {
	it('writes the days the way the spec shows them', () => {
		expect(formatRange({ from: '2026-12-04', to: '2026-12-10' })).toBe('4 to 10 Dec')
		expect(formatRange({ from: '2026-11-30', to: '2026-12-06' })).toBe('30 Nov to 6 Dec')
		expect(formatRange({ from: '2026-12-28', to: '2027-01-03' })).toBe('28 Dec 2026 to 3 Jan 2027')
		expect(formatRange({ from: '2026-12-10', to: '2026-12-10' })).toBe('10 Dec')
	})
})

describe('periodMatchesUnit', () => {
	it('matches a target only to the same span', () => {
		expect(periodMatchesUnit('last_week', 'week')).toBe(true)
		expect(periodMatchesUnit('this_week', 'week')).toBe(true)
		expect(periodMatchesUnit('today', 'week')).toBe(false)
		expect(periodMatchesUnit('last_7_days', 'week')).toBe(false)
		expect(periodMatchesUnit('yesterday', 'day')).toBe(true)
		expect(periodMatchesUnit('last_month', 'month')).toBe(true)
		expect(periodMatchesUnit('custom', 'month')).toBe(false)
	})
})

describe('day bounds in Copenhagen', () => {
	it('starts a winter day at 23:00 UTC the day before, and a summer day at 22:00', () => {
		expect(dayStartIso('2026-12-07')).toBe('2026-12-06T23:00:00.000Z')
		expect(dayStartIso('2026-07-01')).toBe('2026-06-30T22:00:00.000Z')
	})

	it('ends a range at the start of the next day, across a clock change', () => {
		// Clocks went forward on 29 March 2026.
		expect(periodBoundsIso({ from: '2026-03-28', to: '2026-03-29' })).toEqual({
			start: '2026-03-27T23:00:00.000Z',
			endExclusive: '2026-03-29T22:00:00.000Z',
		})
	})
})
