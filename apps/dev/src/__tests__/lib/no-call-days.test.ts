import { describe, expect, it } from 'vitest'
import { NO_CALL_DAYS, checkNoCallDays, findNoCallDay } from '../../lib/no-call-days'

describe('findNoCallDay', () => {
	it('covers both ends of the Christmas and new year break', () => {
		expect(findNoCallDay('2026-12-23')).toBeNull()
		expect(findNoCallDay('2026-12-24')).not.toBeNull()
		expect(findNoCallDay('2026-12-31')).not.toBeNull()
		expect(findNoCallDay('2027-01-03')).not.toBeNull()
		expect(findNoCallDay('2027-01-04')).toBeNull()
	})

	it('covers Thursday 25 March 2027 and only that day', () => {
		expect(findNoCallDay('2027-03-24')).toBeNull()
		expect(findNoCallDay('2027-03-25')).not.toBeNull()
		expect(findNoCallDay('2027-03-26')).toBeNull()
	})

	it('matches nothing for a malformed date', () => {
		expect(findNoCallDay('25 Dec 2026')).toBeNull()
		expect(findNoCallDay('')).toBeNull()
	})

	it('has the two seeded rows', () => {
		expect(NO_CALL_DAYS).toHaveLength(2)
	})
})

describe('checkNoCallDays', () => {
	const outside = new Date('2027-01-04T08:00:00Z')

	it('refuses a call task planned inside the break', () => {
		for (const scheduledFor of ['2026-12-24', '2026-12-28', '2027-01-03']) {
			const result = checkNoCallDays({ scheduledFor, now: outside })
			expect(result.ok).toBe(false)
			if (!result.ok) expect(result.date).toBe(scheduledFor)
		}
	})

	it('lets a call task planned outside the list through', () => {
		expect(checkNoCallDays({ scheduledFor: '2027-01-05', now: outside })).toEqual({ ok: true })
		expect(checkNoCallDays({ now: outside })).toEqual({ ok: true })
	})

	it('refuses when the dial itself happens inside the break, whatever the task says', () => {
		const result = checkNoCallDays({
			scheduledFor: '2027-01-05',
			now: new Date('2026-12-24T07:31:00Z'),
		})
		expect(result.ok).toBe(false)
		if (!result.ok) expect(result.date).toBe('2026-12-24')
	})

	it('reads today in Copenhagen, not UTC', () => {
		// 23:30 UTC on 3 Jan is 00:30 on 4 Jan in Copenhagen: the break is over.
		expect(checkNoCallDays({ now: new Date('2027-01-03T23:30:00Z') })).toEqual({ ok: true })
		// 23:30 UTC on 23 Dec is 00:30 on 24 Dec in Copenhagen: the break has started.
		expect(checkNoCallDays({ now: new Date('2026-12-23T23:30:00Z') }).ok).toBe(false)
	})

	it('fails closed when the clock cannot be read', () => {
		expect(checkNoCallDays({ now: new Date('nope') }).ok).toBe(false)
	})
})
