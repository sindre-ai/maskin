import { describe, expect, it } from 'vitest'
import {
	parseAcceptLanguage,
	readDeviceLanguages,
	withDeviceLanguages,
} from '../../lib/person-language'

describe('parseAcceptLanguage', () => {
	it('lists the languages best first as short codes', () => {
		expect(parseAcceptLanguage('da-DK,da;q=0.9,en-US;q=0.8,en;q=0.7')).toEqual(['da', 'en'])
		expect(parseAcceptLanguage('en;q=0.5,da;q=0.9')).toEqual(['da', 'en'])
	})

	it('gives none for nothing, a star or rubbish', () => {
		expect(parseAcceptLanguage(undefined)).toEqual([])
		expect(parseAcceptLanguage('')).toEqual([])
		expect(parseAcceptLanguage('*')).toEqual([])
		expect(parseAcceptLanguage('12345;q=abc')).toEqual([])
	})

	it('keeps at most five languages', () => {
		expect(parseAcceptLanguage('da,en,de,fr,sv,no,fi')).toHaveLength(5)
	})
})

describe('readDeviceLanguages', () => {
	it('reads a list of codes and drops anything else', () => {
		expect(readDeviceLanguages(['da-DK', 'en', 7, null, '!!'])).toEqual(['da', 'en'])
		expect(readDeviceLanguages('da')).toEqual([])
		expect(readDeviceLanguages(undefined)).toEqual([])
	})
})

describe('withDeviceLanguages', () => {
	it('adds the device languages to a message a person sends', () => {
		expect(withDeviceLanguages({ mentions: ['a'] }, 'da-DK,en;q=0.8', 'human')).toEqual({
			mentions: ['a'],
			device_languages: ['da', 'en'],
		})
		expect(withDeviceLanguages(null, 'da', 'human')).toEqual({ device_languages: ['da'] })
	})

	it('leaves an agent message or a message with no readable header as it was', () => {
		const metadata = { mentions: ['a'] }
		expect(withDeviceLanguages(metadata, 'da', 'agent')).toBe(metadata)
		expect(withDeviceLanguages(metadata, undefined, 'human')).toBe(metadata)
		expect(withDeviceLanguages(null, '*', 'human')).toBeNull()
	})
})
