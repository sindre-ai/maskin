import { describe, expect, it } from 'vitest'
import { creditedAmountUsdMinor, normalizeToUsdMinor } from '../../lib/credit-billing'

// Top-ups credit exactly what was paid (the volume bonus was dropped on
// 4 Dec 2026). The fixed FX reference ($50 = 349 DKK = 45 EUR) is still
// load-bearing for the conversion into USD cents.

describe('normalizeToUsdMinor', () => {
	it('is the identity on USD', () => {
		expect(normalizeToUsdMinor(1_000, 'usd')).toBe(1_000)
		expect(normalizeToUsdMinor(0, 'usd')).toBe(0)
	})

	it('converts DKK using the fixed $50 = 349 DKK reference', () => {
		// $50 = 349 DKK → 34900 DKK-minor should normalise to 5000 USD-minor.
		expect(normalizeToUsdMinor(34_900, 'dkk')).toBe(5_000)
	})

	it('converts EUR using the fixed $50 = 45 EUR reference', () => {
		// $50 = 45 EUR → 4500 EUR-minor should normalise to 5000 USD-minor.
		expect(normalizeToUsdMinor(4_500, 'eur')).toBe(5_000)
	})

	it('rejects non-finite / non-positive input', () => {
		expect(normalizeToUsdMinor(0, 'eur')).toBe(0)
		expect(normalizeToUsdMinor(-10, 'usd')).toBe(0)
		expect(normalizeToUsdMinor(Number.NaN, 'usd')).toBe(0)
	})
})

describe('creditedAmountUsdMinor (no bonus)', () => {
	it('credits exactly the USD amount paid, including at and above $250 and $1000', () => {
		expect(creditedAmountUsdMinor(5_000, 'usd')).toBe(5_000)
		expect(creditedAmountUsdMinor(25_000, 'usd')).toBe(25_000)
		expect(creditedAmountUsdMinor(100_000, 'usd')).toBe(100_000)
		expect(creditedAmountUsdMinor(1_000_000, 'usd')).toBe(1_000_000)
	})

	it('credits the plain USD equivalent for DKK, including the 1.999 and 4.999 kr presets', () => {
		expect(creditedAmountUsdMinor(9_900, 'dkk')).toBe(1_418) // 99 kr
		expect(creditedAmountUsdMinor(174_500, 'dkk')).toBe(25_000) // 1.745 kr
		expect(creditedAmountUsdMinor(199_900, 'dkk')).toBe(28_639) // 1.999 kr, no 10% on top
		expect(creditedAmountUsdMinor(499_900, 'dkk')).toBe(71_619) // 4.999 kr, no 10% on top
	})

	it('credits the plain USD equivalent for EUR, including at the old tier boundaries', () => {
		expect(creditedAmountUsdMinor(22_500, 'eur')).toBe(25_000)
		expect(creditedAmountUsdMinor(90_000, 'eur')).toBe(100_000)
	})

	it('credits nothing for non-positive or non-finite amounts', () => {
		expect(creditedAmountUsdMinor(0, 'usd')).toBe(0)
		expect(creditedAmountUsdMinor(Number.NaN, 'dkk')).toBe(0)
	})
})
