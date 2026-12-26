import '../../lib/prospekt'
import { lookupPriceUsdCents } from '@prospekt/api/lookup-billing'
import { creditsCoverALookup, prospectingUsageFrom } from '@prospekt/api/prospecting-usage'
import { describe, expect, it } from 'vitest'

const tier = { lookup_included: 20 }

describe('prospectingUsageFrom', () => {
	it('is null without a tier', () => {
		expect(prospectingUsageFrom(5, undefined)).toBeNull()
		expect(prospectingUsageFrom(5, {})).toBeNull()
		expect(prospectingUsageFrom(5, { lookup_included: 0 })).toBeNull()
	})

	it('gives 0, half and full as whole percents of the included lookups', () => {
		expect(prospectingUsageFrom(0, tier)).toEqual({ percent_used: 0, lookups_wait: false })
		expect(prospectingUsageFrom(10, tier)).toEqual({ percent_used: 50, lookups_wait: false })
		expect(prospectingUsageFrom(20, tier)).toEqual({ percent_used: 100, lookups_wait: true })
	})

	it('rounds down and never shows 100 before the tier is used up', () => {
		expect(prospectingUsageFrom(19, tier)?.percent_used).toBe(95)
		expect(prospectingUsageFrom(299, { lookup_included: 300 })?.percent_used).toBe(99)
	})

	it('never goes above 100', () => {
		expect(prospectingUsageFrom(25, tier)?.percent_used).toBe(100)
	})

	it('does not say lookups wait while credit can pay for one', () => {
		const withCredit = { ...tier, credit_balance_cents: lookupPriceUsdCents() }
		expect(prospectingUsageFrom(20, withCredit)).toEqual({ percent_used: 100, lookups_wait: false })
	})

	it('says lookups wait when the credit is below one lookup', () => {
		const short = { ...tier, credit_balance_cents: lookupPriceUsdCents() - 1 }
		expect(prospectingUsageFrom(20, short)?.lookups_wait).toBe(true)
	})

	it('never returns the included count, only the percent and the stop flag', () => {
		expect(Object.keys(prospectingUsageFrom(10, tier) ?? {}).sort()).toEqual([
			'lookups_wait',
			'percent_used',
		])
	})
})

describe('creditsCoverALookup', () => {
	it('is false when the account is past due or canceled, whatever the balance', () => {
		expect(creditsCoverALookup({ status: 'past_due', credit_balance_cents: 10_000 })).toBe(false)
		expect(creditsCoverALookup({ status: 'canceled', credit_balance_cents: 10_000 })).toBe(false)
	})

	it('is true for an active account with a balance of at least one lookup', () => {
		expect(
			creditsCoverALookup({ status: 'active', credit_balance_cents: lookupPriceUsdCents() }),
		).toBe(true)
		expect(creditsCoverALookup({ credit_balance_cents: lookupPriceUsdCents() })).toBe(true)
		expect(creditsCoverALookup({})).toBe(false)
	})
})
