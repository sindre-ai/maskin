import { PLAN_PRICE_DKK, ULTRA_EXTRA_USER_DKK } from '@maskin/shared'
import type Stripe from 'stripe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
	CREDIT_TOPUP_BOUNDS_MINOR,
	CREDIT_TOPUP_METADATA_KIND,
	MASKIN_ARCHIVED_STARTER_349_PRICE_ID,
	createCheckoutSession,
	createCreditCheckoutSession,
	hardCapForPrice,
	isHandledStripeEvent,
	mapSubscriptionStatus,
	planForPriceId,
	planFromSubscription,
	priceIdsFromSubscription,
	readStripeEnv,
	resetStripeClientForTests,
	resetStripeLookupKeyCacheForTests,
	resolveSeatPriceIds,
	resolveWorkspaceIdFromEvent,
	seatPriceLines,
	seatsForSubscription,
	vatCheckoutSessionParams,
} from '../../lib/stripe'

const VALID_ENV = {
	STRIPE_SECRET_KEY: 'sk_test_x',
	STRIPE_WEBHOOK_SECRET: 'whsec_x',
	STRIPE_PRICE_PRO: 'price_pro',
	STRIPE_PRICE_TEAM: 'price_team',
	STRIPE_PRICE_STARTER_DKK: 'price_starter_dkk',
	STRIPE_PRICE_PRO_DKK: 'price_pro_dkk',
	STRIPE_PRICE_TEAM_DKK: 'price_team_dkk',
	STRIPE_PRICE_ULTRA_DKK: 'price_ultra_dkk',
	STRIPE_PRICE_STARTER_SEAT_DKK: 'price_starter_seat',
	STRIPE_PRICE_STANDARD_SEAT_DKK: 'price_standard_seat',
	STRIPE_PRICE_PRO_SEAT_DKK: 'price_pro_seat',
	STRIPE_PRICE_ULTRA_BASE_DKK: 'price_ultra_base',
	STRIPE_PRICE_ULTRA_SEAT_DKK: 'price_ultra_seat',
	STRIPE_PRICE_CREDITS_CUSTOM: 'price_credits_custom_test',
}

beforeEach(() => {
	resetStripeClientForTests()
	resetStripeLookupKeyCacheForTests()
})

afterEach(() => {
	vi.restoreAllMocks()
})

describe('readStripeEnv', () => {
	it('parses a valid env block', () => {
		const env = readStripeEnv(VALID_ENV)
		expect(env.pricePro).toBe('price_pro')
		expect(env.priceCreditsCustom).toBe('price_credits_custom_test')
		expect(env.priceDkk).toEqual({
			starter: 'price_starter_dkk',
			standard: null,
			pro: 'price_pro_dkk',
			team: 'price_team_dkk',
			ultra: 'price_ultra_dkk',
		})
		expect(env.priceSeat).toEqual({
			starter: 'price_starter_seat',
			standard: 'price_standard_seat',
			pro: 'price_pro_seat',
			ultraBase: 'price_ultra_base',
			ultraSeat: 'price_ultra_seat',
		})
	})

	it('leaves a kroner price null when its var is unset, and still boots', () => {
		const { STRIPE_PRICE_ULTRA_DKK: _omit, ...missing } = VALID_ENV
		expect(readStripeEnv(missing).priceDkk.ultra).toBeNull()
	})

	it('throws when a required var is missing', () => {
		const { STRIPE_PRICE_TEAM: _omit, ...missing } = VALID_ENV
		expect(() => readStripeEnv(missing)).toThrow(/STRIPE_PRICE_TEAM/)
	})

	it('does not throw when STRIPE_PRICE_CREDITS_CUSTOM is missing — priceCreditsCustom is null', () => {
		const { STRIPE_PRICE_CREDITS_CUSTOM: _omit, ...missing } = VALID_ENV
		const env = readStripeEnv(missing)
		expect(env.priceCreditsCustom).toBeNull()
		expect(env.pricePro).toBe('price_pro')
	})

	it('treats an empty STRIPE_PRICE_CREDITS_CUSTOM as unset', () => {
		expect(
			readStripeEnv({ ...VALID_ENV, STRIPE_PRICE_CREDITS_CUSTOM: '' }).priceCreditsCustom,
		).toBe(null)
	})

	it('does not require the Pro or Team cap env vars', () => {
		expect(() => readStripeEnv(VALID_ENV)).not.toThrow()
	})

	it('ignores the cap env vars: the caps come from code', () => {
		// Regression: a stale prod MASKIN_PRO_HARD_CAP_USD_CENTS of 2000 pinned
		// paying Pro workspaces at $20.
		for (const stale of ['2000', 'abc', '0']) {
			const env = readStripeEnv({
				...VALID_ENV,
				MASKIN_PRO_HARD_CAP_USD_CENTS: stale,
				MASKIN_TEAM_HARD_CAP_USD_CENTS: stale,
			})
			expect(hardCapForPrice('pro', 'price_pro_dkk', env)).toBe(5_886)
		}
	})
})

describe('seatPriceLines / planForPriceId / hardCapForPrice', () => {
	const env = readStripeEnv(VALID_ENV)

	it('builds one seat-price line for Starter, Standard and Pro', () => {
		expect(seatPriceLines('starter', 1, env)).toEqual([
			{ price: 'price_starter_seat', quantity: 1 },
		])
		expect(seatPriceLines('starter', 3, env)).toEqual([
			{ price: 'price_starter_seat', quantity: 3 },
		])
		expect(seatPriceLines('standard', 3, env)).toEqual([
			{ price: 'price_standard_seat', quantity: 3 },
		])
		expect(seatPriceLines('pro', 3, env)).toEqual([{ price: 'price_pro_seat', quantity: 3 }])
	})

	it('builds an Ultra base line for three included users, plus extra users beyond three', () => {
		// Base covers three users, so 1 to 3 seats bill the base line only.
		expect(seatPriceLines('ultra', 1, env)).toEqual([{ price: 'price_ultra_base', quantity: 1 }])
		expect(seatPriceLines('ultra', 3, env)).toEqual([{ price: 'price_ultra_base', quantity: 1 }])
		// Five seats bill the base plus two extra users.
		expect(seatPriceLines('ultra', 5, env)).toEqual([
			{ price: 'price_ultra_base', quantity: 1 },
			{ price: 'price_ultra_seat', quantity: 2 },
		])
	})

	it('throws a clear error when a needed seat price is not configured', () => {
		const { STRIPE_PRICE_ULTRA_BASE_DKK: _omit, ...missing } = VALID_ENV
		expect(() => seatPriceLines('ultra', 1, readStripeEnv(missing))).toThrow(
			/STRIPE_PRICE_ULTRA_BASE_DKK is not configured/,
		)
		const { STRIPE_PRICE_PRO_SEAT_DKK: _omitPro, ...noPro } = VALID_ENV
		expect(() => seatPriceLines('pro', 1, readStripeEnv(noPro))).toThrow(
			/STRIPE_PRICE_PRO_SEAT_DKK is not configured/,
		)
	})

	it('maps the per-seat prices, the old kroner prices and the two old dollar prices to a plan', () => {
		expect(planForPriceId('price_starter_seat', env)).toBe('starter')
		expect(planForPriceId('price_standard_seat', env)).toBe('standard')
		expect(planForPriceId('price_pro_seat', env)).toBe('pro')
		expect(planForPriceId('price_ultra_base', env)).toBe('ultra')
		expect(planForPriceId('price_ultra_seat', env)).toBe('ultra')
		expect(planForPriceId('price_starter_dkk', env)).toBe('starter')
		expect(planForPriceId('price_pro_dkk', env)).toBe('pro')
		expect(planForPriceId('price_team_dkk', env)).toBe('team')
		expect(planForPriceId('price_ultra_dkk', env)).toBe('ultra')
		expect(planForPriceId('price_pro', env)).toBe('pro')
		expect(planForPriceId('price_team', env)).toBe('team')
		// The one live trial subscription still sits on the archived Starter 349
		// price; it must read as Standard, not Starter.
		expect(planForPriceId(MASKIN_ARCHIVED_STARTER_349_PRICE_ID, env)).toBe('standard')
	})

	it('returns null for an unknown price id', () => {
		expect(planForPriceId('price_unknown', env)).toBeNull()
	})

	it('stores the kroner-derived cap for a kroner price', () => {
		expect(hardCapForPrice('starter', 'price_starter_dkk', env)).toBe(529)
		expect(hardCapForPrice('standard', 'price_standard_seat', env)).toBe(1_043)
		expect(hardCapForPrice('standard', MASKIN_ARCHIVED_STARTER_349_PRICE_ID, env)).toBe(1_043)
		expect(hardCapForPrice('pro', 'price_pro_dkk', env)).toBe(5_886)
		expect(hardCapForPrice('team', 'price_team_dkk', env)).toBe(1_571)
		expect(hardCapForPrice('ultra', 'price_ultra_dkk', env)).toBe(14_800)
	})

	it('keeps the old dollar cap while a subscription is on an old dollar price', () => {
		expect(hardCapForPrice('pro', 'price_pro', env)).toBe(4_900)
		expect(hardCapForPrice('team', 'price_team', env)).toBe(20_000)
	})
})

describe('resolveSeatPriceIds (lookup keys)', () => {
	const list = vi.fn()
	const stripeWithPrices = { prices: { list } } as unknown as Stripe
	const envWithLookupKey = readStripeEnv({
		...VALID_ENV,
		STRIPE_PRICE_PRO_SEAT_DKK: 'maskin_pro_995_user_monthly_dkk',
	})

	it('passes a price id through untouched without calling Stripe', async () => {
		list.mockClear()
		const env = readStripeEnv(VALID_ENV)
		const resolved = await resolveSeatPriceIds(stripeWithPrices, env)
		expect(resolved.priceSeat).toEqual(env.priceSeat)
		expect(list).not.toHaveBeenCalled()
	})

	it('resolves a lookup key to the price id the client returns', async () => {
		list.mockResolvedValue({ data: [{ id: 'price_resolved_pro' }] })
		const resolved = await resolveSeatPriceIds(stripeWithPrices, envWithLookupKey)
		expect(resolved.priceSeat.pro).toBe('price_resolved_pro')
		expect(list).toHaveBeenCalledWith({
			lookup_keys: ['maskin_pro_995_user_monthly_dkk'],
			limit: 1,
		})
	})

	it('caches the resolution across calls', async () => {
		list.mockClear()
		list.mockResolvedValue({ data: [{ id: 'price_resolved_pro' }] })
		const first = await resolveSeatPriceIds(stripeWithPrices, envWithLookupKey)
		const second = await resolveSeatPriceIds(stripeWithPrices, envWithLookupKey)
		expect(first.priceSeat.pro).toBe('price_resolved_pro')
		expect(second.priceSeat.pro).toBe('price_resolved_pro')
		expect(list).toHaveBeenCalledTimes(1)
	})

	it('fails loudly with the env var and key when a lookup key does not resolve', async () => {
		list.mockResolvedValue({ data: [] })
		await expect(resolveSeatPriceIds(stripeWithPrices, envWithLookupKey)).rejects.toThrow(
			/STRIPE_PRICE_PRO_SEAT_DKK.*maskin_pro_995_user_monthly_dkk/,
		)
	})

	it('retries a lookup key after a transient Stripe error instead of caching the failure', async () => {
		list.mockClear()
		list.mockRejectedValueOnce(new Error('Stripe 500'))
		await expect(resolveSeatPriceIds(stripeWithPrices, envWithLookupKey)).rejects.toThrow(
			'Stripe 500',
		)
		list.mockResolvedValue({ data: [{ id: 'price_resolved_pro' }] })
		const resolved = await resolveSeatPriceIds(stripeWithPrices, envWithLookupKey)
		expect(resolved.priceSeat.pro).toBe('price_resolved_pro')
		expect(list).toHaveBeenCalledTimes(2)
	})

	it('maps a subscription on a resolved lookup-key price to its plan and seats', async () => {
		list.mockResolvedValue({ data: [{ id: 'price_resolved_pro' }] })
		const resolved = await resolveSeatPriceIds(stripeWithPrices, envWithLookupKey)
		expect(planForPriceId('price_resolved_pro', resolved)).toBe('pro')
		const sub = {
			items: { data: [{ price: { id: 'price_resolved_pro' }, quantity: 2 }] },
		} as unknown as Stripe.Subscription
		expect(planFromSubscription(sub, resolved)).toEqual({
			plan: 'pro',
			priceId: 'price_resolved_pro',
		})
		expect(seatsForSubscription(sub, resolved)).toBe(2)
	})
})

describe('isHandledStripeEvent', () => {
	it('accepts every event the front door needs to admit', () => {
		const accepted = [
			'checkout.session.completed',
			'customer.subscription.created',
			'customer.subscription.updated',
			'customer.subscription.deleted',
			'invoice.paid',
			'invoice.payment_failed',
			// VAT bet (parent a9e19ca4) — Task 1 pre-merges the four event types
			// into HANDLED_EVENTS so Task 2's applyEvent branches can be added
			// without a front-door regression. CTO deliverability fix #1.
			'customer.tax_id.created',
			'customer.tax_id.updated',
			'customer.tax_id.deleted',
			'charge.dispute.created',
		]
		for (const t of accepted) expect(isHandledStripeEvent(t)).toBe(true)
	})

	it('rejects events outside the allowlist', () => {
		expect(isHandledStripeEvent('charge.succeeded')).toBe(false)
		expect(isHandledStripeEvent('customer.created')).toBe(false)
	})
})

describe('vatCheckoutSessionParams (Delta 1)', () => {
	it('returns automatic_tax, tax_id_collection, billing_address_collection, customer_update when a customer is attached', () => {
		const params = vatCheckoutSessionParams({ hasCustomer: true })
		expect(params.automatic_tax).toEqual({ enabled: true })
		expect(params.tax_id_collection).toEqual({ enabled: true, required: 'never' })
		expect(params.billing_address_collection).toBe('required')
		expect(params.customer_update).toEqual({ address: 'auto', name: 'auto' })
	})

	it('omits customer_update for a first-time buyer with no existing Stripe customer', () => {
		// Stripe rejects Checkout with "customer_update can only be used with
		// customer." when customer_update is set without an attached Customer,
		// which kills every first-time paid signup. The other three flags stay
		// on — Stripe still collects the billing address, applies Stripe Tax,
		// and mints the Customer with that address automatically.
		const params = vatCheckoutSessionParams({ hasCustomer: false })
		expect(params.automatic_tax).toEqual({ enabled: true })
		expect(params.tax_id_collection).toEqual({ enabled: true, required: 'never' })
		expect(params.billing_address_collection).toBe('required')
		expect(params.customer_update).toBeUndefined()
	})
})

describe('mapSubscriptionStatus', () => {
	it.each([
		['active', 'active'],
		['trialing', 'active'],
		['past_due', 'past_due'],
		['unpaid', 'past_due'],
		['canceled', 'canceled'],
		['incomplete_expired', 'canceled'],
		['incomplete', 'incomplete'],
		['paused', 'incomplete'],
	] as const)('maps stripe status %s → %s', (stripeStatus, expected) => {
		expect(mapSubscriptionStatus(stripeStatus as Stripe.Subscription.Status)).toBe(expected)
	})
})

describe('resolveWorkspaceIdFromEvent', () => {
	it('reads client_reference_id off a checkout.session.completed', () => {
		const event = {
			type: 'checkout.session.completed',
			data: { object: { client_reference_id: 'ws-1', metadata: null } },
		} as unknown as Stripe.Event
		expect(resolveWorkspaceIdFromEvent(event)).toBe('ws-1')
	})

	it('falls back to metadata.workspace_id on subscription events', () => {
		const event = {
			type: 'customer.subscription.updated',
			data: { object: { metadata: { workspace_id: 'ws-2' } } },
		} as unknown as Stripe.Event
		expect(resolveWorkspaceIdFromEvent(event)).toBe('ws-2')
	})

	it('returns null when no link is present', () => {
		const event = {
			type: 'invoice.paid',
			data: { object: { metadata: null } },
		} as unknown as Stripe.Event
		expect(resolveWorkspaceIdFromEvent(event)).toBeNull()
	})
})

describe('priceIdsFromSubscription / planFromSubscription', () => {
	const env = readStripeEnv({ ...VALID_ENV, STRIPE_PRICE_LINKEDIN_IDENTITY: 'price_linkedin' })
	const subWith = (...ids: string[]) =>
		({
			items: { data: ids.map((id) => ({ price: { id } })) },
		}) as unknown as Stripe.Subscription

	it('lists every item price id in order', () => {
		expect(priceIdsFromSubscription(subWith('price_a', 'price_b'))).toEqual(['price_a', 'price_b'])
	})

	it('returns an empty list when items are empty', () => {
		expect(priceIdsFromSubscription(subWith())).toEqual([])
	})

	it('finds the plan on the first item', () => {
		expect(planFromSubscription(subWith('price_pro_dkk'), env)).toEqual({
			plan: 'pro',
			priceId: 'price_pro_dkk',
		})
	})

	it('finds the plan when the add-on item comes first', () => {
		expect(planFromSubscription(subWith('price_linkedin', 'price_team_dkk'), env)).toEqual({
			plan: 'team',
			priceId: 'price_team_dkk',
		})
	})

	it('returns null when no item carries a known plan price', () => {
		expect(planFromSubscription(subWith('price_linkedin', 'price_unknown'), env)).toBeNull()
		expect(planFromSubscription(subWith(), env)).toBeNull()
	})
})

describe('seatsForSubscription', () => {
	const env = readStripeEnv(VALID_ENV)
	const subWith = (...items: Array<{ id: string; quantity: number }>) =>
		({
			items: { data: items.map(({ id, quantity }) => ({ price: { id }, quantity })) },
		}) as unknown as Stripe.Subscription

	it('reads Starter, Standard and Pro seat quantity from their one line', () => {
		expect(seatsForSubscription(subWith({ id: 'price_starter_seat', quantity: 4 }), env)).toBe(4)
		expect(seatsForSubscription(subWith({ id: 'price_standard_seat', quantity: 2 }), env)).toBe(2)
		expect(seatsForSubscription(subWith({ id: 'price_pro_seat', quantity: 2 }), env)).toBe(2)
	})

	it('counts Ultra base as three users plus extra users, and ignores the add-on item', () => {
		// Base line (quantity 1) covers three users; two extra-user units add two people.
		expect(
			seatsForSubscription(
				subWith(
					{ id: 'price_linkedin', quantity: 3 },
					{ id: 'price_ultra_base', quantity: 1 },
					{ id: 'price_ultra_seat', quantity: 2 },
				),
				env,
			),
		).toBe(5)
		expect(seatsForSubscription(subWith({ id: 'price_ultra_base', quantity: 1 }), env)).toBe(3)
	})

	it('counts the archived Starter 349 price as Standard seats', () => {
		// The live trial subscription has two seats plus the LinkedIn add-on.
		expect(
			seatsForSubscription(
				subWith(
					{ id: 'price_linkedin', quantity: 1 },
					{ id: MASKIN_ARCHIVED_STARTER_349_PRICE_ID, quantity: 2 },
				),
				env,
			),
		).toBe(2)
	})

	it('returns null for a legacy USD or old DKK price, so no seats are written', () => {
		expect(seatsForSubscription(subWith({ id: 'price_pro', quantity: 1 }), env)).toBeNull()
		expect(seatsForSubscription(subWith({ id: 'price_team_dkk', quantity: 1 }), env)).toBeNull()
		expect(seatsForSubscription(subWith({ id: 'price_unknown', quantity: 1 }), env)).toBeNull()
	})
})

describe('createCheckoutSession', () => {
	const env = readStripeEnv(VALID_ENV)

	it('builds subscription-mode params with the workspace as client_reference_id', async () => {
		const create = vi
			.fn()
			.mockResolvedValue({ id: 'cs_1', url: 'https://stripe.test/checkout/cs_1' })
		const stripe = { checkout: { sessions: { create } } } as unknown as Stripe
		const session = await createCheckoutSession(
			stripe,
			{
				workspaceId: 'ws-1',
				plan: 'pro',
				seatCount: 1,
				successUrl: 'https://app.test/success',
				cancelUrl: 'https://app.test/cancel',
			},
			env,
		)
		expect(session.id).toBe('cs_1')
		expect(create).toHaveBeenCalledTimes(1)
		const params = create.mock.calls[0][0] as Stripe.Checkout.SessionCreateParams
		expect(params.mode).toBe('subscription')
		expect(params.client_reference_id).toBe('ws-1')
		expect(params.metadata?.workspace_id).toBe('ws-1')
		expect(params.metadata?.seats).toBe('1')
		expect(params.subscription_data?.metadata?.seats).toBe('1')
		expect(params.line_items).toEqual([{ price: 'price_pro_seat', quantity: 1 }])
	})

	it('resolves a lookup key in the seat env before building the line item', async () => {
		const create = vi
			.fn()
			.mockResolvedValue({ id: 'cs_lookup', url: 'https://stripe.test/cs_lookup' })
		const list = vi.fn().mockResolvedValue({ data: [{ id: 'price_resolved_pro' }] })
		const stripe = {
			checkout: { sessions: { create } },
			prices: { list },
		} as unknown as Stripe
		const lookupEnv = readStripeEnv({
			...VALID_ENV,
			STRIPE_PRICE_PRO_SEAT_DKK: 'maskin_pro_995_user_monthly_dkk',
		})
		await createCheckoutSession(
			stripe,
			{
				workspaceId: 'ws-1',
				plan: 'pro',
				seatCount: 2,
				successUrl: 'https://app.test/success',
				cancelUrl: 'https://app.test/cancel',
			},
			lookupEnv,
		)
		expect(list).toHaveBeenCalledWith({
			lookup_keys: ['maskin_pro_995_user_monthly_dkk'],
			limit: 1,
		})
		const params = create.mock.calls[0][0] as Stripe.Checkout.SessionCreateParams
		expect(params.line_items).toEqual([{ price: 'price_resolved_pro', quantity: 2 }])
	})

	it('reuses an existing Stripe customer when one is supplied', async () => {
		const create = vi.fn().mockResolvedValue({ id: 'cs_2', url: 'https://stripe.test/cs_2' })
		const stripe = { checkout: { sessions: { create } } } as unknown as Stripe
		await createCheckoutSession(
			stripe,
			{
				workspaceId: 'ws-1',
				plan: 'ultra',
				seatCount: 1,
				successUrl: 'https://app.test/success',
				cancelUrl: 'https://app.test/cancel',
				existingCustomerId: 'cus_existing',
			},
			env,
		)
		const params = create.mock.calls[0][0] as Stripe.Checkout.SessionCreateParams
		expect(params.customer).toBe('cus_existing')
		expect(params.customer_creation).toBeUndefined()
	})

	// The acceptance criterion: each plan bills the right amount for 1 and 3
	// seats. Stripe computes the total from the line items, so the test sums
	// the line items against the same kroner prices checkout sells.
	const UNIT_DKK: Record<string, number> = {
		price_starter_seat: PLAN_PRICE_DKK.starter,
		price_standard_seat: PLAN_PRICE_DKK.standard,
		price_pro_seat: PLAN_PRICE_DKK.pro,
		price_ultra_base: PLAN_PRICE_DKK.ultra,
		price_ultra_seat: ULTRA_EXTRA_USER_DKK,
	}
	const totalDkk = (lines: Stripe.Checkout.SessionCreateParams.LineItem[]) =>
		lines.reduce((sum, line) => sum + (UNIT_DKK[String(line.price)] ?? 0) * (line.quantity ?? 1), 0)

	it.each([
		['starter', 1, 179],
		['starter', 3, 537],
		['standard', 1, 349],
		['standard', 3, 1047],
		['pro', 1, 995],
		['pro', 3, 2985],
		['ultra', 1, 4995],
		['ultra', 3, 4995],
		['ultra', 5, 7585],
	] as const)('%s at %i seats bills %i kr', async (plan, seats, expected) => {
		const create = vi.fn().mockResolvedValue({ id: 'cs_x', url: 'https://stripe.test/cs_x' })
		const stripe = { checkout: { sessions: { create } } } as unknown as Stripe
		await createCheckoutSession(
			stripe,
			{
				workspaceId: 'ws-1',
				plan,
				seatCount: seats,
				successUrl: 'https://app.test/success',
				cancelUrl: 'https://app.test/cancel',
			},
			env,
		)
		const params = create.mock.calls[0]?.[0] as Stripe.Checkout.SessionCreateParams
		expect(totalDkk(params.line_items ?? [])).toBe(expected)
		expect(params.metadata?.seats).toBe(String(seats))
	})
})

describe('createCreditCheckoutSession', () => {
	it('builds a one-time payment-mode session on the maskin_credits_custom Price with Stripe Tax attached', async () => {
		const create = vi
			.fn()
			.mockResolvedValue({ id: 'cs_credit_1', url: 'https://stripe.test/checkout/cs_credit_1' })
		const pricesRetrieve = vi.fn().mockResolvedValue({
			id: 'price_credits_custom_test',
			product: 'prod_maskin_credits_custom',
		})
		const stripe = {
			checkout: { sessions: { create } },
			prices: { retrieve: pricesRetrieve },
		} as unknown as Stripe
		const env = readStripeEnv(VALID_ENV)
		const session = await createCreditCheckoutSession(
			stripe,
			{
				workspaceId: 'ws-1',
				amountMinor: 2_500,
				successUrl: 'https://app.test/success',
				cancelUrl: 'https://app.test/cancel',
				existingCustomerId: 'cus_existing',
			},
			env,
		)
		expect(session.id).toBe('cs_credit_1')
		expect(create).toHaveBeenCalledTimes(1)
		expect(pricesRetrieve).toHaveBeenCalledWith('price_credits_custom_test')
		const params = create.mock.calls[0]?.[0] as Stripe.Checkout.SessionCreateParams
		expect(params.mode).toBe('payment')
		expect(params.customer).toBe('cus_existing')
		expect(params.client_reference_id).toBe('ws-1')
		expect(params.metadata?.kind).toBe(CREDIT_TOPUP_METADATA_KIND)
		expect(params.metadata?.amount_usd_cents).toBe('2500')
		const lineItem = params.line_items?.[0] as Stripe.Checkout.SessionCreateParams.LineItem
		expect(lineItem.quantity).toBe(1)
		expect(lineItem.price_data?.unit_amount).toBe(2_500)
		expect(lineItem.price_data?.currency).toBe('usd')
		expect(lineItem.price_data?.product).toBe('prod_maskin_credits_custom')
		expect(lineItem.price_data?.tax_behavior).toBe('exclusive')
		// Stripe Tax is unconditional — every checkout emits the Delta 1 payload.
		expect(params.automatic_tax).toEqual({ enabled: true })
		expect(params.tax_id_collection).toEqual({ enabled: true, required: 'never' })
		expect(params.invoice_creation).toEqual({ enabled: true })
	})

	it('throws without calling Stripe when the top-up price env is unset', async () => {
		const create = vi.fn()
		const pricesRetrieve = vi.fn()
		const stripe = {
			checkout: { sessions: { create } },
			prices: { retrieve: pricesRetrieve },
		} as unknown as Stripe
		const { STRIPE_PRICE_CREDITS_CUSTOM: _omit, ...missing } = VALID_ENV
		await expect(
			createCreditCheckoutSession(
				stripe,
				{
					workspaceId: 'ws-1',
					amountMinor: 2_500,
					successUrl: 'https://app.test/success',
					cancelUrl: 'https://app.test/cancel',
				},
				readStripeEnv(missing),
			),
		).rejects.toThrow(/STRIPE_PRICE_USAGE_CREDITS/)
		expect(pricesRetrieve).not.toHaveBeenCalled()
		expect(create).not.toHaveBeenCalled()
	})
})

describe('Delta 1 — Stripe Tax params attached', () => {
	it('createCheckoutSession attaches Delta 1 flags on subscription mode; first-time buyer omits customer_update', async () => {
		const env = readStripeEnv(VALID_ENV)
		const create = vi
			.fn()
			.mockResolvedValue({ id: 'cs_sub_vat', url: 'https://stripe.test/cs_sub_vat' })
		const stripe = { checkout: { sessions: { create } } } as unknown as Stripe
		await createCheckoutSession(
			stripe,
			{
				workspaceId: 'ws-vat',
				plan: 'pro',
				seatCount: 1,
				successUrl: 'https://app.test/success',
				cancelUrl: 'https://app.test/cancel',
			},
			env,
		)
		const params = create.mock.calls[0]?.[0] as Stripe.Checkout.SessionCreateParams
		expect(params.automatic_tax).toEqual({ enabled: true })
		expect(params.tax_id_collection).toEqual({ enabled: true, required: 'never' })
		expect(params.billing_address_collection).toBe('required')
		// No existingCustomerId → Stripe mints the Customer during Checkout,
		// so customer_update must be omitted or Stripe rejects the session.
		expect(params.customer).toBeUndefined()
		expect(params.customer_update).toBeUndefined()
		// invoice_creation ONLY on payment mode, so subscription mode does not
		// get it here. Stripe Billing auto-invoices subscription sessions.
		expect((params as { invoice_creation?: unknown }).invoice_creation).toBeUndefined()
	})

	it('createCheckoutSession attaches customer_update when a returning customer is passed', async () => {
		const env = readStripeEnv(VALID_ENV)
		const create = vi
			.fn()
			.mockResolvedValue({ id: 'cs_sub_vat_ret', url: 'https://stripe.test/cs_sub_vat_ret' })
		const stripe = { checkout: { sessions: { create } } } as unknown as Stripe
		await createCheckoutSession(
			stripe,
			{
				workspaceId: 'ws-vat',
				plan: 'pro',
				seatCount: 1,
				successUrl: 'https://app.test/success',
				cancelUrl: 'https://app.test/cancel',
				existingCustomerId: 'cus_existing',
			},
			env,
		)
		const params = create.mock.calls[0]?.[0] as Stripe.Checkout.SessionCreateParams
		expect(params.customer).toBe('cus_existing')
		expect(params.customer_update).toEqual({ address: 'auto', name: 'auto' })
	})

	it('createCreditCheckoutSession swaps to maskin_credits_custom Price + adds invoice_creation', async () => {
		const create = vi
			.fn()
			.mockResolvedValue({ id: 'cs_credit_vat', url: 'https://stripe.test/cs_credit_vat' })
		const pricesRetrieve = vi.fn().mockResolvedValue({
			id: 'price_credits_custom_test',
			product: 'prod_maskin_credits_custom',
		})
		const stripe = {
			checkout: { sessions: { create } },
			prices: { retrieve: pricesRetrieve },
		} as unknown as Stripe

		const env = readStripeEnv(VALID_ENV)
		await createCreditCheckoutSession(
			stripe,
			{
				workspaceId: 'ws-vat',
				amountMinor: CREDIT_TOPUP_BOUNDS_MINOR.eur.preset, // 4500 EUR minor
				successUrl: 'https://app.test/success',
				cancelUrl: 'https://app.test/cancel',
				existingCustomerId: 'cus_existing_eu',
				currency: 'eur',
			},
			env,
		)

		expect(pricesRetrieve).toHaveBeenCalledWith('price_credits_custom_test')
		const params = create.mock.calls[0]?.[0] as Stripe.Checkout.SessionCreateParams
		expect(params.mode).toBe('payment')
		expect(params.invoice_creation).toEqual({ enabled: true })
		expect(params.automatic_tax).toEqual({ enabled: true })
		expect(params.tax_id_collection).toEqual({ enabled: true, required: 'never' })
		const lineItem = params.line_items?.[0] as Stripe.Checkout.SessionCreateParams.LineItem
		expect(lineItem.price_data?.currency).toBe('eur')
		expect(lineItem.price_data?.unit_amount).toBe(4_500)
		expect(lineItem.price_data?.tax_behavior).toBe('exclusive')
		expect(lineItem.price_data?.product).toBe('prod_maskin_credits_custom')
		expect(params.metadata?.currency).toBe('eur')
	})

	it('defaults currency to usd when caller omits it (Delta 1b)', async () => {
		const create = vi
			.fn()
			.mockResolvedValue({ id: 'cs_credit_vat_usd', url: 'https://stripe.test/cs' })
		const pricesRetrieve = vi.fn().mockResolvedValue({
			id: 'price_credits_custom_test',
			product: 'prod_maskin_credits_custom',
		})
		const stripe = {
			checkout: { sessions: { create } },
			prices: { retrieve: pricesRetrieve },
		} as unknown as Stripe
		const env = readStripeEnv(VALID_ENV)
		await createCreditCheckoutSession(
			stripe,
			{
				workspaceId: 'ws-vat',
				amountMinor: 5000,
				successUrl: 'https://app.test/success',
				cancelUrl: 'https://app.test/cancel',
				existingCustomerId: 'cus_x',
			},
			env,
		)
		const params = create.mock.calls[0]?.[0] as Stripe.Checkout.SessionCreateParams
		const lineItem = params.line_items?.[0] as Stripe.Checkout.SessionCreateParams.LineItem
		expect(lineItem.price_data?.currency).toBe('usd')
	})
})
