import '../../lib/prospekt'
import {
	freeAllowanceKey,
	lookupPriceUsdCents,
	normalizeEmailForAllowance,
} from '@prospekt/api/lookup-billing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

describe('normalizeEmailForAllowance', () => {
	it('lowercases and trims', () => {
		expect(normalizeEmailForAllowance('  Ada@Example.COM ')).toBe('ada@example.com')
	})

	it('removes the plus-tag from any domain', () => {
		expect(normalizeEmailForAllowance('ada+news@example.com')).toBe('ada@example.com')
	})

	it('removes dots and treats googlemail as gmail for gmail addresses', () => {
		expect(normalizeEmailForAllowance('A.d.a+x@googlemail.com')).toBe('ada@gmail.com')
		expect(normalizeEmailForAllowance('ada@gmail.com')).toBe('ada@gmail.com')
	})

	it('keeps dots for other domains', () => {
		expect(normalizeEmailForAllowance('a.da@example.com')).toBe('a.da@example.com')
	})

	it('returns null for something that is not an address', () => {
		expect(normalizeEmailForAllowance('nope')).toBeNull()
		expect(normalizeEmailForAllowance('@example.com')).toBeNull()
		expect(normalizeEmailForAllowance('+tag@example.com')).toBeNull()
		expect(normalizeEmailForAllowance('a b@example.com')).toBeNull()
	})
})

describe('freeAllowanceKey', () => {
	const original = process.env.LOOKUP_FREE_KEY_SECRET
	beforeEach(() => {
		process.env.LOOKUP_FREE_KEY_SECRET = 'k'.repeat(40)
	})
	afterEach(() => {
		if (original === undefined) process.env.LOOKUP_FREE_KEY_SECRET = undefined
		else process.env.LOOKUP_FREE_KEY_SECRET = original
	})

	it('gives one key for plus-tagged and dotted gmail addresses of the same person', () => {
		const a = freeAllowanceKey('ada.lovelace@gmail.com')
		expect(a).toMatch(/^[0-9a-f]{64}$/)
		expect(freeAllowanceKey('adalovelace+x@googlemail.com')).toBe(a)
		expect(freeAllowanceKey('ADA.LOVELACE@gmail.com')).toBe(a)
	})

	it('does not contain the email', () => {
		expect(freeAllowanceKey('ada@example.com')).not.toContain('ada')
	})

	it('differs between people', () => {
		expect(freeAllowanceKey('ada@example.com')).not.toBe(freeAllowanceKey('bob@example.com'))
	})

	it('is null without a key of 32 characters or more, so free lookups refuse', () => {
		process.env.LOOKUP_FREE_KEY_SECRET = 'short'
		expect(freeAllowanceKey('ada@example.com')).toBeNull()
		process.env.LOOKUP_FREE_KEY_SECRET = ''
		expect(freeAllowanceKey('ada@example.com')).toBeNull()
	})
})

describe('lookupPriceUsdCents()', () => {
	it('is 2 kr on the fixed reference of 349 DKK = $50', () => {
		expect(lookupPriceUsdCents()).toBe(29)
	})
})
