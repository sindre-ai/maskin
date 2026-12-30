import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonGet } from '../helpers'

vi.mock('../../lib/analytics/posthog', async () => {
	const actual = await vi.importActual<typeof import('../../lib/analytics/posthog')>(
		'../../lib/analytics/posthog',
	)
	return { ...actual, capturePosthogEvent: vi.fn(async () => 'sent' as const) }
})

// What Stripe returns for the LinkedIn add-on Price in the usage tests below.
const linkedinPriceRetrieve = vi.hoisted(() => vi.fn())

vi.mock('../../lib/stripe', async () => {
	const actual = await vi.importActual<typeof import('../../lib/stripe')>('../../lib/stripe')
	return {
		...actual,
		getStripeClient: vi.fn(() => ({ prices: { retrieve: linkedinPriceRetrieve } }) as unknown),
		createCheckoutSession: vi.fn(),
		createCreditCheckoutSession: vi.fn(),
		createBillingPortalSession: vi.fn(),
	}
})

vi.mock('../../lib/stripe-trial', () => ({
	readStripeTrial: vi.fn(async () => null),
}))

import { capturePosthogEvent } from '../../lib/analytics/posthog'
import { TRIAL_HARD_CAP_DEFAULT_USD_CENTS } from '../../lib/billing-defaults'
import { _resetBillingUsageCache } from '../../lib/billing-usage-cache'
import { _resetLinkedInUnitPriceCache } from '../../lib/linkedin-addon'
import {
	createBillingPortalSession,
	createCheckoutSession,
	createCreditCheckoutSession,
} from '../../lib/stripe'
import { readStripeTrial } from '../../lib/stripe-trial'
import billingRoutes from '../../routes/billing'
import { jsonRequest } from '../helpers'
import { createTestApp } from '../setup'

// The billing routes resolve the caller's role from the workspace-scoped
// member lookup, which the mock DB serves from the same static `select`
// result as the workspace row. Spreading these two fields onto that row lets
// one fixture satisfy both reads - the routes are owner/admin-gated now.
const OWNER_CALLER = { role: 'owner', type: 'human' } as const

// Sentinel Pro/Team cap env values (USD cents) that are intentionally NOT the
// kroner caps (5_886 / 1_571). Paid plan caps come from code (plan-pricing.ts), so
// every test below must still see the code values with these set. A sentinel
// leaking into a response means env is being read again. Pi / Euler digits keep
// them memorable.
const PRO_ENV_SENTINEL = '31415926'
const TEAM_ENV_SENTINEL = '27182818'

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
	STRIPE_PRICE_USAGE_CREDITS: 'price_usage_credits_test',
	STRIPE_PRICE_LINKEDIN_IDENTITY: 'price_linkedin_test',
	MASKIN_PRO_HARD_CAP_USD_CENTS: PRO_ENV_SENTINEL,
	MASKIN_TEAM_HARD_CAP_USD_CENTS: TEAM_ENV_SENTINEL,
}

const setupEnv = () => {
	for (const [k, v] of Object.entries(VALID_ENV)) process.env[k] = v
}

const clearEnv = () => {
	for (const k of Object.keys(VALID_ENV)) delete process.env[k]
}

beforeEach(() => {
	_resetBillingUsageCache()
	_resetLinkedInUnitPriceCache()
	linkedinPriceRetrieve.mockReset()
	// Stripe bills the add-on at 179 kr ex VAT (Mesh firm workspace, 28 Dec 2026).
	linkedinPriceRetrieve.mockResolvedValue({
		unit_amount: 17_900,
		currency: 'dkk',
		recurring: { interval: 'month', interval_count: 1 },
	})
	vi.mocked(createCheckoutSession).mockReset()
	vi.mocked(createCreditCheckoutSession).mockReset()
	vi.mocked(createBillingPortalSession).mockReset()
	vi.mocked(capturePosthogEvent).mockClear()
	clearEnv()
	setupEnv()
})

describe('POST /api/billing/checkout', () => {
	it('returns the checkout URL on success', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.select = [{ id: workspaceId, ...OWNER_CALLER, settings: {} }]

		vi.mocked(createCheckoutSession).mockResolvedValue({
			id: 'cs_test_1',
			url: 'https://checkout.stripe.com/c/cs_test_1',
		} as Awaited<ReturnType<typeof createCheckoutSession>>)

		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/billing/checkout',
				{
					plan: 'pro',
					success_url: 'https://app.test/success',
					cancel_url: 'https://app.test/cancel',
				},
				{ 'X-Workspace-Id': workspaceId },
			),
		)

		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body).toEqual({
			url: 'https://checkout.stripe.com/c/cs_test_1',
			session_id: 'cs_test_1',
		})
		expect(createCheckoutSession).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ workspaceId, plan: 'pro', existingCustomerId: null }),
			expect.anything(),
		)
	})

	it('sends checkout_started with the plan, price and livemode, and no person details', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.select = [{ id: workspaceId, ...OWNER_CALLER, settings: {} }]

		vi.mocked(createCheckoutSession).mockResolvedValue({
			id: 'cs_test_started',
			url: 'https://checkout.stripe.com/c/cs_test_started',
			amount_total: 24900,
			currency: 'dkk',
			livemode: false,
		} as Awaited<ReturnType<typeof createCheckoutSession>>)

		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/billing/checkout',
				{
					plan: 'pro',
					success_url: 'https://app.test/success',
					cancel_url: 'https://app.test/cancel',
				},
				{ 'X-Workspace-Id': workspaceId },
			),
		)

		expect(res.status).toBe(200)
		expect(capturePosthogEvent).toHaveBeenCalledWith('checkout_started', expect.any(String), {
			workspace_id: workspaceId,
			plan: 'pro',
			interval: 'month',
			amount_minor: 24900,
			currency: 'dkk',
			livemode: false,
		})
	})

	it('passes existing stripe_customer_id when present on workspace settings', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.select = [
			{
				id: workspaceId,
				...OWNER_CALLER,
				settings: { billing: { plan: 'pro', status: 'active', stripe_customer_id: 'cus_99' } },
			},
		]
		vi.mocked(createCheckoutSession).mockResolvedValue({
			id: 'cs_test_2',
			url: 'https://checkout.stripe.com/c/cs_test_2',
		} as Awaited<ReturnType<typeof createCheckoutSession>>)

		await app.request(
			jsonRequest(
				'POST',
				'/api/billing/checkout',
				{
					plan: 'ultra',
					success_url: 'https://app.test/success',
					cancel_url: 'https://app.test/cancel',
				},
				{ 'X-Workspace-Id': workspaceId },
			),
		)

		expect(createCheckoutSession).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ plan: 'ultra', existingCustomerId: 'cus_99' }),
			expect.anything(),
		)
	})

	it.each([
		['starter', 'price_starter_seat'],
		['standard', 'price_standard_seat'],
		['pro', 'price_pro_seat'],
		['ultra', 'price_ultra_base'],
	])('starts checkout for %s with the per-seat price ids from env', async (plan, priceId) => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.select = [{ id: workspaceId, ...OWNER_CALLER, settings: {} }]
		vi.mocked(createCheckoutSession).mockResolvedValue({
			id: `cs_test_${plan}`,
			url: `https://checkout.stripe.com/c/cs_test_${plan}`,
		} as Awaited<ReturnType<typeof createCheckoutSession>>)

		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/billing/checkout',
				{
					plan,
					success_url: 'https://app.test/success',
					cancel_url: 'https://app.test/cancel',
				},
				{ 'X-Workspace-Id': workspaceId },
			),
		)

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			url: `https://checkout.stripe.com/c/cs_test_${plan}`,
			session_id: `cs_test_${plan}`,
		})
		// The route hands the env it read to createCheckoutSession, which picks the
		// per-seat price for the plan: the id for this plan must be the one from env.
		const seatEnv = vi.mocked(createCheckoutSession).mock.calls[0]?.[2]?.priceSeat
		const got =
			plan === 'ultra' ? seatEnv?.ultraBase : seatEnv?.[plan as 'starter' | 'standard' | 'pro']
		expect(got).toBe(priceId)
		expect(createCheckoutSession).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ workspaceId, plan }),
			expect.anything(),
		)
	})

	it('rejects Team, which is no longer sold', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.select = [{ id: workspaceId, ...OWNER_CALLER, settings: {} }]

		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/billing/checkout',
				{
					plan: 'team',
					success_url: 'https://app.test/success',
					cancel_url: 'https://app.test/cancel',
				},
				{ 'X-Workspace-Id': workspaceId },
			),
		)

		expect(res.status).toBe(400)
		expect(createCheckoutSession).not.toHaveBeenCalled()
	})

	it('defaults seat_count to the current human member count, floored at 1', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[{ id: workspaceId, settings: {} }], // workspace
			[OWNER_CALLER], // admin check
			[{ n: 4 }], // human member count
		]
		vi.mocked(createCheckoutSession).mockResolvedValue({
			id: 'cs_default',
			url: 'https://checkout.stripe.com/c/cs_default',
		} as Awaited<ReturnType<typeof createCheckoutSession>>)

		await app.request(
			jsonRequest(
				'POST',
				'/api/billing/checkout',
				{
					plan: 'pro',
					success_url: 'https://app.test/success',
					cancel_url: 'https://app.test/cancel',
				},
				{ 'X-Workspace-Id': workspaceId },
			),
		)

		expect(createCheckoutSession).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ plan: 'pro', seatCount: 4 }),
			expect.anything(),
		)
	})

	it('uses an explicit seat_count when supplied', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.select = [{ id: workspaceId, ...OWNER_CALLER, settings: {} }]
		vi.mocked(createCheckoutSession).mockResolvedValue({
			id: 'cs_explicit',
			url: 'https://checkout.stripe.com/c/cs_explicit',
		} as Awaited<ReturnType<typeof createCheckoutSession>>)

		await app.request(
			jsonRequest(
				'POST',
				'/api/billing/checkout',
				{
					plan: 'ultra',
					seat_count: 3,
					success_url: 'https://app.test/success',
					cancel_url: 'https://app.test/cancel',
				},
				{ 'X-Workspace-Id': workspaceId },
			),
		)

		expect(createCheckoutSession).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ plan: 'ultra', seatCount: 3 }),
			expect.anything(),
		)
	})

	it.each([[0], [101], [1.5], ['3']])(
		'rejects seat_count %s with 400 and never calls Stripe',
		async (seat_count) => {
			const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
			const workspaceId = randomUUID()
			mockResults.select = [{ id: workspaceId, ...OWNER_CALLER, settings: {} }]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/billing/checkout',
					{
						plan: 'pro',
						seat_count,
						success_url: 'https://app.test/success',
						cancel_url: 'https://app.test/cancel',
					},
					{ 'X-Workspace-Id': workspaceId },
				),
			)

			expect(res.status).toBe(400)
			expect(createCheckoutSession).not.toHaveBeenCalled()
		},
	)

	it('returns 404 when workspace is missing', async () => {
		const { app } = createTestApp(billingRoutes, '/api/billing')
		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/billing/checkout',
				{
					plan: 'pro',
					success_url: 'https://app.test/success',
					cancel_url: 'https://app.test/cancel',
				},
				{ 'X-Workspace-Id': randomUUID() },
			),
		)
		expect(res.status).toBe(404)
	})

	it('returns 400 for an invalid plan', async () => {
		const { app } = createTestApp(billingRoutes, '/api/billing')
		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/billing/checkout',
				{
					plan: 'enterprise',
					success_url: 'https://app.test/success',
					cancel_url: 'https://app.test/cancel',
				},
				{ 'X-Workspace-Id': randomUUID() },
			),
		)
		expect(res.status).toBe(400)
	})

	it.each([['active'], ['past_due']])(
		'refuses checkout with 409 when the workspace has a %s subscription',
		async (status) => {
			const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
			const workspaceId = randomUUID()
			mockResults.select = [
				{
					id: workspaceId,
					...OWNER_CALLER,
					settings: {
						billing: {
							plan: 'standard',
							status,
							stripe_customer_id: 'cus_live',
							stripe_subscription_id: 'sub_live',
						},
					},
				},
			]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/billing/checkout',
					{
						plan: 'pro',
						success_url: 'https://app.test/success',
						cancel_url: 'https://app.test/cancel',
					},
					{ 'X-Workspace-Id': workspaceId },
				),
			)

			expect(res.status).toBe(409)
			const body = await res.json()
			expect(body.error.message).toContain('already has a subscription')
			expect(createCheckoutSession).not.toHaveBeenCalled()
		},
	)

	it.each([
		[
			'canceled with a stale subscription id',
			{ status: 'canceled', stripe_subscription_id: 'sub_old' },
		],
		[
			'incomplete, so the first payment can be retried',
			{ status: 'incomplete', stripe_subscription_id: 'sub_new' },
		],
		['a trial with no subscription', { status: 'active', stripe_subscription_id: null }],
	])('still starts checkout when the workspace is %s', async (_label, billing) => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.select = [
			{
				id: workspaceId,
				...OWNER_CALLER,
				settings: { billing: { plan: 'trial', stripe_customer_id: 'cus_1', ...billing } },
			},
		]
		vi.mocked(createCheckoutSession).mockResolvedValue({
			id: 'cs_test_retry',
			url: 'https://checkout.stripe.com/c/cs_test_retry',
		} as Awaited<ReturnType<typeof createCheckoutSession>>)

		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/billing/checkout',
				{
					plan: 'pro',
					success_url: 'https://app.test/success',
					cancel_url: 'https://app.test/cancel',
				},
				{ 'X-Workspace-Id': workspaceId },
			),
		)

		expect(res.status).toBe(200)
		expect(createCheckoutSession).toHaveBeenCalledTimes(1)
	})

	it('returns 500 when Stripe env is not configured', async () => {
		clearEnv()
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.select = [{ id: workspaceId, ...OWNER_CALLER, settings: {} }]

		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/billing/checkout',
				{
					plan: 'pro',
					success_url: 'https://app.test/success',
					cancel_url: 'https://app.test/cancel',
				},
				{ 'X-Workspace-Id': workspaceId },
			),
		)
		expect(res.status).toBe(500)
	})

	it('returns 500 when Stripe throws while creating the session', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.select = [{ id: workspaceId, ...OWNER_CALLER, settings: {} }]
		vi.mocked(createCheckoutSession).mockRejectedValue(new Error('stripe blew up'))

		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/billing/checkout',
				{
					plan: 'pro',
					success_url: 'https://app.test/success',
					cancel_url: 'https://app.test/cancel',
				},
				{ 'X-Workspace-Id': workspaceId },
			),
		)
		expect(res.status).toBe(500)
	})
})

describe('POST /api/billing/credits/checkout', () => {
	const topupBody = {
		amount_dkk: 299,
		success_url: 'https://app.test/success',
		cancel_url: 'https://app.test/cancel',
	}
	const post = (app: ReturnType<typeof createTestApp>['app'], workspaceId: string, body: object) =>
		app.request(
			jsonRequest('POST', '/api/billing/credits/checkout', body, { 'X-Workspace-Id': workspaceId }),
		)

	it.each(['trial', 'starter', 'pro', 'ultra'])(
		'starts a kroner checkout for a %s workspace',
		async (plan) => {
			vi.mocked(createCreditCheckoutSession).mockResolvedValue({
				id: 'cs_credit_1',
				url: 'https://checkout.stripe.com/c/cs_credit_1',
			} as never)
			const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
			const workspaceId = randomUUID()
			mockResults.select = [
				{ id: workspaceId, ...OWNER_CALLER, settings: { billing: { plan, status: 'active' } } },
			]

			const res = await post(app, workspaceId, topupBody)
			expect(res.status).toBe(200)
			expect(await res.json()).toEqual({
				url: 'https://checkout.stripe.com/c/cs_credit_1',
				session_id: 'cs_credit_1',
			})
			expect(createCreditCheckoutSession).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ workspaceId, amountMinor: 29_900, currency: 'dkk' }),
				expect.anything(),
			)
		},
	)

	it('accepts exactly the 50 kr minimum', async () => {
		vi.mocked(createCreditCheckoutSession).mockResolvedValue({
			id: 'cs_credit_2',
			url: 'https://checkout.stripe.com/c/cs_credit_2',
		} as never)
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.select = [{ id: workspaceId, ...OWNER_CALLER, settings: {} }]

		const res = await post(app, workspaceId, { ...topupBody, amount_dkk: 50 })
		expect(res.status).toBe(200)
		expect(createCreditCheckoutSession).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ amountMinor: 5_000 }),
			expect.anything(),
		)
	})

	it.each([49, 0, -100, 10.5])(
		'rejects %s kr on the server and never calls Stripe',
		async (amount) => {
			const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
			const workspaceId = randomUUID()
			mockResults.select = [{ id: workspaceId, ...OWNER_CALLER, settings: {} }]

			const res = await post(app, workspaceId, { ...topupBody, amount_dkk: amount })
			expect(res.status).toBe(400)
			expect(createCreditCheckoutSession).not.toHaveBeenCalled()
		},
	)

	it('rejects a request that still sends the old dollar amount', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.select = [{ id: workspaceId, ...OWNER_CALLER, settings: {} }]

		const res = await post(app, workspaceId, {
			amount_usd_cents: 2_500,
			success_url: topupBody.success_url,
			cancel_url: topupBody.cancel_url,
		})
		expect(res.status).toBe(400)
		expect(createCreditCheckoutSession).not.toHaveBeenCalled()
	})

	it('refuses a past_due workspace', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.select = [
			{
				id: workspaceId,
				...OWNER_CALLER,
				settings: { billing: { plan: 'pro', status: 'past_due', stripe_customer_id: 'cus_x' } },
			},
		]

		const res = await post(app, workspaceId, topupBody)
		expect(res.status).toBe(400)
		expect(createCreditCheckoutSession).not.toHaveBeenCalled()
	})

	it('refuses a member who is not an owner or admin', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.select = [
			{ id: workspaceId, role: 'member', type: 'human', settings: { billing: { plan: 'trial' } } },
		]

		const res = await post(app, workspaceId, topupBody)
		expect(res.status).toBe(403)
		expect(createCreditCheckoutSession).not.toHaveBeenCalled()
	})

	it('returns a plain error when the Usage credits price is not configured', async () => {
		process.env.STRIPE_PRICE_CREDITS_CUSTOM = ''
		process.env.STRIPE_PRICE_USAGE_CREDITS = ''
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.select = [{ id: workspaceId, ...OWNER_CALLER, settings: {} }]

		const res = await post(app, workspaceId, topupBody)
		expect(res.status).toBe(500)
		expect(createCreditCheckoutSession).not.toHaveBeenCalled()
	})

	it('returns 404 when the workspace is missing', async () => {
		const { app } = createTestApp(billingRoutes, '/api/billing')
		const res = await post(app, randomUUID(), topupBody)
		expect(res.status).toBe(404)
		expect(createCreditCheckoutSession).not.toHaveBeenCalled()
	})
})

describe('GET /api/billing/usage', () => {
	it('returns trial defaults for a workspace with no billing row', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[{ id: workspaceId, settings: {} }],
			[], // sessions sum: no rows
		]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body).toMatchObject({
			plan: 'trial',
			status: 'active',
			usd_cents_used: 0,
			hard_cap_usd_cents: TRIAL_HARD_CAP_DEFAULT_USD_CENTS,
			stripe_customer_id: null,
			stripe_subscription_id: null,
			period_start: null,
		})
		// Free is a one-time budget: nothing resets it, so there is no reset time.
		expect(body.period_resets_in_ms).toBeNull()
	})

	it('sums dollar cost across maskin_plan sessions since period_start', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		// `billing.period_start` is a Unix SECONDS value — the Stripe webhook
		// writes `subscription.current_period_start` straight through, and
		// Stripe timestamps are seconds. Test uses the production unit.
		const periodStart = Math.floor(Date.now() / 1000) - 7 * 24 * 60 * 60
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'pro',
							status: 'active',
							hard_cap_usd_cents: 4_900,
							period_start: periodStart,
							stripe_customer_id: 'cus_x',
							stripe_subscription_id: 'sub_x',
						},
					},
				},
			],
			[
				// Two sessions report their own cost directly ($5.00 + $2.50); a
				// third never reported one and falls back to the flat token rate
				// (16,000 tokens/cent): 16,000 tokens -> 1 cent. Total: 751 cents.
				{ totalCostUsd: '5.00', inputTokens: 1000, outputTokens: 200 },
				{ totalCostUsd: '2.50', inputTokens: 5000, outputTokens: 800 },
				{ totalCostUsd: null, inputTokens: 16_000, outputTokens: 0 },
			],
		]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body).toMatchObject({
			plan: 'pro',
			status: 'active',
			usd_cents_used: 751,
			hard_cap_usd_cents: 4_900,
			period_start: periodStart,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
		})
		// Regression: `period_start` is seconds, the row arithmetic must run in
		// ms. With period_start set 7d ago, the next reset is ~23d out.
		const oneDay = 24 * 60 * 60 * 1000
		expect(body.period_resets_in_ms).toBeGreaterThan(22 * oneDay)
		expect(body.period_resets_in_ms).toBeLessThan(24 * oneDay)
	})

	it('reports the Stripe trial of a paid plan, whose status still reads active', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		const trial = {
			ends_at: 1_798_714_320,
			first_charge: { amount_minor: 87_700, amount_excl_tax_minor: 87_700, currency: 'dkk' },
		}
		vi.mocked(readStripeTrial).mockResolvedValueOnce(trial)
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'standard',
							status: 'active',
							stripe_customer_id: 'cus_x',
							stripe_subscription_id: 'sub_x',
						},
					},
				},
			],
			[],
		]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body).toMatchObject({ plan: 'standard', status: 'active', trial })
		expect(readStripeTrial).toHaveBeenCalledWith(expect.anything(), 'sub_x')
	})

	it('reads no Stripe trial for Free or for a workspace with no subscription', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		vi.mocked(readStripeTrial).mockClear()
		mockResults.selectQueue = [[{ id: workspaceId, settings: {} }], []]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		expect((await res.json()).trial).toBeNull()
		expect(readStripeTrial).not.toHaveBeenCalled()
	})

	it('skips the token sum entirely when plan is enterprise', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: { plan: 'enterprise', status: 'canceled', stripe_subscription_id: null },
					},
				},
			],
		]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body).toMatchObject({
			plan: 'enterprise',
			status: 'canceled',
			usd_cents_used: 0,
			period_resets_in_ms: null,
		})
	})

	it('returns 404 when workspace is missing', async () => {
		const { app } = createTestApp(billingRoutes, '/api/billing')
		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': randomUUID() }))
		expect(res.status).toBe(404)
	})

	it('falls back to the code Pro cap, not the env, when a Pro workspace has no hard_cap_usd_cents', async () => {
		process.env.MASKIN_PRO_HARD_CAP_USD_CENTS = '2000'
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: { billing: { plan: 'pro', status: 'active' } },
				},
			],
			[],
		]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body).toMatchObject({ plan: 'pro', hard_cap_usd_cents: 5_886 })
	})

	it('falls back to the code Team cap, not the env, when a Team workspace has no hard_cap_usd_cents', async () => {
		process.env.MASKIN_TEAM_HARD_CAP_USD_CENTS = '40000'
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: { billing: { plan: 'team', status: 'active' } },
				},
			],
			[],
		]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body).toMatchObject({ plan: 'team', hard_cap_usd_cents: 1_571 })
	})

	it.each([
		['trial', 714],
		['starter', 529],
		['standard', 1_043],
		['ultra', 14_800],
	])('falls back to the kroner cap for %s with no stored cap', async (plan, cap) => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[{ id: workspaceId, settings: { billing: { plan, status: 'active' } } }],
			[],
		]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ plan, hard_cap_usd_cents: cap })
	})

	it('falls back to plan default when stored hard_cap_usd_cents is zero or negative', async () => {
		// Regression: the `billing?.hard_cap_usd_cents && billing.hard_cap_usd_cents > 0`
		// guard's false branch was untested. A 0 (or negative) value stored on the
		// workspace must NOT be treated as "an explicit cap" — the literal
		// fallback should kick in just like when the field is missing. Also pin
		// `hard_cap_usd_cents: 1` as the boundary value of the `> 0` guard: a
		// positive integer is honored verbatim, even at the smallest possible
		// value, so callers can't accidentally tip into the fallback by saving 1.
		// The Pro and Team env sentinels set by setupEnv must be ignored: the
		// fallback is always the literal, never the env.
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const zeroWs = randomUUID()
		const negWs = randomUUID()
		const oneWs = randomUUID()
		mockResults.selectQueue = [
			[
				{
					id: zeroWs,
					settings: { billing: { plan: 'pro', status: 'active', hard_cap_usd_cents: 0 } },
				},
			],
			[],
			[], // workspace_ai_usage total
			[{ n: 0 }],
			[
				{
					id: negWs,
					settings: { billing: { plan: 'team', status: 'active', hard_cap_usd_cents: -5 } },
				},
			],
			[],
			[], // workspace_ai_usage total
			[{ n: 0 }],
			[
				{
					id: oneWs,
					settings: { billing: { plan: 'pro', status: 'active', hard_cap_usd_cents: 1 } },
				},
			],
			[],
			[], // workspace_ai_usage total
			[{ n: 0 }],
		]

		const zeroRes = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': zeroWs }))
		expect(zeroRes.status).toBe(200)
		// Pro env sentinel is set but ignored, so the fallback resolves to the
		// code default (412 kr, 5,886 cents). Proves the route took the false branch of
		// the greater-than-zero check all the way to the code default.
		expect(await zeroRes.json()).toMatchObject({
			plan: 'pro',
			hard_cap_usd_cents: 5_886,
		})

		const negRes = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': negWs }))
		expect(negRes.status).toBe(200)
		// Team env sentinel is set but ignored — fallback hits the literal.
		expect(await negRes.json()).toMatchObject({
			plan: 'team',
			hard_cap_usd_cents: 1_571,
		})

		const oneRes = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': oneWs }))
		expect(oneRes.status).toBe(200)
		expect(await oneRes.json()).toMatchObject({
			plan: 'pro',
			hard_cap_usd_cents: 1,
		})
	})

	it('falls back to the code Pro/Team defaults when env caps are unset', async () => {
		for (const k of ['MASKIN_PRO_HARD_CAP_USD_CENTS', 'MASKIN_TEAM_HARD_CAP_USD_CENTS']) {
			delete process.env[k]
		}
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const proWs = randomUUID()
		const teamWs = randomUUID()
		mockResults.selectQueue = [
			[{ id: proWs, settings: { billing: { plan: 'pro', status: 'active' } } }],
			[],
			[], // workspace_ai_usage total
			[{ n: 0 }],
			[{ id: teamWs, settings: { billing: { plan: 'team', status: 'active' } } }],
			[],
			[], // workspace_ai_usage total
			[{ n: 0 }],
		]

		const proRes = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': proWs }))
		expect(proRes.status).toBe(200)
		expect(await proRes.json()).toMatchObject({ plan: 'pro', hard_cap_usd_cents: 5_886 })

		const teamRes = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': teamWs }))
		expect(teamRes.status).toBe(200)
		expect(await teamRes.json()).toMatchObject({ plan: 'team', hard_cap_usd_cents: 1_571 })
	})

	it('still honours an explicit billing.hard_cap_usd_cents when set', async () => {
		// Regression: the env/literal fallback only kicks in when the stored
		// value is missing. An explicit positive value always wins.
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: { plan: 'pro', status: 'active', hard_cap_usd_cents: 12_345 },
					},
				},
			],
			[],
		]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ hard_cap_usd_cents: 12_345 })
	})

	it('uses stored period_end for period_resets_in_ms when present', async () => {
		// When Stripe writes period_end, the resets-in hint should reflect the exact
		// Stripe period boundary — not the 30d approximation from period_start.
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		const periodStart = Math.floor(Date.now() / 1000) - 7 * 24 * 60 * 60
		// period_end set to ~10 days from now (not 23d as the 30d approximation would give)
		const periodEnd = Math.floor(Date.now() / 1000) + 10 * 24 * 60 * 60
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'pro',
							status: 'active',
							hard_cap_usd_cents: 4_900,
							period_start: periodStart,
							period_end: periodEnd,
						},
					},
				},
			],
			[],
		]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		const body = await res.json()
		const oneDay = 24 * 60 * 60 * 1000
		// Should be ~10 days, not the 30d-from-start approximation (~23d)
		expect(body.period_resets_in_ms).toBeGreaterThan(9 * oneDay)
		expect(body.period_resets_in_ms).toBeLessThan(11 * oneDay)
	})

	it('coerces malformed billing.period_start to null and returns 200', async () => {
		// Regression: a non-integer / non-positive `period_start` (legacy ms
		// values, NaN from a broken webhook write) used to slip past the
		// `safeParse` and trip the response schema's `int().nonnegative()`,
		// surfacing as a 500. Coerce at read time so the row stays useful.
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'pro',
							status: 'active',
							hard_cap_usd_cents: 4_900,
							period_start: -1.5,
						},
					},
				},
			],
			[],
		]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body.period_start).toBeNull()
		expect(body).toMatchObject({ plan: 'pro', hard_cap_usd_cents: 4_900 })
	})

	it('reports the prepaid credit balance for a pro workspace over cap', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		const periodStart = Math.floor(Date.now() / 1000) - 7 * 24 * 60 * 60
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'pro',
							status: 'active',
							hard_cap_usd_cents: 4_900,
							period_start: periodStart,
							credit_balance_cents: 4_000,
						},
					},
				},
			],
			[{ inputTokens: 40_000_000, outputTokens: 0 }], // sessions sum — over cap
		]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body).toMatchObject({ credit_balance_cents: 4_000 })
	})

	it('reports a zero credit balance when none is stored', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		const periodStart = Math.floor(Date.now() / 1000) - 7 * 24 * 60 * 60
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: { plan: 'pro', status: 'active', period_start: periodStart },
					},
				},
			],
			[],
		]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body).toMatchObject({ credit_balance_cents: 0 })
	})

	it('reports credit_topup_available true on the Free plan when the top-up price is set', async () => {
		process.env.STRIPE_PRICE_USAGE_CREDITS = 'price_usage_credits_test'
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [[{ id: workspaceId, settings: {} }], []]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({
			credit_topup_available: true,
			period_resets_in_ms: null,
		})
	})

	it('reports credit_topup_available false when the top-up price env is unset', async () => {
		process.env.STRIPE_PRICE_CREDITS_CUSTOM = ''
		process.env.STRIPE_PRICE_USAGE_CREDITS = ''
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [[{ id: workspaceId, settings: {} }], []]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ credit_topup_available: false })
	})

	it('reports credit_topup_available false when Stripe is not configured at all', async () => {
		process.env.STRIPE_SECRET_KEY = ''
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [[{ id: workspaceId, settings: {} }], []]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ credit_topup_available: false })
	})

	it('reports a zero credit balance for a trial workspace', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [[{ id: workspaceId, settings: {} }], []]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body).toMatchObject({ plan: 'trial', credit_balance_cents: 0 })
	})

	it('reports plan enterprise for a enterprise_granted workspace with no billing row', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[{ id: workspaceId, settings: {}, enterpriseGranted: true, billingOwnerId: null }],
			[],
		]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({
			plan: 'enterprise',
			usd_cents_used: 0,
			period_resets_in_ms: null,
		})
	})

	it('reports plan trial for an ops-allowlisted billing owner without the workspace flag', async () => {
		const ownerId = randomUUID()
		vi.stubEnv('MASKIN_ENTERPRISE_ACTOR_IDS', ownerId)
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: { billing: { plan: 'trial', status: 'active' } },
					enterpriseGranted: false,
					billingOwnerId: ownerId,
				},
			],
			[],
		]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ plan: 'trial' })
		vi.unstubAllEnvs()
	})

	it('floors a fractional period_start so the response schema accepts it', async () => {
		const periodStart = Math.floor(Date.now() / 1000) - 1000
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'pro',
							status: 'active',
							hard_cap_usd_cents: 4_900,
							period_start: periodStart + 0.42,
						},
					},
				},
			],
			[],
		]

		const res = await app.request(jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }))
		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ period_start: periodStart })
	})

	describe('short-lived cache', () => {
		const usageGet = (workspaceId: string) =>
			jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId })

		it('answers a repeat read from the cache instead of reading the workspace again', async () => {
			const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
			const workspaceId = randomUUID()
			// Only enough rows for ONE read. A second uncached read would find the
			// queue empty, see no workspace and 404.
			mockResults.selectQueue = [[{ id: workspaceId, settings: {} }], []]

			const first = await app.request(usageGet(workspaceId))
			const second = await app.request(usageGet(workspaceId))

			expect(first.status).toBe(200)
			expect(second.status).toBe(200)
			expect(await second.json()).toMatchObject({ plan: 'trial', usd_cents_used: 0 })
		})

		it("does not serve one actor's cached read to another actor in the same workspace", async () => {
			const workspaceId = randomUUID()

			const tester = createTestApp(billingRoutes, '/api/billing', 'tester-actor')
			tester.mockResults.selectQueue = [[{ id: workspaceId, settings: {} }], [], [], [{ n: 2 }]]
			const testerRes = await tester.app.request(usageGet(workspaceId))
			expect(await testerRes.json()).toMatchObject({
				linkedin_identity_addon: { count: 2 },
			})

			const other = createTestApp(billingRoutes, '/api/billing', 'other-actor')
			// A different count proves the second read ran its own query rather than
			// being answered from the first actor's cached entry.
			other.mockResults.selectQueue = [[{ id: workspaceId, settings: {} }], [], [], [{ n: 5 }]]
			const otherRes = await other.app.request(usageGet(workspaceId))
			expect(otherRes.status).toBe(200)
			expect(await otherRes.json()).toMatchObject({ linkedin_identity_addon: { count: 5 } })
		})

		it('reads again right after the subscription is cancelled', async () => {
			const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
			const workspaceId = randomUUID()
			const paid = { plan: 'pro', status: 'active' }
			// No stripe_subscription_id, so the cancel skips Stripe and only
			// downgrades the row. Queue: usage read, cancel's workspace lookup,
			// then the usage read after the cancel.
			mockResults.selectQueue = [
				[{ id: workspaceId, settings: { billing: paid } }],
				[],
				[], // workspace_ai_usage total
				[{ n: 0 }],
				[{ id: workspaceId, settings: { billing: paid }, billingOwnerId: 'test-actor-id' }],
				[{ id: workspaceId, settings: { billing: { plan: 'trial', status: 'canceled' } } }],
				[],
				[], // workspace_ai_usage total
				[{ n: 0 }],
			]

			const before = await app.request(usageGet(workspaceId))
			const cancel = await app.request(
				jsonRequest('POST', '/api/billing/cancel', undefined, { 'X-Workspace-Id': workspaceId }),
			)
			const after = await app.request(usageGet(workspaceId))

			expect(await before.json()).toMatchObject({ plan: 'pro' })
			expect(cancel.status).toBe(200)
			// Inside the 2s TTL, so only the eviction makes this a fresh read.
			expect(await after.json()).toMatchObject({ plan: 'trial' })
		})

		it("does not serve one workspace's cached read for another workspace", async () => {
			const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
			const wsA = randomUUID()
			const wsB = randomUUID()
			mockResults.selectQueue = [
				[{ id: wsA, settings: { billing: { plan: 'pro', status: 'active' } } }],
				[],
				[], // workspace_ai_usage total
				[{ n: 0 }],
				[{ id: wsB, settings: {} }],
				[],
				[], // workspace_ai_usage total
				[{ n: 0 }],
			]

			const a = await app.request(usageGet(wsA))
			const b = await app.request(usageGet(wsB))

			expect(await a.json()).toMatchObject({ plan: 'pro' })
			expect(await b.json()).toMatchObject({ plan: 'trial' })
		})
	})

	describe('LinkedIn Identity add-on line', () => {
		it('omits the add-on line when zero linkedin-unipile identities are connected', async () => {
			const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
			const workspaceId = randomUUID()
			mockResults.selectQueue = [
				[{ id: workspaceId, settings: {} }],
				[], // sessions sum
				[], // workspace_ai_usage total
				[{ n: 0 }], // integrations count → 0
			]

			const res = await app.request(
				jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }),
			)
			expect(res.status).toBe(200)
			expect(await res.json()).toMatchObject({ linkedin_identity_addon: null })
		})

		it('shows the add-on line with the price Stripe charges when identities are connected', async () => {
			const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
			const workspaceId = randomUUID()
			mockResults.selectQueue = [
				[{ id: workspaceId, settings: {} }],
				[], // sessions sum
				[], // workspace_ai_usage total
				[{ n: 3 }], // integrations count → 3 connected identities
			]

			const res = await app.request(
				jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }),
			)
			expect(res.status).toBe(200)
			expect(await res.json()).toMatchObject({
				linkedin_identity_addon: {
					count: 3,
					unit_price_cents: 17_900,
					currency: 'dkk',
					monthly_total_cents: 53_700,
				},
			})
			expect(linkedinPriceRetrieve).toHaveBeenCalledWith('price_linkedin_test', { timeout: 4_000 })
		})

		it('keeps the add-on line without a price when Stripe cannot be read', async () => {
			linkedinPriceRetrieve.mockRejectedValue(new Error('stripe down'))
			const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
			const workspaceId = randomUUID()
			mockResults.selectQueue = [[{ id: workspaceId, settings: {} }], [], [], [{ n: 3 }]]

			const res = await app.request(
				jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }),
			)
			expect(res.status).toBe(200)
			expect(await res.json()).toMatchObject({
				linkedin_identity_addon: {
					count: 3,
					unit_price_cents: null,
					currency: null,
					monthly_total_cents: null,
				},
			})
		})

		it('does not ask Stripe for the price when no identity is connected', async () => {
			const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
			const workspaceId = randomUUID()
			mockResults.selectQueue = [[{ id: workspaceId, settings: {} }], [], [], [{ n: 0 }]]

			const res = await app.request(
				jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }),
			)
			expect(res.status).toBe(200)
			expect(linkedinPriceRetrieve).not.toHaveBeenCalled()
		})

		it('add-on total does NOT flow into usd_cents_used — the SKU is separate from the token ledger', async () => {
			// This is the load-bearing invariant of the bet §Pricing: connectivity
			// (flat per-account) and inference (per-token) MUST be reported as
			// distinct lines. Ledger conflation would either double-bill the
			// customer or eat into their token cap. The token sum comes solely
			// from the sessions query; the per-identity math never touches it.
			const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
			const workspaceId = randomUUID()
			mockResults.selectQueue = [
				[
					{
						id: workspaceId,
						settings: {
							billing: { plan: 'pro', status: 'active', hard_cap_usd_cents: 4_900 },
						},
					},
				],
				[{ totalCostUsd: '1.23', inputTokens: 100, outputTokens: 50 }], // sessions sum → 123 cents
				[], // workspace_ai_usage total
				[{ n: 5 }], // 5 identities × 179 kr; must NOT contribute to usd_cents_used
			]

			const res = await app.request(
				jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }),
			)
			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.usd_cents_used).toBe(123)
			expect(body.linkedin_identity_addon).toEqual({
				count: 5,
				unit_price_cents: 17_900,
				currency: 'dkk',
				monthly_total_cents: 89_500,
				trial: null,
			})
		})

		it('shows the trial of the add-on subscription on the add-on line', async () => {
			const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
			const workspaceId = randomUUID()
			const trial = {
				ends_at: 1_798_675_200,
				first_charge: { amount_minor: 17_900, amount_excl_tax_minor: 17_900, currency: 'dkk' },
			}
			vi.mocked(readStripeTrial).mockClear()
			vi.mocked(readStripeTrial).mockResolvedValueOnce(trial)
			mockResults.selectQueue = [
				[
					{
						id: workspaceId,
						settings: { billing: { plan: 'trial', linkedin_addon_subscription_id: 'sub_addon' } },
					},
				],
				[], // sessions sum
				[], // workspace_ai_usage total
				[{ n: 1 }], // one connected identity
			]

			const res = await app.request(
				jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }),
			)
			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.linkedin_identity_addon).toMatchObject({ count: 1, trial })
			// The plan has no subscription, so the plan itself shows no trial.
			expect(body.trial).toBeNull()
			expect(readStripeTrial).toHaveBeenCalledTimes(1)
			expect(readStripeTrial).toHaveBeenCalledWith(expect.anything(), 'sub_addon')
		})

		it('reads no add-on trial when the add-on has no subscription of its own', async () => {
			const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
			const workspaceId = randomUUID()
			vi.mocked(readStripeTrial).mockClear()
			mockResults.selectQueue = [[{ id: workspaceId, settings: {} }], [], [], [{ n: 2 }]]

			const res = await app.request(
				jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }),
			)
			expect(res.status).toBe(200)
			expect((await res.json()).linkedin_identity_addon).toMatchObject({ count: 2, trial: null })
			expect(readStripeTrial).not.toHaveBeenCalled()
		})

		it('omits the add-on line for an enterprise workspace, however many identities are connected', async () => {
			// Connected identities are free on enterprise, so there is no line —
			// and the route skips the count query entirely rather than computing a
			// number it will not render.
			const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
			const workspaceId = randomUUID()
			mockResults.selectQueue = [
				[{ id: workspaceId, settings: {}, enterpriseGranted: true, ...OWNER_CALLER }],
			]

			const res = await app.request(
				jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }),
			)
			expect(res.status).toBe(200)
			expect(await res.json()).toMatchObject({ plan: 'enterprise', linkedin_identity_addon: null })
		})

		it('still shows the add-on line for a stored enterprise plan without the entitlement', async () => {
			// `billingAfterByoTransition()` writes `billing.plan = 'enterprise'`
			// once and never rewrites it, so a workspace whose entitlement was
			// later revoked still REPORTS plan `enterprise` while
			// `syncLinkedInAddonQuantity` — which calls `isEnterprise()` directly —
			// resumes billing it. The disclosure must follow the predicate that
			// bills, not the reported plan, or the customer is charged per identity
			// by a page telling them it is included.
			const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
			const workspaceId = randomUUID()
			mockResults.selectQueue = [
				[
					{
						id: workspaceId,
						settings: { billing: { plan: 'enterprise', status: 'canceled' } },
						enterpriseGranted: false,
						billingOwnerId: null,
						...OWNER_CALLER,
					},
				],
				[{ n: 2 }], // integrations count → 2 connected identities
			]

			const res = await app.request(
				jsonGet('/api/billing/usage', { 'X-Workspace-Id': workspaceId }),
			)
			expect(res.status).toBe(200)
			expect(await res.json()).toMatchObject({
				plan: 'enterprise',
				linkedin_identity_addon: {
					count: 2,
					unit_price_cents: 17_900,
					currency: 'dkk',
					monthly_total_cents: 35_800,
				},
			})
		})
	})
})

describe('/api/billing/daily-budget', () => {
	const PERCENT = { unit: 'percent', amount: 4.5, stop_share: 90, timezone: 'Europe/Oslo' }
	// A Pro plan with a $20 limit, so one dollar is 5% of the plan.
	const PRO = { plan: 'pro', hard_cap_usd_cents: 2000 }
	const workspaceRow = (workspaceId: string, settings: Record<string, unknown>) => ({
		id: workspaceId,
		settings,
		enterpriseGranted: false,
		billingOwnerId: null,
	})
	const put = (workspaceId: string, body: unknown) =>
		jsonRequest('PUT', '/api/billing/daily-budget', body, { 'X-Workspace-Id': workspaceId })
	const get = (workspaceId: string) =>
		jsonGet('/api/billing/daily-budget', { 'X-Workspace-Id': workspaceId })

	it('GET returns null (off) for a workspace that never set a target', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [[workspaceRow(workspaceId, {})]]

		const res = await app.request(get(workspaceId))

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			daily_budget: null,
			earlier_target: null,
			plan_limit_known: true,
		})
	})

	it('GET returns a stored percent target as it is', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [[workspaceRow(workspaceId, { daily_budget: PERCENT })]]

		const body = await (await app.request(get(workspaceId))).json()

		expect(body.daily_budget).toEqual(PERCENT)
		expect(body.earlier_target).toBeNull()
	})

	it('GET turns an earlier dollar target into its share of the plan limit', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[
				workspaceRow(workspaceId, {
					billing: PRO,
					daily_budget: { unit: 'dollars', amount: 1, stop_share: 90, timezone: 'Europe/Oslo' },
				}),
			],
		]

		const body = await (await app.request(get(workspaceId))).json()

		expect(body.daily_budget).toEqual({ ...PERCENT, amount: 5 })
		expect(body.earlier_target).toEqual({ unit: 'dollars', converted: true })
	})

	it('GET uses the default percent for an earlier token target and says it could not convert', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[
				workspaceRow(workspaceId, {
					billing: PRO,
					daily_budget: { unit: 'tokens', amount: 2_000_000, stop_share: 100, timezone: 'UTC' },
				}),
			],
		]

		const body = await (await app.request(get(workspaceId))).json()

		expect(body.daily_budget).toEqual({
			unit: 'percent',
			amount: 3.3,
			stop_share: 100,
			timezone: 'UTC',
		})
		expect(body.earlier_target).toEqual({ unit: 'tokens', converted: false })
	})

	it('GET says the plan limit is unknown for an unmetered plan', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[{ ...workspaceRow(workspaceId, { daily_budget: PERCENT }), enterpriseGranted: true }],
		]

		const body = await (await app.request(get(workspaceId))).json()

		expect(body.plan_limit_known).toBe(false)
		expect(body.daily_budget).toEqual(PERCENT)
	})

	it('PUT stores a percent target for an owner and writes an audit event', async () => {
		const { app, mockResults, calls } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [[workspaceRow(workspaceId, {})], [OWNER_CALLER]]

		const res = await app.request(put(workspaceId, { daily_budget: PERCENT }))

		expect(res.status).toBe(200)
		expect((await res.json()).daily_budget).toEqual(PERCENT)
		expect(calls.updates).toHaveLength(1)
		expect(calls.inserts).toContainEqual(
			expect.objectContaining({
				action: 'workspace_daily_budget_updated',
				data: { before: null, after: PERCENT },
			}),
		)
	})

	it('PUT fills in the default stop-at share and timezone', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [[workspaceRow(workspaceId, {})], [OWNER_CALLER]]

		const res = await app.request(
			put(workspaceId, { daily_budget: { unit: 'percent', amount: 3 } }),
		)

		expect((await res.json()).daily_budget).toEqual({
			unit: 'percent',
			amount: 3,
			stop_share: 100,
			timezone: 'UTC',
		})
	})

	it('PUT null switches the budget off', async () => {
		const { app, mockResults, calls } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[workspaceRow(workspaceId, { daily_budget: PERCENT })],
			[OWNER_CALLER],
		]

		const res = await app.request(put(workspaceId, { daily_budget: null }))

		expect(res.status).toBe(200)
		expect((await res.json()).daily_budget).toBeNull()
		expect(calls.updates).toHaveLength(1)
	})

	it('PUT returns 403 for a plain member and writes nothing', async () => {
		const { app, mockResults, calls } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [[workspaceRow(workspaceId, {})], [{ role: 'member', type: 'human' }]]

		const res = await app.request(put(workspaceId, { daily_budget: PERCENT }))

		expect(res.status).toBe(403)
		expect(calls.updates).toHaveLength(0)
	})

	it('PUT returns 403 for an agent holding an admin role', async () => {
		const { app, mockResults, calls } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [[workspaceRow(workspaceId, {})], [{ role: 'admin', type: 'agent' }]]

		const res = await app.request(put(workspaceId, { daily_budget: PERCENT }))

		expect(res.status).toBe(403)
		expect(calls.updates).toHaveLength(0)
	})

	it.each([
		['zero', { unit: 'percent', amount: 0 }],
		['over 100', { unit: 'percent', amount: 100.5 }],
		['two decimals', { unit: 'percent', amount: 3.33 }],
		['share of 70', { unit: 'percent', amount: 10, stop_share: 70 }],
		['a token target', { unit: 'tokens', amount: 1000 }],
		['a dollar target', { unit: 'dollars', amount: 50 }],
	])('PUT rejects an invalid target (%s) with 400', async (_label, daily_budget) => {
		const { app, mockResults, calls } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [[workspaceRow(workspaceId, {})], [OWNER_CALLER]]

		const res = await app.request(put(workspaceId, { daily_budget }))

		expect(res.status).toBe(400)
		expect(calls.updates).toHaveLength(0)
	})
})

describe('POST /api/billing/portal', () => {
	const jsonCreate = (workspaceId: string, body: { return_url?: string } = {}) =>
		jsonRequest(
			'POST',
			'/api/billing/portal',
			{ return_url: 'https://app.test/ws/settings/billing', ...body },
			{ 'X-Workspace-Id': workspaceId },
		)

	const portalSession = (url: string) =>
		({ id: 'bps_1', url }) as Awaited<ReturnType<typeof createBillingPortalSession>>

	it('returns the portal address for the workspace customer', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.select = [
			{
				id: workspaceId,
				...OWNER_CALLER,
				settings: { billing: { plan: 'pro', status: 'active', stripe_customer_id: 'cus_99' } },
			},
		]
		vi.mocked(createBillingPortalSession).mockResolvedValue(
			portalSession('https://billing.stripe.com/session/bps_1'),
		)

		const res = await app.request(jsonCreate(workspaceId))

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ url: 'https://billing.stripe.com/session/bps_1' })
		expect(createBillingPortalSession).toHaveBeenCalledWith(expect.anything(), {
			customerId: 'cus_99',
			returnUrl: 'https://app.test/ws/settings/billing',
		})
	})

	it('returns 400 when the workspace has no Stripe customer', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.select = [{ id: workspaceId, ...OWNER_CALLER, settings: {} }]

		const res = await app.request(jsonCreate(workspaceId))

		expect(res.status).toBe(400)
		expect(createBillingPortalSession).not.toHaveBeenCalled()
	})

	it('returns 403 for a human member who is not an admin or owner', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[{ id: workspaceId, settings: { billing: { stripe_customer_id: 'cus_99' } } }],
			[{ role: 'member', type: 'human' }],
		]

		const res = await app.request(jsonCreate(workspaceId))

		expect(res.status).toBe(403)
		expect(createBillingPortalSession).not.toHaveBeenCalled()
	})

	it('returns 403 for an agent holding an admin role', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		const workspaceId = randomUUID()
		mockResults.selectQueue = [
			[{ id: workspaceId, settings: { billing: { stripe_customer_id: 'cus_99' } } }],
			[{ role: 'admin', type: 'agent' }],
		]

		const res = await app.request(jsonCreate(workspaceId))

		expect(res.status).toBe(403)
		expect(createBillingPortalSession).not.toHaveBeenCalled()
	})

	it('returns 404 when the workspace does not exist', async () => {
		const { app, mockResults } = createTestApp(billingRoutes, '/api/billing')
		mockResults.select = []

		const res = await app.request(jsonCreate(randomUUID()))

		expect(res.status).toBe(404)
	})

	it('returns 400 when return_url is not a URL', async () => {
		const { app } = createTestApp(billingRoutes, '/api/billing')

		const res = await app.request(jsonCreate(randomUUID(), { return_url: 'not a url' }))

		expect(res.status).toBe(400)
	})
})
