import { describe, expect, it } from 'vitest'
import { detectReplyLanguage } from '../i18n/reply-language'
import { buildPersonLanguageLine } from '../prompts'

describe('detectReplyLanguage', () => {
	it('calls a Danish reply Danish', () => {
		expect(
			detectReplyLanguage('Jeg har lavet ændringen, og den er klar til at du kan se på den nu.'),
		).toBe('da')
		expect(detectReplyLanguage('Hej! Det er ikke noget problem, vi kan gøre det i dag.')).toBe('da')
	})

	it('calls an English reply English', () => {
		expect(detectReplyLanguage('I made the change and it is ready for you to look at now.')).toBe(
			'en',
		)
	})

	it('ignores links, code and ids', () => {
		expect(
			detectReplyLanguage(
				'Det er klar, og du kan se den her: [titel](https://maskin.io/a/b) `const x = 1`',
			),
		).toBe('da')
	})

	it('says other for short, empty or unrecognised text', () => {
		expect(detectReplyLanguage('ok')).toBe('other')
		expect(detectReplyLanguage('')).toBe('other')
		expect(detectReplyLanguage(null)).toBe('other')
		expect(detectReplyLanguage('Das ist eine Antwort auf Deutsch mit vielen Wörtern darin')).toBe(
			'other',
		)
	})
})

describe('buildPersonLanguageLine', () => {
	it('is firm for a saved choice', () => {
		expect(buildPersonLanguageLine('da', 'saved')).toContain('chosen Danish')
	})

	it('is a default for a device language', () => {
		const line = buildPersonLanguageLine('da', 'device')
		expect(line).toContain('device set to Danish')
		expect(line).toContain('unless they write to you in another language')
	})
})
