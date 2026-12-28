import type Stripe from 'stripe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readStripeTrial, resetStripeTrialCacheForTests } from '../../lib/stripe-trial'

const TRIAL_END = 1_798_714_320 // 31 Dec 2026 10:52 UTC

function stubStripe(opts: {
	sub: Partial<Stripe.Subscription> | Error
	upcoming?: Partial<Stripe.UpcomingInvoice> | Error
}) {
	const retrieve = vi.fn(async () => {
		if (opts.sub instanceof Error) throw opts.sub
		return opts.sub
	})
	const retrieveUpcoming = vi.fn(async () => {
		if (opts.upcoming instanceof Error) throw opts.upcoming
		return opts.upcoming
	})
	const stripe = {
		subscriptions: { retrieve },
		invoices: { retrieveUpcoming },
	} as unknown as Stripe
	return { stripe, retrieve, retrieveUpcoming }
}

beforeEach(() => {
	resetStripeTrialCacheForTests()
})

describe('readStripeTrial', () => {
	it('returns the end date and the first charge for a trialing subscription', async () => {
		const { stripe, retrieveUpcoming } = stubStripe({
			sub: { status: 'trialing', trial_end: TRIAL_END },
			upcoming: { total: 109_625, total_excluding_tax: 87_700, currency: 'dkk' },
		})

		const trial = await readStripeTrial(stripe, 'sub_1')

		expect(trial).toEqual({
			ends_at: TRIAL_END,
			first_charge: { amount_minor: 109_625, amount_excl_tax_minor: 87_700, currency: 'dkk' },
		})
		expect(retrieveUpcoming).toHaveBeenCalledWith({ subscription: 'sub_1' })
	})

	it('treats a missing excluding-tax total as the same as the total', async () => {
		const { stripe } = stubStripe({
			sub: { status: 'trialing', trial_end: TRIAL_END },
			upcoming: { total: 87_700, currency: 'dkk' },
		})

		const trial = await readStripeTrial(stripe, 'sub_1')

		expect(trial?.first_charge).toEqual({
			amount_minor: 87_700,
			amount_excl_tax_minor: 87_700,
			currency: 'dkk',
		})
	})

	it('returns null for an active subscription and never asks for an invoice', async () => {
		const { stripe, retrieveUpcoming } = stubStripe({
			sub: { status: 'active', trial_end: TRIAL_END },
		})

		expect(await readStripeTrial(stripe, 'sub_1')).toBeNull()
		expect(retrieveUpcoming).not.toHaveBeenCalled()
	})

	it('shows the date without a charge when the trial is set to cancel', async () => {
		const { stripe, retrieveUpcoming } = stubStripe({
			sub: { status: 'trialing', trial_end: TRIAL_END, cancel_at_period_end: true },
		})

		expect(await readStripeTrial(stripe, 'sub_1')).toEqual({
			ends_at: TRIAL_END,
			first_charge: null,
		})
		expect(retrieveUpcoming).not.toHaveBeenCalled()
	})

	it('keeps the date when the upcoming invoice cannot be read', async () => {
		const { stripe } = stubStripe({
			sub: { status: 'trialing', trial_end: TRIAL_END },
			upcoming: new Error('stripe is down'),
		})

		expect(await readStripeTrial(stripe, 'sub_1')).toEqual({
			ends_at: TRIAL_END,
			first_charge: null,
		})
	})

	it('returns null instead of throwing when the subscription cannot be read', async () => {
		const { stripe } = stubStripe({ sub: new Error('no such subscription') })

		expect(await readStripeTrial(stripe, 'sub_1')).toBeNull()
	})

	it('serves a repeat read inside a minute from the cache', async () => {
		const { stripe, retrieve } = stubStripe({
			sub: { status: 'trialing', trial_end: TRIAL_END },
			upcoming: { total: 87_700, currency: 'dkk' },
		})

		await readStripeTrial(stripe, 'sub_1', 1_000)
		await readStripeTrial(stripe, 'sub_1', 1_000 + 59_000)
		expect(retrieve).toHaveBeenCalledTimes(1)

		await readStripeTrial(stripe, 'sub_1', 1_000 + 61_000)
		expect(retrieve).toHaveBeenCalledTimes(2)
	})
})
