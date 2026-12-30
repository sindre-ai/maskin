import { getLanguageChoice, getUiLanguage, setLanguageChoice, uiLocale } from '@/lib/ui-language'
import objectsDa from '@/locales/objects.da.json'
import objectsEn from '@/locales/objects.en.json'
import webDa from '@/locales/web.da.json'
import webEn from '@/locales/web.en.json'
import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
	setLanguageChoice(null)
	vi.restoreAllMocks()
})

describe('ui language', () => {
	it('follows a Danish browser when nothing is saved', () => {
		vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['da-DK', 'en-US'])
		expect(getLanguageChoice()).toBeNull()
		expect(getUiLanguage()).toBe('da')
		expect(uiLocale('en-GB')).toBe('da-DK')
	})

	it('gives English for any other browser, and keeps the locale the call site used', () => {
		vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['de-DE'])
		expect(getUiLanguage()).toBe('en')
		expect(uiLocale('en-GB')).toBe('en-GB')
		expect(uiLocale()).toBeUndefined()
	})

	it('a saved choice wins over the browser and is remembered', () => {
		vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['da-DK'])
		setLanguageChoice('en')
		expect(getUiLanguage()).toBe('en')
		expect(localStorage.getItem('maskin-language')).toBe('en')
		setLanguageChoice(null)
		expect(localStorage.getItem('maskin-language')).toBeNull()
		expect(getUiLanguage()).toBe('da')
	})
})

describe('web wording', () => {
	const slots = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort()

	it('has the same keys and slots in Danish and English', () => {
		const en = webEn as Record<string, string>
		const da = webDa as Record<string, string>
		expect(Object.keys(da).sort()).toEqual(Object.keys(en).sort())
		for (const [key, text] of Object.entries(da)) {
			expect(slots(text), key).toEqual(slots(en[key] ?? ''))
			expect(text.trim(), key).not.toBe('')
		}
	})

	it('has the same keys and slots in the Danish and English object wording', () => {
		const en = objectsEn as Record<string, string>
		const da = objectsDa as Record<string, string>
		expect(Object.keys(da).sort()).toEqual(Object.keys(en).sort())
		for (const [key, text] of Object.entries(da)) {
			expect(slots(text), key).toEqual(slots(en[key] ?? ''))
			expect(text.trim(), key).not.toBe('')
			expect(text, key).not.toMatch(/[\u2013\u2014]/)
		}
	})
})
