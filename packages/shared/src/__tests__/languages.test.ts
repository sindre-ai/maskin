import { describe, expect, it } from 'vitest'
import { languageChoiceSchema, primaryLanguageSubtag, resolveUiLanguage } from '../i18n/languages'

describe('resolveUiLanguage', () => {
	it('uses the saved choice over the device', () => {
		expect(resolveUiLanguage('en', ['da-DK'])).toBe('en')
		expect(resolveUiLanguage('da', ['en-US'])).toBe('da')
	})

	it('follows the device when nothing is saved: Danish gives Danish', () => {
		expect(resolveUiLanguage(null, ['da-DK', 'en-US'])).toBe('da')
		expect(resolveUiLanguage(undefined, ['da'])).toBe('da')
	})

	it('takes the first device language we have text for', () => {
		expect(resolveUiLanguage(null, ['de-DE', 'da-DK'])).toBe('da')
		expect(resolveUiLanguage(null, ['en-GB', 'da-DK'])).toBe('en')
	})

	it('gives English for anything else', () => {
		expect(resolveUiLanguage(null, ['de-DE', 'sv'])).toBe('en')
		expect(resolveUiLanguage(null, [])).toBe('en')
		expect(resolveUiLanguage(null)).toBe('en')
	})
})

describe('primaryLanguageSubtag', () => {
	it('reads the language part of a tag', () => {
		expect(primaryLanguageSubtag('da-DK')).toBe('da')
		expect(primaryLanguageSubtag('da_DK')).toBe('da')
		expect(primaryLanguageSubtag('EN')).toBe('en')
		expect(primaryLanguageSubtag('')).toBeNull()
		expect(primaryLanguageSubtag('-')).toBeNull()
		expect(primaryLanguageSubtag(null)).toBeNull()
	})
})

describe('languageChoiceSchema', () => {
	it('accepts only Danish and English', () => {
		expect(languageChoiceSchema.safeParse('da').success).toBe(true)
		expect(languageChoiceSchema.safeParse('en').success).toBe(true)
		expect(languageChoiceSchema.safeParse('de').success).toBe(false)
		expect(languageChoiceSchema.safeParse('device').success).toBe(false)
	})
})
