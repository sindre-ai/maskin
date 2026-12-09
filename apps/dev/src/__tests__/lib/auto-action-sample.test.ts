import { describe, expect, it } from 'vitest'
import { MONDAY_SAMPLE_SIZE, isDigestMonday, pickMondaySample } from '../../lib/auto-action-sample'

const NOW = new Date('2026-12-07T05:00:00Z') // a Monday
const DAY = 24 * 60 * 60_000
const action = (id: string, agoMs: number) => ({ id, releasedAt: new Date(NOW.getTime() - agoMs) })
const many = (n: number) => Array.from({ length: n }, (_, i) => action(`a-${i}`, (i % 6) * DAY + 1))

describe('isDigestMonday', () => {
	it('reads the weekday in the person timezone', () => {
		expect(isDigestMonday(NOW, 'Europe/Copenhagen')).toBe(true)
		// 23:30 UTC on Sunday is already Monday in Copenhagen but still Sunday in UTC and New York
		const sunNight = new Date('2026-12-06T23:30:00Z')
		expect(isDigestMonday(sunNight, 'Europe/Copenhagen')).toBe(true)
		expect(isDigestMonday(sunNight, null)).toBe(false)
		expect(isDigestMonday(sunNight, 'America/New_York')).toBe(false)
	})

	it('falls back to UTC on an invalid timezone', () => {
		expect(isDigestMonday(NOW, 'Not/AZone')).toBe(true)
	})
})

describe('pickMondaySample', () => {
	it('picks 5 of many', () => {
		expect(pickMondaySample(many(30), { now: NOW, seed: '2026-12-07' })).toHaveLength(
			MONDAY_SAMPLE_SIZE,
		)
	})

	it('picks the same actions for the same seed and other ones for another seed', () => {
		const all = many(30)
		const ids = (seed: string) => pickMondaySample(all, { now: NOW, seed }).map((a) => a.id)
		expect(ids('2026-12-07')).toEqual(ids('2026-12-07'))
		expect(ids('2026-12-07')).not.toEqual(ids('2026-12-14'))
	})

	it('is not shifted by the order the candidates arrive in', () => {
		const all = many(30)
		const a = pickMondaySample(all, { now: NOW, seed: 's' }).map((x) => x.id)
		const b = pickMondaySample([...all].reverse(), { now: NOW, seed: 's' }).map((x) => x.id)
		expect(b).toEqual(a)
	})

	it('returns fewer when fewer were released, and none when none were', () => {
		expect(pickMondaySample(many(3), { now: NOW, seed: 's' })).toHaveLength(3)
		expect(pickMondaySample([], { now: NOW, seed: 's' })).toEqual([])
	})

	it('leaves out actions released more than 7 days ago or after now', () => {
		const picked = pickMondaySample(
			[action('old', 8 * DAY), action('future', -DAY), action('ok', DAY)],
			{ now: NOW, seed: 's' },
		)
		expect(picked.map((a) => a.id)).toEqual(['ok'])
	})
})
