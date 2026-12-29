import type Stripe from 'stripe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
	LINKEDIN_IDENTITY_PROVIDER,
	_resetLinkedInUnitPriceCache,
	getLinkedInIdentityUnitPrice,
	resolveLinkedInIdentityAddon,
} from '../../lib/linkedin-addon'
import type { StripeEnv } from '../../lib/stripe'

const DKK_179 = { unit_amount: 17_900, currency: 'dkk' }

describe('resolveLinkedInIdentityAddon', () => {
	it('returns null when no identities are connected', () => {
		expect(
			resolveLinkedInIdentityAddon({ connectedCount: 0, exempt: false, unitPrice: DKK_179 }),
		).toBeNull()
	})

	it('returns null when the connected count is negative (defensive; count() should never do this)', () => {
		expect(
			resolveLinkedInIdentityAddon({ connectedCount: -1, exempt: false, unitPrice: DKK_179 }),
		).toBeNull()
	})

	it('returns a line with count × the Stripe unit price when identities are connected', () => {
		expect(
			resolveLinkedInIdentityAddon({ connectedCount: 1, exempt: false, unitPrice: DKK_179 }),
		).toEqual({
			count: 1,
			unit_price_cents: 17_900,
			currency: 'dkk',
			monthly_total_cents: 17_900,
			trial: null,
		})
		expect(
			resolveLinkedInIdentityAddon({ connectedCount: 4, exempt: false, unitPrice: DKK_179 }),
		).toEqual({
			count: 4,
			unit_price_cents: 17_900,
			currency: 'dkk',
			monthly_total_cents: 71_600,
			trial: null,
		})
	})

	it('keeps the line with no price when the Stripe price could not be read', () => {
		expect(
			resolveLinkedInIdentityAddon({ connectedCount: 2, exempt: false, unitPrice: null }),
		).toEqual({
			count: 2,
			unit_price_cents: null,
			currency: null,
			monthly_total_cents: null,
			trial: null,
		})
	})

	it('carries the add-on subscription trial onto the line', () => {
		const trial = {
			ends_at: 1_798_675_200,
			first_charge: { amount_minor: 17_900, amount_excl_tax_minor: 17_900, currency: 'dkk' },
		}
		expect(
			resolveLinkedInIdentityAddon({
				connectedCount: 1,
				exempt: false,
				unitPrice: DKK_179,
				trial,
			})?.trial,
		).toEqual(trial)
	})

	it('returns null for an enterprise workspace, however many identities are connected', () => {
		// Enterprise workspaces get connected identities free — same entitlement
		// that exempts them from the plan spend cap and credit debiting. There is
		// no line because there is no charge; syncLinkedInAddonQuantity likewise
		// creates no Stripe item for them.
		expect(
			resolveLinkedInIdentityAddon({ connectedCount: 1, exempt: true, unitPrice: DKK_179 }),
		).toBeNull()
		expect(
			resolveLinkedInIdentityAddon({ connectedCount: 9, exempt: true, unitPrice: DKK_179 }),
		).toBeNull()
	})

	it('pins the provider name so drift trips a test rather than a customer', () => {
		// Must match the `provider` value written by Task 2's LinkedIn hosted-wizard
		// callback — the SKU-count query joins on this literal.
		expect(LINKEDIN_IDENTITY_PROVIDER).toBe('linkedin-unipile')
	})
})

describe('getLinkedInIdentityUnitPrice', () => {
	const env = { priceLinkedinIdentity: 'price_linkedin' } as StripeEnv
	const stripeWith = (retrieve: ReturnType<typeof vi.fn>) =>
		({ prices: { retrieve } }) as unknown as Stripe
	const monthly = (over: Record<string, unknown> = {}) => ({
		unit_amount: 17_900,
		currency: 'DKK',
		recurring: { interval: 'month', interval_count: 1 },
		...over,
	})

	beforeEach(() => _resetLinkedInUnitPriceCache())

	it('reads amount and currency from the configured Stripe price', async () => {
		const retrieve = vi.fn().mockResolvedValue(monthly())
		const price = await getLinkedInIdentityUnitPrice({ stripe: stripeWith(retrieve), env })
		expect(price).toEqual({ unit_amount: 17_900, currency: 'dkk' })
		expect(retrieve).toHaveBeenCalledWith('price_linkedin', { timeout: 4_000 })
	})

	it('caches the price, then reads again once the cache has expired', async () => {
		const retrieve = vi.fn().mockResolvedValue(monthly())
		const stripe = stripeWith(retrieve)
		await getLinkedInIdentityUnitPrice({ stripe, env, now: 1_000 })
		await getLinkedInIdentityUnitPrice({ stripe, env, now: 2_000 })
		expect(retrieve).toHaveBeenCalledTimes(1)
		retrieve.mockResolvedValue(monthly({ unit_amount: 9_900 }))
		const later = await getLinkedInIdentityUnitPrice({ stripe, env, now: 1_000 + 11 * 60 * 1000 })
		expect(retrieve).toHaveBeenCalledTimes(2)
		expect(later?.unit_amount).toBe(9_900)
	})

	it('returns null without calling Stripe when no price is configured', async () => {
		const retrieve = vi.fn()
		const price = await getLinkedInIdentityUnitPrice({
			stripe: stripeWith(retrieve),
			env: { priceLinkedinIdentity: null } as StripeEnv,
		})
		expect(price).toBeNull()
		expect(retrieve).not.toHaveBeenCalled()
	})

	it('returns null on a Stripe error and remembers the failure for under a minute', async () => {
		const retrieve = vi.fn().mockRejectedValueOnce(new Error('stripe down'))
		const stripe = stripeWith(retrieve)
		expect(await getLinkedInIdentityUnitPrice({ stripe, env, now: 1_000 })).toBeNull()
		// Within the failure window Stripe is not asked again.
		expect(await getLinkedInIdentityUnitPrice({ stripe, env, now: 20_000 })).toBeNull()
		expect(retrieve).toHaveBeenCalledTimes(1)
		// After the window it reads again and recovers.
		retrieve.mockResolvedValue(monthly())
		expect(await getLinkedInIdentityUnitPrice({ stripe, env, now: 1_000 + 46 * 1000 })).toEqual({
			unit_amount: 17_900,
			currency: 'dkk',
		})
		expect(retrieve).toHaveBeenCalledTimes(2)
	})

	it('gives the Stripe read a short timeout so a slow Stripe cannot hang the page', async () => {
		const retrieve = vi.fn().mockResolvedValue(monthly())
		await getLinkedInIdentityUnitPrice({ stripe: stripeWith(retrieve), env })
		const options = retrieve.mock.calls[0][1] as { timeout: number }
		expect(options.timeout).toBeGreaterThanOrEqual(3_000)
		expect(options.timeout).toBeLessThanOrEqual(5_000)
	})

	it.each([
		['a tiered price with no unit amount', { unit_amount: null }],
		['a yearly price', { recurring: { interval: 'year', interval_count: 1 } }],
		['a one-time price', { recurring: null }],
		['a price billed every 3 months', { recurring: { interval: 'month', interval_count: 3 } }],
	])('returns null for %s, since it cannot be stated as per month', async (_name, over) => {
		const retrieve = vi.fn().mockResolvedValue(monthly(over))
		expect(await getLinkedInIdentityUnitPrice({ stripe: stripeWith(retrieve), env })).toBeNull()
	})
})
