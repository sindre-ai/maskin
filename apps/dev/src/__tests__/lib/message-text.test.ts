import { describe, expect, it } from 'vitest'
import { formatClock, formatDeadline, formatLongDate } from '../../lib/i18n/format'
import { messageLanguage } from '../../lib/i18n/language'
import { daTexts } from '../../lib/i18n/texts.da'
import { enTexts } from '../../lib/i18n/texts.en'
import { t, typeLabel } from '../../lib/i18n/translate'

const slotsOf = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort()

describe('message text catalogue', () => {
	it('has every English key in Danish and nothing extra', () => {
		expect(Object.keys(daTexts).sort()).toEqual(Object.keys(enTexts).sort())
	})

	it('uses the same slots in both languages for every key', () => {
		for (const key of Object.keys(enTexts) as Array<keyof typeof enTexts>) {
			// A plural form may drop {{count}} when the word "one" stands for it ("1 mere ulæst").
			const en = slotsOf(enTexts[key]).filter((s) => s !== 'count')
			const da = slotsOf(daTexts[key]).filter((s) => s !== 'count')
			expect(da, key).toEqual(en)
		}
	})

	it('never uses a long dash in Danish text', () => {
		for (const text of Object.values(daTexts)) {
			expect(text).not.toContain('—')
		}
	})

	it('picks the plural form with the language rule and fills the slots', () => {
		expect(t('en', 'digest.need', { count: 1 })).toBe('1 needs you')
		expect(t('en', 'digest.need', { count: 3 })).toBe('3 need you')
		expect(t('da', 'digest.otherUpdate', { count: 1 })).toBe('1 anden opdatering')
		expect(t('da', 'digest.otherUpdate', { count: 4 })).toBe('4 andre opdateringer')
		expect(t('da', 'notify.betFailed', { title: 'Nyt site' })).toBe('Bet mislykkedes: Nyt site')
	})

	it('leaves an unfilled slot visible instead of printing undefined', () => {
		expect(t('en', 'notify.mentioned')).toBe('{{name}} mentioned you')
	})

	it('labels object types, and capitalises one it has no word for', () => {
		expect(typeLabel('da', 'task')).toBe('Opgave')
		expect(typeLabel('en', 'loop')).toBe('Flow')
		expect(typeLabel('en', 'widget')).toBe('Widget')
		expect(typeLabel('da', null)).toBe('Kort')
	})
})

describe('message language', () => {
	it('uses the saved choice, and English for Device or anything unknown', () => {
		expect(messageLanguage('da')).toBe('da')
		expect(messageLanguage('en')).toBe('en')
		expect(messageLanguage(null)).toBe('en')
		expect(messageLanguage('de')).toBe('en')
		expect(messageLanguage(undefined)).toBe('en')
	})
})

describe('Danish dates and times', () => {
	const at = new Date('2026-10-26T08:00:00Z')

	it('writes the clock on 24 hours, day first, in the person timezone', () => {
		expect(formatClock('en', at, 'Europe/Copenhagen')).toBe('09:00')
		expect(formatClock('da', at, 'Europe/Copenhagen')).toBe('09.00')
		expect(formatClock('da', at, 'Not/AZone')).toBe('08.00')
	})

	it('spells the renewal date with the month name, day first', () => {
		expect(formatLongDate('en', at)).toBe('26 October 2026')
		expect(formatLongDate('da', at)).toBe('26. oktober 2026')
	})

	it('writes the deadline in Danish style and keeps the English one as it was', () => {
		expect(formatDeadline('en', at, null)).toBe('Mon 26 Oct 08:00 UTC')
		expect(formatDeadline('da', at, 'Europe/Copenhagen')).toMatch(/^man\.? 26\.? okt\.? 09\.00/)
	})
})
