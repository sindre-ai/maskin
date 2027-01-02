import {
	BATCH_HELD_OVER,
	DAILY_COUNT_CAPS,
	DAILY_SPEND_CAP_KR,
	type ProtectionFacts,
	SHADOW_DECIDE_BY_DAYS,
	allProtectionsOn,
	applyProtections,
	decideByDate,
	directCallOutcome,
	isUseCaseGrantFromFirstCall,
	outsideContentCeiling,
} from '@mandat/api'
import { describe, expect, it } from 'vitest'

const base: ProtectionFacts = {
	tag: 'send',
	rung: 'do',
	stopped: false,
	outsideContent: false,
	starterRung: null,
	countToday: 0,
	items: 1,
}
const ALL_ON = {
	stopped: 'on',
	outside_content: 'on',
	handoff_cap: 'on',
	daily_cap: 'on',
	batch_hold: 'on',
} as const

describe('applyProtections', () => {
	it('leaves a clean call alone', () => {
		const r = applyProtections(base, ALL_ON)
		expect(r.rung).toBe('do')
		expect(r.effects).toEqual([])
	})

	it('never raises a rung', () => {
		const r = applyProtections({ ...base, rung: 'ask', outsideContent: true }, ALL_ON)
		expect(r.rung).toBe('ask')
	})

	it('outside content: send to Check then do, change to Ask, delete and spend refused', () => {
		expect(applyProtections({ ...base, outsideContent: true }, ALL_ON).rung).toBe('check_then_do')
		expect(applyProtections({ ...base, tag: 'change', outsideContent: true }, ALL_ON).rung).toBe(
			'ask',
		)
		expect(applyProtections({ ...base, tag: 'delete', outsideContent: true }, ALL_ON).rung).toBe(
			'off',
		)
		expect(applyProtections({ ...base, tag: 'spend', outsideContent: true }, ALL_ON).rung).toBe(
			'off',
		)
		expect(outsideContentCeiling('read')).toBe('do')
	})

	it('a read is never limited by a ceiling', () => {
		const r = applyProtections(
			{ ...base, tag: 'read', rung: 'read', outsideContent: true, stopped: true },
			ALL_ON,
		)
		expect(r.rung).toBe('read')
		expect(r.effects).toEqual([])
	})

	it('a protection in shadow does not enforce but says it would have', () => {
		const r = applyProtections({ ...base, outsideContent: true }, {})
		expect(r.rung).toBe('do')
		expect(r.shadowed).toEqual(['outside_content'])
		expect(r.enforced).toEqual([])
	})

	it('stop refuses writes, sends, spends and deletes', () => {
		for (const tag of ['send', 'change', 'spend', 'delete'] as const) {
			const r = applyProtections({ ...base, tag, stopped: true }, { stopped: 'on' })
			expect(r.rung).toBe('off')
			expect(r.enforced).toEqual(['stopped'])
		}
	})

	it('handoff cap holds a started session to the starter rung', () => {
		const r = applyProtections({ ...base, starterRung: 'ask' }, ALL_ON)
		expect(r.rung).toBe('ask')
		expect(r.enforced).toEqual(['handoff_cap'])
		// A starter above the session's own rung changes nothing.
		expect(applyProtections({ ...base, rung: 'ask', starterRung: 'do' }, ALL_ON).effects).toEqual(
			[],
		)
	})

	it('daily cap drops the rung to Ask at the cap, and counts a batch as its items', () => {
		const cap = DAILY_COUNT_CAPS.send as number
		expect(applyProtections({ ...base, countToday: cap - 1 }, ALL_ON).rung).toBe('do')
		expect(applyProtections({ ...base, countToday: cap }, ALL_ON).rung).toBe('ask')
		expect(applyProtections({ ...base, countToday: cap - 3, items: 5 }, ALL_ON).rung).toBe('ask')
	})

	it('a grant at Ask is not capped or batch held again', () => {
		const r = applyProtections({ ...base, rung: 'ask', countToday: 999, items: 50 }, ALL_ON)
		expect(r.effects).toEqual([])
	})

	it('a batch over the limit is held as one card', () => {
		const r = applyProtections({ ...base, items: BATCH_HELD_OVER + 1 }, ALL_ON)
		expect(r.rung).toBe('ask')
		expect(r.enforced).toContain('batch_hold')
	})

	it('spend has no count cap here', () => {
		const r = applyProtections({ ...base, tag: 'spend', countToday: 999 }, ALL_ON)
		expect(r.rung).toBe('do')
	})
})

describe('directCallOutcome', () => {
	it('fails closed when there is no check to run', () => {
		expect(directCallOutcome('off')).toBe('refuse')
		expect(directCallOutcome('read')).toBe('refuse')
		expect(directCallOutcome('ask')).toBe('ask')
		expect(directCallOutcome('check_then_do')).toBe('ask')
		expect(directCallOutcome('do_and_tell')).toBe('allow')
		expect(directCallOutcome('do')).toBe('allow')
	})
})

describe('decideByDate', () => {
	it('is 30 days after the start', () => {
		const start = new Date('2026-12-23T00:00:00Z')
		expect(decideByDate(start).toISOString()).toBe('2027-01-22T00:00:00.000Z')
		expect(SHADOW_DECIDE_BY_DAYS).toBe(30)
	})
})

describe('a grant a use case installed', () => {
	const grant = {
		source: 'starting',
		cause: 'use_case:person-only-status',
		setAt: new Date('2026-12-20'),
	}
	const start = new Date('2026-12-01')

	it('is read from the grant row: starting, use-case cause, set after the migration start', () => {
		expect(isUseCaseGrantFromFirstCall(grant, start)).toBe(true)
		expect(isUseCaseGrantFromFirstCall(grant, null)).toBe(true)
		expect(isUseCaseGrantFromFirstCall({ ...grant, setAt: new Date('2026-11-01') }, start)).toBe(
			false,
		)
		expect(isUseCaseGrantFromFirstCall({ ...grant, source: 'person' }, start)).toBe(false)
		expect(isUseCaseGrantFromFirstCall({ ...grant, cause: null }, start)).toBe(false)
		expect(isUseCaseGrantFromFirstCall({ ...grant, cause: 'person_change' }, start)).toBe(false)
	})

	it('is stopped by the outside-content ceiling and a daily cap with every switch off', () => {
		const switchesOff = {}
		const outside = { ...base, outsideContent: true }
		const capped = { ...base, countToday: DAILY_COUNT_CAPS.send ?? 20 }
		// A grant not installed by a use case: the switches govern, nothing is enforced.
		expect(applyProtections(outside, switchesOff).rung).toBe('do')
		expect(applyProtections(capped, switchesOff).rung).toBe('do')
		// A use-case grant: enforced from the first call.
		expect(applyProtections(outside, allProtectionsOn()).rung).toBe('check_then_do')
		expect(applyProtections(capped, allProtectionsOn()).rung).toBe('ask')
	})
})

describe('per-agent daily caps', () => {
	it('a person-picked send cap replaces the default', () => {
		const r = applyProtections({ ...base, caps: { send: 10 }, countToday: 10 }, ALL_ON)
		expect(r.rung).toBe('ask')
		expect(r.enforced).toEqual(['daily_cap'])
		// Under the picked cap, and over the default of 20 only if the pick were higher.
		expect(applyProtections({ ...base, caps: { send: 50 }, countToday: 30 }, ALL_ON).rung).toBe(
			'do',
		)
	})

	it('a send cap of null means no cap', () => {
		expect(applyProtections({ ...base, caps: { send: null }, countToday: 500 }, ALL_ON).rung).toBe(
			'do',
		)
	})

	it('spend past the default cap asks, and a call under it goes on', () => {
		const spend = { ...base, tag: 'spend' as const }
		expect(applyProtections({ ...spend, spendToday: 400, amount: 100 }, ALL_ON).rung).toBe('do')
		const over = applyProtections({ ...spend, spendToday: 400, amount: 101 }, ALL_ON)
		expect(over.rung).toBe('ask')
		expect(over.enforced).toEqual(['daily_cap'])
		expect(DAILY_SPEND_CAP_KR).toBe(500)
	})

	it('a spend cap of null is no cap, a picked one replaces the default', () => {
		const spend = { ...base, tag: 'spend' as const, spendToday: 10_000, amount: 50 }
		expect(applyProtections({ ...spend, caps: { spend: null } }, ALL_ON).rung).toBe('do')
		expect(
			applyProtections({ ...spend, spendToday: 1900, caps: { spend: 2000 } }, ALL_ON).rung,
		).toBe('do')
		expect(
			applyProtections({ ...spend, spendToday: 1990, caps: { spend: 2000 } }, ALL_ON).rung,
		).toBe('ask')
	})

	it('a call with no readable amount never trips the spend cap, and shadow only counts', () => {
		const spend = { ...base, tag: 'spend' as const, spendToday: 500, amount: null }
		expect(applyProtections(spend, ALL_ON).rung).toBe('do')
		const shadow = applyProtections({ ...spend, amount: 10 }, {})
		expect(shadow.rung).toBe('do')
		expect(shadow.shadowed).toEqual(['daily_cap'])
	})
})
