import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type Stripe from 'stripe'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/analytics/posthog', async () => {
	const actual = await vi.importActual<typeof import('../../lib/analytics/posthog')>(
		'../../lib/analytics/posthog',
	)
	return { ...actual, capturePosthogEvent: vi.fn(async () => {}) }
})

vi.mock('../../lib/stripe', async () => {
	const actual = await vi.importActual<typeof import('../../lib/stripe')>('../../lib/stripe')
	return {
		...actual,
		getStripeClient: vi.fn(() => ({}) as unknown),
		verifyStripeWebhook: vi.fn(),
	}
})

import { capturePosthogEvent } from '../../lib/analytics/posthog'
import { logger } from '../../lib/logger'
import { MASKIN_ARCHIVED_STARTER_349_PRICE_ID, verifyStripeWebhook } from '../../lib/stripe'
import stripeWebhookRoutes from '../../routes/stripe-webhook'
import { createTestApp } from '../setup'

// Plan-shaped deliveries now write an audit `events` row, which resolves the
// shared 'Stripe' system actor (and its workspace membership) first. The mock
// DB falls back to the static `select` result once `selectQueue` is drained,
// so seeding it with an actor row lets those two extra reads resolve without
// every test having to queue them. Rows already queued are unaffected.
const STRIPE_SYSTEM_ACTOR = [{ id: '00000000-0000-4000-8000-0000000000aa' }]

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
	STRIPE_PRICE_LINKEDIN_IDENTITY: 'price_linkedin',
}

const setupEnv = () => {
	for (const [k, v] of Object.entries(VALID_ENV)) process.env[k] = v
}
const clearEnv = () => {
	for (const k of Object.keys(VALID_ENV)) delete process.env[k]
}

beforeEach(() => {
	vi.mocked(verifyStripeWebhook).mockReset()
	vi.mocked(capturePosthogEvent).mockClear()
	clearEnv()
	setupEnv()
})

function postWebhook(app: { request: (req: Request) => Promise<Response> }, body: object) {
	return app.request(
		new Request('http://localhost/api/webhooks/stripe', {
			method: 'POST',
			headers: { 'stripe-signature': 't=1,v1=abc' },
			body: JSON.stringify(body),
		}),
	)
}

type WorkspaceUpdate = { settings: { billing: Record<string, unknown> } }
function findWorkspaceUpdate(updates: unknown[]): WorkspaceUpdate {
	const match = updates.find(
		(u): u is WorkspaceUpdate =>
			!!u && typeof u === 'object' && 'settings' in (u as Record<string, unknown>),
	)
	if (!match) throw new Error('expected a workspace settings update; got none')
	return match
}

describe('POST /api/webhooks/stripe', () => {
	it('returns 401 when stripe-signature header is missing', async () => {
		const { app } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const res = await app.request(
			new Request('http://localhost/api/webhooks/stripe', {
				method: 'POST',
				body: '{}',
			}),
		)
		expect(res.status).toBe(401)
	})

	it('returns 401 when signature verification throws', async () => {
		const { app } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		vi.mocked(verifyStripeWebhook).mockImplementation(() => {
			throw new Error('bad signature')
		})
		const res = await postWebhook(app, {})
		expect(res.status).toBe(401)
	})

	it('acks events outside the handled allowlist', async () => {
		const { app } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_skip',
			type: 'charge.succeeded',
			data: { object: {} },
		} as unknown as Stripe.Event)
		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body).toMatchObject({ skipped: true })
	})

	it('acks events that cannot be linked to a workspace', async () => {
		const { app } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_orphan',
			type: 'invoice.paid',
			data: { object: { metadata: null } },
		} as unknown as Stripe.Event)
		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body).toMatchObject({ skipped: true, reason: 'no_workspace' })
	})

	it('falls back to settings.billing.stripe_customer_id when event has no metadata.workspace_id', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		// 1st select = resolver fallback (filtered lookup by stripe_customer_id),
		// 2nd select = applyEvent reading the workspace settings.
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[{ id: workspaceId }],
			[{ id: workspaceId, settings: { billing: { plan: 'pro', status: 'active' } } }],
		]
		mockResults.insertQueue = [[{ id: 'claim-fallback' }]]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_fallback',
			type: 'invoice.paid',
			data: { object: { customer: 'cus_fb', metadata: null } },
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		// The apply-handler ran (status flipped to active via invoice.paid) — proves
		// the resolver fallback returned the workspace, not a no_workspace skip.
		const update = calls.updates.find(
			(u): u is { settings: { billing: { status: string } } } =>
				!!u && typeof u === 'object' && 'settings' in (u as Record<string, unknown>),
		)
		expect(update?.settings.billing.status).toBe('active')
	})

	it('writes plan + customer/subscription to settings.billing on checkout.session.completed', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		// Claim insert succeeds; then the apply-handler select returns the workspace.
		mockResults.insertQueue = [[{ id: 'claim-1' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [[{ id: workspaceId, settings: {} }]]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_checkout_1',
			type: 'checkout.session.completed',
			data: {
				object: {
					client_reference_id: workspaceId,
					customer: 'cus_42',
					subscription: 'sub_42',
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing).toMatchObject({
			stripe_customer_id: 'cus_42',
			stripe_subscription_id: 'sub_42',
			status: 'active',
		})
	})

	it('clears stale period_end on checkout.session.completed so the re-subscribe banner does not show', async () => {
		// Re-subscriber: their previous Pro period ended (period_end in the past).
		// checkout.session.completed arrives before customer.subscription.created; the
		// stale period bounds must be cleared so the billing route falls back to a
		// future estimate rather than returning period_resets_in_ms=0.
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-stale' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'pro',
							status: 'canceled',
							period_start: 1_700_000_000,
							period_end: 1_702_592_000, // past timestamp
							stripe_subscription_id: 'sub_old',
						},
					},
				},
			],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_checkout_restarter',
			type: 'checkout.session.completed',
			data: {
				object: {
					client_reference_id: workspaceId,
					customer: 'cus_new',
					subscription: 'sub_new',
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing).toMatchObject({
			stripe_customer_id: 'cus_new',
			stripe_subscription_id: 'sub_new',
			status: 'active',
			period_start: null,
			period_end: null,
		})
	})

	it('preserves a future period_end from an out-of-order customer.subscription.created on checkout.session.completed', async () => {
		// Out-of-order delivery: customer.subscription.created arrived before
		// checkout.session.completed and already set a future period_end. The
		// checkout handler must NOT clear valid future period data.
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		// A future period_end (year 2099 in Unix seconds)
		const futurePeriodEnd = 4_070_908_800
		mockResults.insertQueue = [[{ id: 'claim-future' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'pro',
							status: 'active',
							period_start: 1_700_000_000,
							period_end: futurePeriodEnd,
							stripe_subscription_id: 'sub_42',
						},
					},
				},
			],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_checkout_oo',
			type: 'checkout.session.completed',
			data: {
				object: {
					client_reference_id: workspaceId,
					customer: 'cus_42',
					subscription: 'sub_42',
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing).toMatchObject({
			status: 'active',
			period_end: futurePeriodEnd,
		})
	})

	it('writes plan + cap on customer.subscription.updated', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-2' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [[{ id: workspaceId, settings: {} }]]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_sub_upd',
			type: 'customer.subscription.updated',
			data: {
				object: {
					id: 'sub_99',
					customer: 'cus_99',
					status: 'active',
					current_period_start: 1_700_000_000,
					current_period_end: 1_702_592_000,
					metadata: { workspace_id: workspaceId },
					items: { data: [{ price: { id: 'price_team' } }] },
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing).toMatchObject({
			plan: 'team',
			stripe_customer_id: 'cus_99',
			stripe_subscription_id: 'sub_99',
			status: 'active',
			hard_cap_usd_cents: 20_000,
			period_start: 1_700_000_000,
			period_end: 1_702_592_000,
		})
		// Legacy price: no seats are written, so the old cap stays in force.
		expect(update.settings.billing.seats).toBeUndefined()
	})

	it('stores the paid seats on customer.subscription.updated for a per-seat price', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-seats' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [[{ id: workspaceId, settings: {} }]]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_sub_seats',
			type: 'customer.subscription.updated',
			data: {
				object: {
					id: 'sub_seats',
					customer: 'cus_seats',
					status: 'active',
					current_period_start: 1_700_000_000,
					current_period_end: 1_702_592_000,
					metadata: { workspace_id: workspaceId },
					// Ultra base (three users) + two extra users = 5 paid seats.
					items: {
						data: [
							{ price: { id: 'price_ultra_base' }, quantity: 1 },
							{ price: { id: 'price_ultra_seat' }, quantity: 2 },
						],
					},
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing).toMatchObject({ plan: 'ultra', seats: 5 })
	})

	it('writes the code Pro cap even when MASKIN_PRO_HARD_CAP_USD_CENTS holds an old value', async () => {
		// Regression: prod's Pro cap env pinned paying workspaces at $20 (2000)
		// because every subscription event rewrote the stored cap from it.
		const PRO_CAP_ENV = 'MASKIN_PRO_HARD_CAP_USD_CENTS'
		process.env[PRO_CAP_ENV] = '2000'
		try {
			const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
			const workspaceId = randomUUID()
			mockResults.insertQueue = [[{ id: 'claim-pro-cap' }]]
			mockResults.select = STRIPE_SYSTEM_ACTOR
			mockResults.selectQueue = [
				[{ id: workspaceId, settings: { billing: { plan: 'pro', hard_cap_usd_cents: 2_000 } } }],
			]

			vi.mocked(verifyStripeWebhook).mockReturnValue({
				id: 'evt_sub_pro_cap',
				type: 'customer.subscription.updated',
				data: {
					object: {
						id: 'sub_pro',
						customer: 'cus_pro',
						status: 'active',
						current_period_start: 1_700_000_000,
						current_period_end: 1_702_592_000,
						metadata: { workspace_id: workspaceId },
						items: { data: [{ price: { id: 'price_pro' } }] },
					},
				},
			} as unknown as Stripe.Event)

			const res = await postWebhook(app, {})
			expect(res.status).toBe(200)
			const update = findWorkspaceUpdate(calls.updates)
			expect(update.settings.billing).toMatchObject({ plan: 'pro', hard_cap_usd_cents: 4_900 })
		} finally {
			delete process.env[PRO_CAP_ENV]
		}
	})

	it('downgrades an unentitled workspace to trial on customer.subscription.deleted', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-3' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: { plan: 'team', status: 'active', stripe_subscription_id: 'sub_x' },
					},
				},
			],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_sub_del',
			type: 'customer.subscription.deleted',
			data: {
				object: {
					id: 'sub_x',
					customer: 'cus_x',
					status: 'canceled',
					canceled_at: 1_700_001_000,
					metadata: { workspace_id: workspaceId },
					items: { data: [{ price: { id: 'price_team' } }] },
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const update = findWorkspaceUpdate(calls.updates)
		// NOT 'enterprise'. That plan sits at the top of PLAN_TIER_ORDER with null
		// (unlimited) seat and ownership caps, so writing it here let any
		// workspace self-grant unlimited seats + unlimited workspace ownership
		// by cancelling its subscription. It also routes nowhere — 'enterprise' is
		// excluded from MASKIN_PLAN_ROUTED_PLANS, so the workspace could start
		// no sessions at all. Unentitled cancellations land on 'trial'.
		expect(update.settings.billing).toMatchObject({
			plan: 'trial',
			stripe_subscription_id: null,
			status: 'canceled',
		})
	})

	it('clears the paid seats on customer.subscription.deleted', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-seats-del' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'pro',
							status: 'active',
							seats: 5,
							stripe_subscription_id: 'sub_seats_del',
						},
					},
				},
			],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_sub_seats_del',
			type: 'customer.subscription.deleted',
			data: {
				object: {
					id: 'sub_seats_del',
					customer: 'cus_seats_del',
					status: 'canceled',
					canceled_at: 1_700_001_000,
					metadata: { workspace_id: workspaceId },
					items: { data: [{ price: { id: 'price_pro_seat' }, quantity: 5 }] },
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing.plan).toBe('trial')
		expect(update.settings.billing.seats).toBeUndefined()
	})

	it('downgrades a enterprise-entitled workspace to enterprise on customer.subscription.deleted', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-3b' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					enterpriseGranted: true,
					settings: {
						billing: { plan: 'team', status: 'active', stripe_subscription_id: 'sub_y' },
					},
				},
			],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_sub_del_entitled',
			type: 'customer.subscription.deleted',
			data: {
				object: {
					id: 'sub_y',
					customer: 'cus_y',
					status: 'canceled',
					canceled_at: 1_700_001_000,
					metadata: { workspace_id: workspaceId },
					items: { data: [{ price: { id: 'price_team' } }] },
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing).toMatchObject({
			plan: 'enterprise',
			stripe_subscription_id: null,
			status: 'canceled',
		})
	})

	it('flips status to past_due on invoice.payment_failed', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-4' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[{ id: workspaceId, settings: { billing: { plan: 'pro', status: 'active' } } }],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_inv_failed',
			type: 'invoice.payment_failed',
			data: {
				object: {
					customer: 'cus_y',
					metadata: { workspace_id: workspaceId },
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing).toMatchObject({ plan: 'pro', status: 'past_due' })
	})

	it('leaves the plan alone when an auto top-up invoice is declined', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-topup-failed' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[{ id: workspaceId, settings: { billing: { plan: 'pro', status: 'active' } } }],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_topup_failed',
			type: 'invoice.payment_failed',
			data: {
				object: {
					customer: 'cus_y',
					metadata: { workspace_id: workspaceId, kind: 'auto_top_up' },
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const workspaceUpdates = calls.updates.filter(
			(u) => !!u && typeof u === 'object' && 'settings' in (u as Record<string, unknown>),
		)
		expect(workspaceUpdates).toHaveLength(0)
	})

	// ---- Billing period fixtures ---------------------------------------------------------------
	// REAL bodies: the 30 Nov renewal (evt_1UhTAFK6EV92oY0mvJhTGlwM, invoice.paid), the 30 Nov
	// subscription update (evt_1UhSDaK6EV92oY0m1LtnVPG2) and the 7 Nov retried renewal
	// (evt_1UZHXfK6EV92oY0mfzZZRUVr, invoice.paid) are the events of the production webhook endpoint
	// (API version 2019-10-17), read from Stripe's event log with customer name, email, address and
	// invoice URLs scrubbed and the workspace id replaced. They live in
	// fixtures/stripe-events-2019-10-17.json. Caveat: the event log returns the body with newer
	// fields beside the old ones (price and pricing next to plan, a parent block), so these do not
	// prove a line with `plan` and no `price`. The helpers below (line2019, invoice2019,
	// subscription2019) are HAND-BUILT for that plan-only shape and for the cases no event exists
	// for (first invoice, plan change with proration, add-on line alone), and say so in each test.
	const REAL_EVENTS = JSON.parse(
		readFileSync(new URL('../fixtures/stripe-events-2019-10-17.json', import.meta.url), 'utf8'),
	) as Record<string, { type: string; data: { object: Record<string, unknown> } }>
	const realObject = (eventId: string): Record<string, unknown> =>
		structuredClone(REAL_EVENTS[eventId].data.object)
	const REAL_SUB = 'sub_1UASp7K6EV92oY0mDuWUReyz'
	/** The production Pro price (archived, still on the subscription) and the LinkedIn add-on price. */
	const usePurchasedPrices = () => {
		process.env.STRIPE_PRICE_PRO = 'price_1UGytuK6EV92oY0mEGsJONj2'
		process.env.STRIPE_PRICE_LINKEDIN_IDENTITY = 'price_1UBu2bK6EV92oY0mNJFDiOEu'
	}
	const PERIOD_OCT = { start: 1_793_443_941, end: 1_796_035_941 } // 31 Oct to 30 Nov
	const PERIOD_NOV = { start: 1_796_035_941, end: 1_798_714_341 } // 30 Nov to 31 Dec
	const PERIOD_SEP = { start: 1_790_765_541, end: 1_793_443_941 } // 30 Sep to 31 Oct

	/** One invoice line in the 2019-10-17 shape: the plan under `plan`, the item under `subscription_item`. */
	const line2019 = (planId: string, period: { start: number; end: number }, proration = false) => ({
		id: `il_${planId}_${period.start}`,
		object: 'line_item',
		type: 'subscription',
		proration,
		period: { start: period.start, end: period.end },
		plan: { id: planId, object: 'plan' },
		subscription: 'sub_plan',
		subscription_item: `si_${planId}`,
		quantity: 1,
	})

	/** An invoice.paid object in the 2019-10-17 shape: the invoice-level period is the one billed. */
	const invoice2019 = (
		billingReason: string,
		invoicePeriod: { start: number; end: number },
		lines: unknown[],
	) => ({
		id: 'in_1UhSDZK6EV92oY0m6qYyF3S0',
		object: 'invoice',
		billing_reason: billingReason,
		subscription: 'sub_plan',
		period_start: invoicePeriod.start,
		period_end: invoicePeriod.end,
		lines: { object: 'list', data: lines },
	})

	type BillingAudit = Record<string, unknown>

	/** Delivers one event against a workspace holding `billing`; returns the stored billing and the audit data. */
	async function deliver(
		type: 'invoice.paid' | 'customer.subscription.updated',
		billing: Record<string, unknown>,
		object: Record<string, unknown>,
	) {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-period' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[{ id: workspaceId, settings: { billing: { plan: 'pro', status: 'active', ...billing } } }],
		]
		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: `evt_${randomUUID()}`,
			type,
			data: {
				object: {
					...object,
					// The real invoice bodies carry no workspace id at the top (production finds the
					// workspace by customer id); the test workspace is named here instead.
					metadata: {
						...(object.metadata as Record<string, unknown> | undefined),
						workspace_id: workspaceId,
					},
				},
			},
		} as unknown as Stripe.Event)
		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const audit = calls.inserts.find(
			(i): i is { data: BillingAudit } =>
				!!i &&
				typeof i === 'object' &&
				(i as Record<string, unknown>).action === 'workspace_billing_updated',
		)
		return { billing: findWorkspaceUpdate(calls.updates).settings.billing, audit: audit?.data }
	}

	const stored = (period: { start: number; end: number }, subscriptionId = 'sub_plan') => ({
		stripe_subscription_id: subscriptionId,
		period_start: period.start,
		period_end: period.end,
	})
	const planLine = (period: { start: number; end: number }) => line2019('price_pro_seat', period)

	it('30 Nov renewal (real event): stores the plan line period, not the invoice period, and audits it', async () => {
		usePurchasedPrices()
		// The paid event reaches a workspace still holding the previous period (31 Oct to 30 Nov).
		const invoice = realObject('evt_1UhTAFK6EV92oY0mvJhTGlwM')
		// Guard on the fixture itself: the invoice-level period is the one just billed.
		expect([invoice.period_start, invoice.period_end]).toEqual([1_793_443_941, 1_796_035_941])
		const { billing, audit } = await deliver('invoice.paid', stored(PERIOD_OCT, REAL_SUB), invoice)
		expect(billing).toMatchObject({
			status: 'active',
			period_start: 1_796_035_941,
			period_end: 1_798_714_341,
		})
		expect(audit).toMatchObject({
			stripe_event_type: 'invoice.paid',
			period_start_before: 1_793_443_941,
			period_end_before: 1_796_035_941,
			period_start_after: 1_796_035_941,
			period_end_after: 1_798_714_341,
		})
	})

	it('30 Nov renewal (real event): the paid event after the subscription update keeps the new period', async () => {
		usePurchasedPrices()
		// Updated first (stored is the new period), paid an hour later.
		const { billing, audit } = await deliver(
			'invoice.paid',
			stored(PERIOD_NOV, REAL_SUB),
			realObject('evt_1UhTAFK6EV92oY0mvJhTGlwM'),
		)
		expect(billing).toMatchObject({ period_start: 1_796_035_941, period_end: 1_798_714_341 })
		expect(audit).toMatchObject({
			period_start_before: 1_796_035_941,
			period_start_after: 1_796_035_941,
			period_end_before: 1_798_714_341,
			period_end_after: 1_798_714_341,
		})
	})

	it('7 Nov retried renewal (real event): rolls a stale period forward from the plan line', async () => {
		usePurchasedPrices()
		const invoice = realObject('evt_1UZHXfK6EV92oY0mfzZZRUVr')
		expect([invoice.period_start, invoice.period_end]).toEqual([1_790_765_541, 1_793_443_941])
		const { billing, audit } = await deliver('invoice.paid', stored(PERIOD_SEP, REAL_SUB), invoice)
		expect(billing).toMatchObject({ period_start: 1_793_443_941, period_end: 1_796_035_941 })
		expect(audit).toMatchObject({
			period_start_before: 1_790_765_541,
			period_end_before: 1_793_443_941,
			period_start_after: 1_793_443_941,
			period_end_after: 1_796_035_941,
		})
	})

	it('7 Nov paid event (real) replayed after the 30 Nov period is stored: does not move the period back', async () => {
		usePurchasedPrices()
		const { billing } = await deliver(
			'invoice.paid',
			stored(PERIOD_NOV, REAL_SUB),
			realObject('evt_1UZHXfK6EV92oY0mfzZZRUVr'),
		)
		expect(billing).toMatchObject({ period_start: 1_796_035_941, period_end: 1_798_714_341 })
	})

	it('(hand-built) first invoice: the invoice period is one instant, the plan line carries the period', async () => {
		const first = { start: PERIOD_NOV.start, end: PERIOD_NOV.start }
		const { billing } = await deliver(
			'invoice.paid',
			{},
			invoice2019('subscription_create', first, [planLine(PERIOD_NOV)]),
		)
		expect(billing).toMatchObject({ period_start: 1_796_035_941, period_end: 1_798_714_341 })
	})

	it('(hand-built) first invoice: never writes a zero-length period', async () => {
		const first = { start: PERIOD_NOV.start, end: PERIOD_NOV.start }
		const { billing, audit } = await deliver(
			'invoice.paid',
			{},
			invoice2019('subscription_create', first, [planLine(first)]),
		)
		expect(billing.status).toBe('active')
		expect(billing.period_start).toBeUndefined()
		expect(billing.period_end).toBeUndefined()
		expect(audit).toMatchObject({ period_start_after: null, period_end_after: null })
	})

	it('(hand-built) replaces a stored zero-length period from a usable plan line', async () => {
		const { billing } = await deliver(
			'invoice.paid',
			{ period_start: PERIOD_NOV.start, period_end: PERIOD_NOV.start },
			invoice2019('subscription_cycle', PERIOD_OCT, [planLine(PERIOD_NOV)]),
		)
		expect(billing).toMatchObject({ period_start: 1_796_035_941, period_end: 1_798_714_341 })
	})

	it('(hand-built) add-on line: takes the period from the plan line, not the LinkedIn add-on line', async () => {
		// The add-on rides on the same subscription as an extra item and is listed first.
		const addonPeriod = { start: 1_796_500_000, end: 1_799_000_000 }
		const { billing } = await deliver(
			'invoice.paid',
			stored(PERIOD_OCT),
			invoice2019('subscription_cycle', PERIOD_OCT, [
				line2019('price_linkedin', addonPeriod),
				planLine(PERIOD_NOV),
			]),
		)
		expect(billing).toMatchObject({ period_start: 1_796_035_941, period_end: 1_798_714_341 })
	})

	it('(hand-built) add-on line alone: leaves the stored period unchanged', async () => {
		const { billing } = await deliver(
			'invoice.paid',
			stored(PERIOD_OCT),
			invoice2019('subscription_cycle', PERIOD_OCT, [line2019('price_linkedin', PERIOD_NOV)]),
		)
		expect(billing).toMatchObject({ period_start: 1_793_443_941, period_end: 1_796_035_941 })
	})

	it('(hand-built) plan change with a plan line: leaves the stored period alone, the subscription update owns it', async () => {
		// Before the gate, this plan line moved the start to the change instant.
		const midCycle = { start: 1_797_000_000, end: PERIOD_NOV.end }
		const { billing } = await deliver(
			'invoice.paid',
			stored(PERIOD_NOV),
			invoice2019('subscription_update', { start: 1_797_000_000, end: 1_797_000_000 }, [
				line2019('price_starter_seat', midCycle, true),
				line2019('price_pro_seat', midCycle, true),
				line2019('price_pro_seat', midCycle),
			]),
		)
		expect(billing).toMatchObject({ period_start: 1_796_035_941, period_end: 1_798_714_341 })
	})

	// 15 Dec: Mesh Firm changed plan mid-cycle (sub_1Uiwn9K6EV92oY0mHGDwET9c, in_1UmuQbK6EV92oY0mXZFyg7vI,
	// evt_1UmuQcK6EV92oY0mSZivYMGE paid, evt_1UmuQcK6EV92oY0mkJyMVK3n subscription updated). The Stripe
	// event log was not readable from this session, so both bodies are HAND-BUILT from the audit row and
	// the facts on the task: the one plan line has proration false and runs from the change instant to
	// the end of the running cycle, and the stored period is the one that began on 4 Dec.
	const PERIOD_DEC = { start: 1_796_391_891, end: 1_798_714_341 } // 4 Dec 13:44:51 to 31 Dec 10:52:21
	const DEC_15_CHANGE = { start: 1_797_336_117, end: 1_798_714_341 } // 15 Dec 12:01:57 to 31 Dec 10:52:21
	const planChangeInvoice = () => ({
		...invoice2019(
			'subscription_update',
			{ start: DEC_15_CHANGE.start, end: DEC_15_CHANGE.start },
			[planLine(DEC_15_CHANGE)],
		),
		id: 'in_1UmuQbK6EV92oY0mXZFyg7vI',
	})

	it('(hand-built) 15 Dec plan-change invoice: the stored period stays 4 Dec to 31 Dec and the audit shows no move', async () => {
		const { billing, audit } = await deliver(
			'invoice.paid',
			stored(PERIOD_DEC),
			planChangeInvoice(),
		)
		expect(billing).toMatchObject({
			status: 'active',
			period_start: 1_796_391_891,
			period_end: 1_798_714_341,
		})
		expect(audit).toMatchObject({
			period_start_before: 1_796_391_891,
			period_start_after: 1_796_391_891,
			period_end_before: 1_798_714_341,
			period_end_after: 1_798_714_341,
		})
	})

	it('(hand-built) 15 Dec plan-change invoice with no stored period: stores none, it never invents one', async () => {
		const { billing } = await deliver('invoice.paid', {}, planChangeInvoice())
		expect(billing.period_start).toBeUndefined()
		expect(billing.period_end).toBeUndefined()
	})

	it('(hand-built) 15 Dec subscription update: keeps the period of the running cycle', async () => {
		const { billing } = await deliver(
			'customer.subscription.updated',
			stored(PERIOD_DEC),
			subscription2019(PERIOD_DEC),
		)
		expect(billing).toMatchObject({ period_start: 1_796_391_891, period_end: 1_798_714_341 })
	})

	it('(hand-built) manual and threshold invoices: leave the stored period alone, like a plan change', async () => {
		for (const reason of ['manual', 'subscription_threshold', 'upcoming']) {
			const { billing } = await deliver(
				'invoice.paid',
				stored(PERIOD_OCT),
				invoice2019(reason, PERIOD_OCT, [planLine(PERIOD_NOV)]),
			)
			expect(billing).toMatchObject({ period_start: 1_793_443_941, period_end: 1_796_035_941 })
		}
	})

	it('(hand-built) plan change with proration lines only: leaves the stored period unchanged', async () => {
		const midCycle = { start: 1_797_000_000, end: PERIOD_NOV.end }
		const { billing } = await deliver(
			'invoice.paid',
			stored(PERIOD_NOV),
			invoice2019('subscription_update', { start: 1_797_000_000, end: 1_797_000_000 }, [
				line2019('price_starter_seat', midCycle, true),
				line2019('price_pro_seat', midCycle, true),
			]),
		)
		expect(billing).toMatchObject({ period_start: 1_796_035_941, period_end: 1_798_714_341 })
	})

	it('(hand-built) leaves the period alone when the invoice belongs to another subscription', async () => {
		const { billing } = await deliver('invoice.paid', stored(PERIOD_OCT), {
			...invoice2019('subscription_cycle', PERIOD_OCT, [planLine(PERIOD_NOV)]),
			subscription: 'sub_other',
		})
		expect(billing).toMatchObject({ period_start: 1_793_443_941, period_end: 1_796_035_941 })
	})

	it('(hand-built) newer shape: reads the period from a line with the price under pricing and a parent block', async () => {
		// API versions from March 2025: no `subscription`, no `plan`; the price sits under `pricing`.
		const { billing } = await deliver('invoice.paid', stored(PERIOD_OCT), {
			id: 'in_newer_shape',
			object: 'invoice',
			billing_reason: 'subscription_cycle',
			period_start: PERIOD_OCT.start,
			period_end: PERIOD_OCT.end,
			parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_plan' } },
			lines: {
				data: [
					{
						id: 'il_newer',
						period: PERIOD_NOV,
						pricing: { price_details: { price: 'price_pro_seat' } },
						parent: {
							type: 'subscription_item_details',
							subscription_item_details: {
								proration: false,
								subscription: 'sub_plan',
								subscription_item: 'si_newer',
							},
						},
					},
				],
			},
		})
		expect(billing).toMatchObject({ period_start: 1_796_035_941, period_end: 1_798_714_341 })
	})

	/** A subscription in the 2019-10-17 shape: the period sits on the subscription, the item has a plan. */
	const subscription2019 = (period: { start: number; end: number }) => ({
		id: 'sub_plan',
		object: 'subscription',
		customer: 'cus_period',
		status: 'active',
		current_period_start: period.start,
		current_period_end: period.end,
		items: {
			data: [
				{
					id: 'si_plan',
					plan: { id: 'price_pro_seat' },
					price: { id: 'price_pro_seat' },
					quantity: 1,
				},
			],
		},
	})

	it('30 Nov subscription.updated (real event): moves a stale period forward and audits it', async () => {
		usePurchasedPrices()
		const { billing, audit } = await deliver(
			'customer.subscription.updated',
			stored(PERIOD_OCT, REAL_SUB),
			realObject('evt_1UhSDaK6EV92oY0m1LtnVPG2'),
		)
		expect(billing).toMatchObject({ period_start: 1_796_035_941, period_end: 1_798_714_341 })
		expect(audit).toMatchObject({
			period_start_before: 1_793_443_941,
			period_end_before: 1_796_035_941,
			period_start_after: 1_796_035_941,
			period_end_after: 1_798_714_341,
		})
	})

	it('30 Nov subscription.updated (real event): replayed after the paid event changes nothing', async () => {
		usePurchasedPrices()
		const { billing } = await deliver(
			'customer.subscription.updated',
			stored(PERIOD_NOV, REAL_SUB),
			realObject('evt_1UhSDaK6EV92oY0m1LtnVPG2'),
		)
		expect(billing).toMatchObject({ period_start: 1_796_035_941, period_end: 1_798_714_341 })
	})

	it('subscription.updated (hand-built, plan item only): moves a stale period forward and audits it', async () => {
		const { billing, audit } = await deliver(
			'customer.subscription.updated',
			stored(PERIOD_OCT),
			subscription2019(PERIOD_NOV),
		)
		expect(billing).toMatchObject({ period_start: 1_796_035_941, period_end: 1_798_714_341 })
		expect(audit).toMatchObject({
			period_start_before: 1_793_443_941,
			period_end_before: 1_796_035_941,
			period_start_after: 1_796_035_941,
			period_end_after: 1_798_714_341,
		})
	})

	it('subscription.updated: a late older event does not move the period back', async () => {
		const { billing } = await deliver(
			'customer.subscription.updated',
			stored(PERIOD_NOV),
			subscription2019(PERIOD_OCT),
		)
		expect(billing).toMatchObject({ period_start: 1_796_035_941, period_end: 1_798_714_341 })
	})

	it('subscription.updated: a zero-length period is never written', async () => {
		const { billing } = await deliver(
			'customer.subscription.updated',
			stored(PERIOD_OCT),
			subscription2019({ start: PERIOD_NOV.start, end: PERIOD_NOV.start }),
		)
		expect(billing).toMatchObject({ period_start: 1_793_443_941, period_end: 1_796_035_941 })
	})

	it('subscription.updated, newer shape: reads the period from the plan item', async () => {
		// API versions from March 2025 carry the period on the items, none on the subscription.
		const { billing } = await deliver('customer.subscription.updated', stored(PERIOD_OCT), {
			id: 'sub_plan',
			customer: 'cus_period',
			status: 'active',
			items: {
				data: [
					{
						id: 'si_addon',
						price: { id: 'price_linkedin' },
						current_period_start: 1_796_500_000,
						current_period_end: 1_799_000_000,
					},
					{
						id: 'si_plan',
						price: { id: 'price_pro_seat' },
						quantity: 1,
						current_period_start: PERIOD_NOV.start,
						current_period_end: PERIOD_NOV.end,
					},
				],
			},
		})
		expect(billing).toMatchObject({ period_start: 1_796_035_941, period_end: 1_798_714_341 })
	})

	it('marks the webhook_deliveries claim as processed on success', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-mark' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [[{ id: workspaceId, settings: {} }]]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_mark',
			type: 'invoice.paid',
			data: { object: { metadata: { workspace_id: workspaceId } } },
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		// Without marking processedAt, the WebhookDeliveriesReconciler deletes the
		// claim 15m after receipt, collapsing the idempotency window from Stripe's
		// ~3-day retry envelope down to 15m and letting late retries re-apply
		// stale state mutations.
		const claimUpdate = calls.updates.find(
			(u): u is { processedAt: Date } =>
				!!u && typeof u === 'object' && 'processedAt' in (u as Record<string, unknown>),
		)
		expect(claimUpdate?.processedAt).toBeInstanceOf(Date)
	})

	it('preserves fields across interleaved deliveries (lost-update regression)', async () => {
		// Two Stripe webhooks for the same workspace land within seconds:
		//   delivery A: customer.subscription.created — writes plan, hard_cap_usd_cents, period_start
		//   delivery B: checkout.session.completed   — writes stripe_customer_id, stripe_subscription_id, status
		// Without SELECT … FOR UPDATE inside a transaction, B can read settings
		// before A's UPDATE commits, mutate its own slice, and clobber A's plan
		// + cap on UPDATE. With the fix in place, B's transaction blocks on the
		// row lock until A commits, then re-reads the merged state — so its
		// final UPDATE carries both A's and B's fields.
		//
		// The mock DB can't simulate Postgres locking, so we model the expected
		// post-lock behaviour: B's select returns the settings A committed, and
		// we assert B's UPDATE preserves A's plan/cap alongside its own writes.
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()

		// Two claims (one per delivery) and two selects: A reads {}, B reads
		// the billing slice A would have committed.
		// Each delivery inserts twice: the webhook_deliveries claim, then the
		// audit events row. Without the events slots, delivery B's claim would
		// shift delivery A's events result, read as 0 rows, and be dropped as a
		// duplicate before it ever wrote.
		mockResults.insertQueue = [
			[{ id: 'claim-a' }],
			[{ id: 'evt-a' }],
			[{ id: 'claim-b' }],
			[{ id: 'evt-b' }],
		]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		// Both deliveries write an audit row, and resolving the system actor
		// costs two extra selects each — spelled out here so delivery B's
		// workspace row isn't consumed by delivery A's actor lookup.
		mockResults.selectQueue = [
			[{ id: workspaceId, settings: {} }],
			STRIPE_SYSTEM_ACTOR,
			[{ workspaceId }],
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'team',
							status: 'active',
							hard_cap_usd_cents: 20_000,
							period_start: 1_700_000_000,
							stripe_subscription_id: 'sub_42',
							stripe_customer_id: 'cus_42',
						},
					},
				},
			],
			STRIPE_SYSTEM_ACTOR,
			[{ workspaceId }],
		]

		vi.mocked(verifyStripeWebhook)
			.mockReturnValueOnce({
				id: 'evt_sub_created',
				type: 'customer.subscription.created',
				data: {
					object: {
						id: 'sub_42',
						customer: 'cus_42',
						status: 'active',
						current_period_start: 1_700_000_000,
						metadata: { workspace_id: workspaceId },
						items: { data: [{ price: { id: 'price_team' } }] },
					},
				},
			} as unknown as Stripe.Event)
			.mockReturnValueOnce({
				id: 'evt_checkout',
				type: 'checkout.session.completed',
				data: {
					object: {
						client_reference_id: workspaceId,
						customer: 'cus_42',
						subscription: 'sub_42',
					},
				},
			} as unknown as Stripe.Event)

		const resA = await postWebhook(app, {})
		expect(resA.status).toBe(200)
		const resB = await postWebhook(app, {})
		expect(resB.status).toBe(200)

		const workspaceUpdates = calls.updates.filter(
			(u): u is WorkspaceUpdate =>
				!!u && typeof u === 'object' && 'settings' in (u as Record<string, unknown>),
		)
		expect(workspaceUpdates).toHaveLength(2)
		// The final write must merge A's plan/cap with B's customer/subscription —
		// the lost-update bug would surface here as plan='trial' or missing cap.
		expect(workspaceUpdates[1]?.settings.billing).toMatchObject({
			plan: 'team',
			hard_cap_usd_cents: 20_000,
			period_start: 1_700_000_000,
			stripe_customer_id: 'cus_42',
			stripe_subscription_id: 'sub_42',
			status: 'active',
		})
	})

	it('credits the balance on a mode:payment credit_topup checkout, without touching plan/status/period_*', async () => {
		// The specific collision risk: a payment-mode checkout.session.completed
		// must never fall into the subscription-mirroring branch below it.
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [
			[{ id: 'claim-topup' }], // webhook delivery claim
			[{ id: 'ledger-topup-1' }], // workspace_credit_ledger claim
			[{ id: 'system-actor-topup' }], // create Stripe system actor (not found → created)
			[], // create workspace member row for the system actor
			[], // events insert
		]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'pro',
							status: 'active',
							hard_cap_usd_cents: 4_900,
							period_start: 1_700_000_000,
							period_end: 1_702_592_000,
							stripe_customer_id: 'cus_existing',
							stripe_subscription_id: 'sub_existing',
							credit_balance_cents: 1_000,
						},
					},
				},
			],
			[], // system actor lookup — not found
			[], // workspace member lookup — not found
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_credit_topup',
			type: 'checkout.session.completed',
			data: {
				object: {
					id: 'cs_credit_1',
					mode: 'payment',
					client_reference_id: workspaceId,
					metadata: { workspace_id: workspaceId, kind: 'credit_topup', amount_usd_cents: '2500' },
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)

		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing).toMatchObject({
			plan: 'pro',
			status: 'active',
			period_start: 1_700_000_000,
			period_end: 1_702_592_000,
			stripe_customer_id: 'cus_existing',
			stripe_subscription_id: 'sub_existing',
			credit_balance_cents: 3_500,
		})

		const eventInsert = calls.inserts.find(
			(i): i is { action: string; workspaceId: string } =>
				!!i &&
				typeof i === 'object' &&
				(i as Record<string, unknown>).action === 'workspace_credit_topup',
		)
		expect(eventInsert).toBeDefined()
		expect(eventInsert?.workspaceId).toBe(workspaceId)
	})

	it('credits normalized USD minor on a DKK direct-fulfil top-up (CTO pre-merge fix #4)', async () => {
		// `session.metadata.amount_usd_cents` is minor units in
		// `session.currency` (a legacy field name — see the currency-contract
		// comment in stripe-webhook.ts). A DKK 349 payment must credit ~5000 USD
		// cents (≈ $50), NOT 34900 USD cents (≈ $349).
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [
			[{ id: 'claim-topup-dkk' }],
			[{ id: 'ledger-topup-dkk' }],
			[{ id: 'system-actor-dkk' }],
			[],
			[],
		]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'pro',
							status: 'active',
							hard_cap_usd_cents: 4_900,
							period_start: 1_700_000_000,
							period_end: 1_702_592_000,
							stripe_customer_id: 'cus_existing',
							stripe_subscription_id: 'sub_existing',
							credit_balance_cents: 1_000,
						},
					},
				},
			],
			[],
			[],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_credit_topup_dkk',
			type: 'checkout.session.completed',
			data: {
				object: {
					id: 'cs_credit_dkk_1',
					mode: 'payment',
					currency: 'dkk',
					client_reference_id: workspaceId,
					metadata: { workspace_id: workspaceId, kind: 'credit_topup', amount_usd_cents: '34900' },
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)

		// 5000 (normalized USD cents) , no bonus; balance 1000 → 6000.
		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing).toMatchObject({ credit_balance_cents: 6_000 })

		const eventInsert = calls.inserts.find(
			(i): i is { data: { amount_cents: number } } =>
				!!i &&
				typeof i === 'object' &&
				(i as Record<string, unknown>).action === 'workspace_credit_topup',
		)
		expect(eventInsert?.data.amount_cents).toBe(5_000)
	})

	it('credits a Free workspace top-up of 99 kr, keeps it on the Free plan and stores the customer', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [
			[{ id: 'claim-topup-free' }],
			[{ id: 'ledger-topup-free' }],
			[{ id: 'system-actor-free' }],
			[],
			[],
		]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[{ id: workspaceId, settings: { billing: { plan: 'trial', status: 'active' } } }],
			[],
			[],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_credit_topup_free',
			type: 'checkout.session.completed',
			data: {
				object: {
					id: 'cs_credit_free_1',
					mode: 'payment',
					currency: 'dkk',
					customer: 'cus_new_free',
					client_reference_id: workspaceId,
					// 99 kr in ore.
					metadata: { workspace_id: workspaceId, kind: 'credit_topup', amount_usd_cents: '9900' },
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)

		// 9900 ore at the 349 kr = $50 reference is 1418 USD cents, no bonus.
		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing).toMatchObject({
			plan: 'trial',
			status: 'active',
			credit_balance_cents: 1_418,
			stripe_customer_id: 'cus_new_free',
		})
	})

	it('credits exactly the amount paid on a USD $250 direct-fulfil top-up, no bonus', async () => {
		// The volume bonus was dropped (4 Dec 2026): a $250 top-up credits
		// 25000 USD cents, not 27500.
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [
			[{ id: 'claim-topup-growth' }],
			[{ id: 'ledger-topup-growth' }],
			[{ id: 'system-actor-growth' }],
			[],
			[],
		]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: { plan: 'pro', status: 'active', credit_balance_cents: 0 },
					},
				},
			],
			[],
			[],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_credit_topup_growth',
			type: 'checkout.session.completed',
			data: {
				object: {
					id: 'cs_credit_growth_1',
					mode: 'payment',
					currency: 'usd',
					client_reference_id: workspaceId,
					metadata: { workspace_id: workspaceId, kind: 'credit_topup', amount_usd_cents: '25000' },
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)

		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing).toMatchObject({ credit_balance_cents: 25_000 })
	})

	it('does not re-credit the balance when the same credit_topup checkout is redelivered', async () => {
		// Regression: the balance delta used to be applied before the ledger
		// claim, so the partial unique index on stripe_checkout_session_id
		// suppressed only the audit row while the money was credited again.
		// Stripe retries for ~3 days and two replay paths exist by design (the
		// dedup-claim fail-open, and a released claim after a failed
		// processed_at mark), so a redelivery must leave the balance untouched.
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [
			[{ id: 'claim-topup-replay' }], // webhook delivery claim
			[], // workspace_credit_ledger claim — CONFLICT, already credited
		]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'pro',
							status: 'active',
							credit_balance_cents: 3_500,
						},
					},
				},
			],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_credit_topup_replay',
			type: 'checkout.session.completed',
			data: {
				object: {
					id: 'cs_credit_1',
					mode: 'payment',
					client_reference_id: workspaceId,
					metadata: { workspace_id: workspaceId, kind: 'credit_topup', amount_usd_cents: '2500' },
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)

		// Balance unchanged — not 6_000.
		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing).toMatchObject({ credit_balance_cents: 3_500 })

		// And no duplicate audit event.
		const eventInsert = calls.inserts.find(
			(i) =>
				!!i &&
				typeof i === 'object' &&
				(i as Record<string, unknown>).action === 'workspace_credit_topup',
		)
		expect(eventInsert).toBeUndefined()
	})

	it('does not credit the balance when a credit_topup checkout carries an invalid amount', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-topup-bad' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: { billing: { plan: 'pro', status: 'active', credit_balance_cents: 1_000 } },
				},
			],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_credit_topup_bad',
			type: 'checkout.session.completed',
			data: {
				object: {
					id: 'cs_credit_bad',
					mode: 'payment',
					client_reference_id: workspaceId,
					metadata: { workspace_id: workspaceId, kind: 'credit_topup', amount_usd_cents: '-1' },
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing).toMatchObject({ credit_balance_cents: 1_000 })
	})

	it('short-circuits duplicate deliveries via webhook_deliveries dedup', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		// Empty insert result means onConflictDoNothing matched → duplicate path.
		mockResults.insertQueue = [[]]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_dup',
			type: 'invoice.paid',
			data: { object: { customer: 'cus_d', metadata: { workspace_id: workspaceId } } },
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body).toMatchObject({ duplicate: true })
		// And critically — no workspace update was attempted.
		expect(calls.updates).toHaveLength(0)
	})

	// ── LinkedIn Identity add-on ─────────────────────────────────────────
	// A trial workspace pays for the add-on through its own single-line
	// subscription, which arrives on the SAME Stripe customer as any plan
	// subscription. Every assertion below is about not confusing the two: the
	// failure mode is silent and expensive in both directions — a $49 add-on
	// read as a plan grants maskin_plan LLM routing nobody bought, and an
	// add-on cancellation read as a plan cancellation downgrades a paying
	// customer.
	it('records the add-on subscription without touching plan fields on checkout.session.completed', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-addon-checkout' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[{ id: workspaceId, settings: { billing: { plan: 'trial', status: 'active' } } }],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_addon_checkout',
			type: 'checkout.session.completed',
			data: {
				object: {
					client_reference_id: workspaceId,
					customer: 'cus_1',
					subscription: 'sub_addon',
					mode: 'subscription',
					metadata: { kind: 'linkedin_identity_addon', workspace_id: workspaceId },
				},
			},
		} as unknown as Stripe.Event)

		expect((await postWebhook(app, {})).status).toBe(200)
		const billing = findWorkspaceUpdate(calls.updates).settings.billing
		expect(billing.linkedin_addon_subscription_id).toBe('sub_addon')
		expect(billing.plan).toBe('trial')
		expect(billing.stripe_subscription_id).toBeUndefined()
	})

	it('does not overwrite the plan when an add-on subscription is created', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-addon-sub' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'pro',
							status: 'active',
							stripe_subscription_id: 'sub_plan',
							hard_cap_usd_cents: 4_900,
						},
					},
				},
			],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_addon_created',
			type: 'customer.subscription.created',
			data: {
				object: {
					id: 'sub_addon',
					status: 'active',
					metadata: { workspace_id: workspaceId, kind: 'linkedin_identity_addon' },
					items: { data: [{ id: 'si_addon', price: { id: 'price_linkedin' } }] },
				},
			},
		} as unknown as Stripe.Event)

		expect((await postWebhook(app, {})).status).toBe(200)
		const billing = findWorkspaceUpdate(calls.updates).settings.billing
		expect(billing.linkedin_addon_subscription_id).toBe('sub_addon')
		expect(billing.linkedin_addon_item_id).toBe('si_addon')
		// The plan subscription id, plan and cap must survive untouched.
		expect(billing.stripe_subscription_id).toBe('sub_plan')
		expect(billing.plan).toBe('pro')
		expect(billing.hard_cap_usd_cents).toBe(4900)
	})

	it('does not downgrade the plan when the add-on subscription is deleted', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-addon-del' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'pro',
							status: 'active',
							stripe_subscription_id: 'sub_plan',
							hard_cap_usd_cents: 4_900,
							linkedin_addon_subscription_id: 'sub_addon',
							linkedin_addon_item_id: 'si_addon',
						},
					},
				},
			],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_addon_deleted',
			type: 'customer.subscription.deleted',
			data: {
				object: {
					id: 'sub_addon',
					status: 'canceled',
					metadata: { workspace_id: workspaceId, kind: 'linkedin_identity_addon' },
					items: { data: [{ id: 'si_addon', price: { id: 'price_linkedin' } }] },
				},
			},
		} as unknown as Stripe.Event)

		expect((await postWebhook(app, {})).status).toBe(200)
		const billing = findWorkspaceUpdate(calls.updates).settings.billing
		expect(billing.plan).toBe('pro')
		expect(billing.status).toBe('active')
		expect(billing.hard_cap_usd_cents).toBe(4900)
		expect(billing.linkedin_addon_subscription_id).toBeNull()
		expect(billing.linkedin_addon_item_id).toBeNull()
	})

	it('still treats a real plan subscription as the plan', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-plan-sub' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'trial',
							linkedin_addon_subscription_id: 'sub_addon',
						},
					},
				},
			],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_plan_sub',
			type: 'customer.subscription.created',
			data: {
				object: {
					id: 'sub_plan',
					status: 'active',
					metadata: { workspace_id: workspaceId },
					items: { data: [{ id: 'si_plan', price: { id: 'price_pro' } }] },
				},
			},
		} as unknown as Stripe.Event)

		expect((await postWebhook(app, {})).status).toBe(200)
		const billing = findWorkspaceUpdate(calls.updates).settings.billing
		expect(billing.plan).toBe('pro')
		expect(billing.stripe_subscription_id).toBe('sub_plan')
	})

	// ── Five plans in kroner ─────────────────────────────────────────────
	// The kroner prices (STRIPE_PRICE_*_DKK) are the ones checkout sells and get
	// the plan's included amount at 7 kr per dollar. The two old dollar prices
	// (STRIPE_PRICE_PRO / STRIPE_PRICE_TEAM) stay mapped, with their old dollar
	// caps, until the one paying customer is moved by hand.
	function subscriptionEvent(
		workspaceId: string,
		type: 'customer.subscription.created' | 'customer.subscription.updated',
		items: Array<{ id?: string; quantity?: number; price: { id: string } }>,
	) {
		return {
			id: `evt_${type}_${items.map((i) => i.price.id).join('_')}`,
			type,
			data: {
				object: {
					id: 'sub_dkk',
					customer: 'cus_dkk',
					status: 'active',
					current_period_start: 1_700_000_000,
					current_period_end: 1_702_592_000,
					metadata: { workspace_id: workspaceId },
					items: { data: items },
				},
			},
		} as unknown as Stripe.Event
	}

	it.each([
		['price_starter_dkk', 'starter', 529],
		['price_pro_dkk', 'pro', 5_886],
		['price_team_dkk', 'team', 1_571],
		['price_ultra_dkk', 'ultra', 14_800],
	])('maps the kroner price %s to %s with the new stored cap %i', async (priceId, plan, cap) => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: `claim-dkk-${plan}` }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [[{ id: workspaceId, settings: {} }]]

		vi.mocked(verifyStripeWebhook).mockReturnValue(
			subscriptionEvent(workspaceId, 'customer.subscription.updated', [{ price: { id: priceId } }]),
		)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing).toMatchObject({
			plan,
			status: 'active',
			hard_cap_usd_cents: cap,
			stripe_subscription_id: 'sub_dkk',
		})
	})

	it('maps the archived Starter 349 price to Standard and writes its paid seats', async () => {
		// The one live trial subscription still sits on the archived Starter 349
		// price, with two seats plus the LinkedIn add-on. It must read as Standard
		// (its invoices and seat cap) before the CCO moves it.
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-archived-standard' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [[{ id: workspaceId, settings: {} }]]

		vi.mocked(verifyStripeWebhook).mockReturnValue(
			subscriptionEvent(workspaceId, 'customer.subscription.updated', [
				{ price: { id: MASKIN_ARCHIVED_STARTER_349_PRICE_ID }, quantity: 2 },
			]),
		)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing).toMatchObject({
			plan: 'standard',
			seats: 2,
			hard_cap_usd_cents: 1_043,
		})
	})

	it.each([
		['price_pro', 'pro', 4_900],
		['price_team', 'team', 20_000],
	])(
		'keeps the old dollar cap for the old dollar price %s (%s, %i)',
		async (priceId, plan, cap) => {
			const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
			const workspaceId = randomUUID()
			mockResults.insertQueue = [[{ id: `claim-usd-${plan}` }]]
			mockResults.select = STRIPE_SYSTEM_ACTOR
			mockResults.selectQueue = [[{ id: workspaceId, settings: {} }]]

			vi.mocked(verifyStripeWebhook).mockReturnValue(
				subscriptionEvent(workspaceId, 'customer.subscription.updated', [
					{ price: { id: priceId } },
				]),
			)

			const res = await postWebhook(app, {})
			expect(res.status).toBe(200)
			const update = findWorkspaceUpdate(calls.updates)
			expect(update.settings.billing).toMatchObject({ plan, hard_cap_usd_cents: cap })
		},
	)

	it('rewrites the stored cap when a subscription moves from the old dollar price to a kroner price', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-usd-to-dkk' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: { billing: { plan: 'pro', status: 'active', hard_cap_usd_cents: 4_900 } },
				},
			],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue(
			subscriptionEvent(workspaceId, 'customer.subscription.updated', [
				{ price: { id: 'price_pro_dkk' } },
			]),
		)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const update = findWorkspaceUpdate(calls.updates)
		expect(update.settings.billing).toMatchObject({ plan: 'pro', hard_cap_usd_cents: 5_886 })
	})

	it('finds the plan item when it is the second item and the LinkedIn add-on comes first', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-second-item' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [[{ id: workspaceId, settings: { billing: { plan: 'trial' } } }]]

		vi.mocked(verifyStripeWebhook).mockReturnValue(
			subscriptionEvent(workspaceId, 'customer.subscription.updated', [
				{ id: 'si_addon', price: { id: 'price_linkedin' } },
				{ id: 'si_plan', price: { id: 'price_ultra_dkk' } },
			]),
		)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		const billing = findWorkspaceUpdate(calls.updates).settings.billing
		// Read as the plan's subscription (not the add-on's): plan, cap and
		// subscription id are all written, and the add-on id is not.
		expect(billing).toMatchObject({
			plan: 'ultra',
			hard_cap_usd_cents: 14_800,
			stripe_subscription_id: 'sub_dkk',
		})
		expect(billing.linkedin_addon_subscription_id).toBeUndefined()
	})

	// ── LinkedIn add-on item id on plan events ───────────────────────────
	// The item id the quantity sync updates or deletes. The 4 Dec 2026 Mesh Firm
	// subscription was created with a plan price, so only this branch ran, and the
	// id of the old, canceled subscription's item stayed stored. The events below
	// are hand-built from the ids in the task (no Stripe access), not real bodies.
	describe('LinkedIn add-on item id on plan events', () => {
		const STALE_ITEM = 'si_VYTJ21066nXWvw'
		const LIVE_ITEM = 'si_VkRgHt2OeID7V1'
		const LIVE_SUB = 'sub_1Uiwn9K6EV92oY0mHGDwET9c'

		async function deliverPlanEvent(
			billing: Record<string, unknown>,
			items: Array<{ id: string; quantity?: number; price: { id: string } }>,
		) {
			const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
			const workspaceId = randomUUID()
			mockResults.insertQueue = [[{ id: 'claim-addon-item' }]]
			mockResults.select = STRIPE_SYSTEM_ACTOR
			mockResults.selectQueue = [
				[
					{
						id: workspaceId,
						settings: { billing: { plan: 'standard', status: 'active', ...billing } },
					},
				],
			]
			vi.mocked(verifyStripeWebhook).mockReturnValue({
				id: `evt_${randomUUID()}`,
				type: 'customer.subscription.created',
				data: {
					object: {
						id: LIVE_SUB,
						customer: 'cus_mesh',
						status: 'active',
						current_period_start: 1_796_391_891,
						current_period_end: 1_798_714_341,
						metadata: { workspace_id: workspaceId },
						items: { data: items },
					},
				},
			} as unknown as Stripe.Event)
			const res = await postWebhook(app, {})
			expect(res.status).toBe(200)
			return findWorkspaceUpdate(calls.updates).settings.billing
		}

		const planItem = { id: 'si_plan', quantity: 2, price: { id: 'price_standard_seat' } }
		const addonItem = { id: LIVE_ITEM, quantity: 1, price: { id: 'price_linkedin' } }

		it('4 Dec created event: replaces the stale stored item id with the live subscription add-on item', async () => {
			const billing = await deliverPlanEvent(
				{
					stripe_subscription_id: 'sub_1UASp7K6EV92oY0mDuWUReyz',
					linkedin_addon_item_id: STALE_ITEM,
				},
				[planItem, addonItem],
			)
			expect(billing.stripe_subscription_id).toBe(LIVE_SUB)
			expect(billing.linkedin_addon_item_id).toBe(LIVE_ITEM)
		})

		it('a plan subscription event refreshes the item id on an update too', async () => {
			const billing = await deliverPlanEvent(
				{ stripe_subscription_id: LIVE_SUB, linkedin_addon_item_id: STALE_ITEM },
				[planItem, addonItem],
			)
			expect(billing.linkedin_addon_item_id).toBe(LIVE_ITEM)
		})

		it('a workspace without the add-on keeps the item id null', async () => {
			const billing = await deliverPlanEvent({}, [planItem])
			expect(billing.linkedin_addon_item_id ?? null).toBeNull()
		})

		it('clears a stored item id when the plan subscription carries no add-on item', async () => {
			const billing = await deliverPlanEvent({ linkedin_addon_item_id: STALE_ITEM }, [planItem])
			expect(billing.linkedin_addon_item_id).toBeNull()
		})

		it('keeps the item id of an add-on that lives on its own subscription', async () => {
			const billing = await deliverPlanEvent(
				{ linkedin_addon_subscription_id: 'sub_addon', linkedin_addon_item_id: 'si_addon' },
				[planItem],
			)
			expect(billing.linkedin_addon_item_id).toBe('si_addon')
			expect(billing.linkedin_addon_subscription_id).toBe('sub_addon')
		})

		it('leaves the period logic alone: the plan period is still written', async () => {
			const billing = await deliverPlanEvent({}, [planItem, addonItem])
			expect(billing).toMatchObject({ period_start: 1_796_391_891, period_end: 1_798_714_341 })
		})
	})

	it('logs a loud error and leaves the plan and cap unchanged for an unknown price', async () => {
		const { app, mockResults, calls } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-unknown-price' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: { billing: { plan: 'pro', status: 'active', hard_cap_usd_cents: 5_886 } },
				},
			],
		]
		const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {})

		vi.mocked(verifyStripeWebhook).mockReturnValue(
			subscriptionEvent(workspaceId, 'customer.subscription.updated', [
				{ price: { id: 'price_mystery' } },
			]),
		)

		try {
			const res = await postWebhook(app, {})
			expect(res.status).toBe(200)
			expect(errorSpy).toHaveBeenCalledWith(
				'Stripe subscription has no known plan price - plan left unchanged',
				expect.objectContaining({
					workspaceId,
					subscriptionId: 'sub_dkk',
					priceIds: ['price_mystery'],
				}),
			)
			const update = findWorkspaceUpdate(calls.updates)
			expect(update.settings.billing).toMatchObject({ plan: 'pro', hard_cap_usd_cents: 5_886 })
		} finally {
			errorSpy.mockRestore()
		}
	})

	it('captures checkout_completed with plan, currency and from_trial for a first purchase', async () => {
		const { app, mockResults } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-checkout-trial' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[{ id: workspaceId, settings: { billing: { plan: 'trial', status: 'active' } } }],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_checkout_completed_trial',
			type: 'checkout.session.completed',
			data: {
				object: {
					id: 'cs_starter_1',
					mode: 'subscription',
					currency: 'dkk',
					amount_total: 9900,
					livemode: false,
					client_reference_id: workspaceId,
					customer: 'cus_42',
					subscription: 'sub_42',
					metadata: { workspace_id: workspaceId, plan: 'starter' },
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		expect(capturePosthogEvent).toHaveBeenCalledWith('checkout_completed', 'cus_42', {
			workspace_id: workspaceId,
			plan: 'starter',
			interval: 'month',
			amount_minor: 9900,
			currency: 'dkk',
			livemode: false,
			from_trial: true,
		})
	})

	it('captures checkout_completed with from_trial false when the workspace is already on a paid plan', async () => {
		const { app, mockResults } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-checkout-upgrade' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[{ id: workspaceId, settings: { billing: { plan: 'pro', status: 'active' } } }],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_checkout_completed_upgrade',
			type: 'checkout.session.completed',
			data: {
				object: {
					id: 'cs_ultra_1',
					mode: 'subscription',
					currency: 'dkk',
					amount_total: 149900,
					livemode: true,
					client_reference_id: workspaceId,
					customer: 'cus_42',
					subscription: 'sub_42',
					metadata: { workspace_id: workspaceId, plan: 'ultra' },
				},
			},
		} as unknown as Stripe.Event)

		const res = await postWebhook(app, {})
		expect(res.status).toBe(200)
		expect(capturePosthogEvent).toHaveBeenCalledWith('checkout_completed', 'cus_42', {
			workspace_id: workspaceId,
			plan: 'ultra',
			interval: 'month',
			amount_minor: 149900,
			currency: 'dkk',
			livemode: true,
			from_trial: false,
		})
	})

	it('does not capture checkout_completed for the LinkedIn add-on checkout', async () => {
		const { app, mockResults } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-checkout-addon-event' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[{ id: workspaceId, settings: { billing: { plan: 'trial', status: 'active' } } }],
		]

		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_checkout_addon_no_capture',
			type: 'checkout.session.completed',
			data: {
				object: {
					id: 'cs_addon_1',
					mode: 'subscription',
					currency: 'usd',
					client_reference_id: workspaceId,
					customer: 'cus_1',
					subscription: 'sub_addon',
					metadata: { kind: 'linkedin_identity_addon', workspace_id: workspaceId },
				},
			},
		} as unknown as Stripe.Event)

		expect((await postWebhook(app, {})).status).toBe(200)
		const names = vi.mocked(capturePosthogEvent).mock.calls.map((c) => c[0])
		expect(names).not.toContain('checkout_completed')
	})
})

// Billing events for the revenue tiles (bet "Product analytics for web and iPhone").
describe('billing analytics events', () => {
	const planPrice = (id: string, unit_amount: number, interval = 'month', interval_count = 1) => ({
		id,
		unit_amount,
		currency: 'dkk',
		recurring: { interval, interval_count },
	})

	const eventNames = () => vi.mocked(capturePosthogEvent).mock.calls.map((c) => c[0])
	const eventProps = (name: string) =>
		vi.mocked(capturePosthogEvent).mock.calls.find((c) => c[0] === name)?.[2]

	async function deliver(
		billing: Record<string, unknown> | null,
		event: Record<string, unknown>,
	): Promise<string> {
		const { app, mockResults } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		const workspaceId = randomUUID()
		mockResults.insertQueue = [[{ id: 'claim-billing-events' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [[{ id: workspaceId, settings: billing ? { billing } : {} }]]
		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: `evt_${randomUUID()}`,
			livemode: false,
			created: 1_700_000_000 + 3 * 86_400,
			...event,
		} as unknown as Stripe.Event)
		expect((await postWebhook(app, {})).status).toBe(200)
		return workspaceId
	}

	it('sends subscription_started and trial_converted when a trial workspace starts a plan', async () => {
		const workspaceId = randomUUID()
		const { app, mockResults } = createTestApp(stripeWebhookRoutes, '/api/webhooks/stripe')
		mockResults.insertQueue = [[{ id: 'claim-started' }]]
		mockResults.select = STRIPE_SYSTEM_ACTOR
		mockResults.selectQueue = [
			[
				{
					id: workspaceId,
					settings: {
						billing: {
							plan: 'trial',
							status: 'active',
							trial_state: 'started',
							period_start: 1_700_000_000,
						},
					},
				},
			],
		]
		vi.mocked(verifyStripeWebhook).mockReturnValue({
			id: 'evt_sub_created_billing',
			type: 'customer.subscription.created',
			livemode: false,
			created: 1_700_000_000 + 3 * 86_400 + 50,
			data: {
				object: {
					id: 'sub_new',
					customer: 'cus_new',
					status: 'active',
					metadata: { workspace_id: workspaceId },
					items: { data: [{ quantity: 1, price: planPrice('price_pro_dkk', 24900) }] },
				},
			},
		} as unknown as Stripe.Event)

		expect((await postWebhook(app, {})).status).toBe(200)
		expect(capturePosthogEvent).toHaveBeenCalledWith('subscription_started', workspaceId, {
			workspace_id: workspaceId,
			plan: 'pro',
			interval: 'month',
			amount_minor: 24900,
			currency: 'dkk',
			livemode: false,
			monthly_amount_minor: 24900,
		})
		expect(capturePosthogEvent).toHaveBeenCalledWith('trial_converted', workspaceId, {
			workspace_id: workspaceId,
			plan: 'pro',
			interval: 'month',
			amount_minor: 24900,
			currency: 'dkk',
			livemode: false,
			monthly_amount_minor: 24900,
			days_in_trial: 3,
		})
	})

	it('does not send trial_converted when the workspace was already on a paid plan', async () => {
		await deliver(
			{ plan: 'pro', status: 'active', stripe_subscription_id: 'sub_old' },
			{
				type: 'customer.subscription.created',
				data: {
					object: {
						id: 'sub_new2',
						customer: 'cus_1',
						status: 'active',
						metadata: { workspace_id: randomUUID() },
						items: { data: [{ price: planPrice('price_team_dkk', 54900) }] },
					},
				},
			},
		)
		expect(eventNames()).toContain('subscription_started')
		expect(eventNames()).not.toContain('trial_converted')
	})

	it('normalises a yearly price to a monthly value', async () => {
		await deliver(
			{ plan: 'trial', status: 'active' },
			{
				type: 'customer.subscription.created',
				data: {
					object: {
						id: 'sub_year',
						customer: 'cus_1',
						status: 'active',
						metadata: { workspace_id: randomUUID() },
						items: { data: [{ price: planPrice('price_pro_dkk', 249000, 'year') }] },
					},
				},
			},
		)
		expect(eventProps('subscription_started')).toMatchObject({
			interval: 'year',
			amount_minor: 249000,
			monthly_amount_minor: 20750,
		})
	})

	it('sends no subscription events for the LinkedIn add-on subscription', async () => {
		await deliver(
			{ plan: 'pro', status: 'active', stripe_subscription_id: 'sub_plan' },
			{
				type: 'customer.subscription.created',
				data: {
					object: {
						id: 'sub_addon_only',
						customer: 'cus_1',
						status: 'active',
						metadata: { workspace_id: randomUUID(), kind: 'linkedin_identity_addon' },
						items: { data: [{ price: planPrice('price_linkedin', 4900) }] },
					},
				},
			},
		)
		expect(eventNames()).not.toContain('subscription_started')
	})

	it('sends subscription_changed when the plan moves, with the new monthly value', async () => {
		await deliver(
			{ plan: 'pro', status: 'active', stripe_subscription_id: 'sub_c' },
			{
				type: 'customer.subscription.updated',
				data: {
					object: {
						id: 'sub_c',
						customer: 'cus_1',
						status: 'active',
						metadata: { workspace_id: randomUUID() },
						items: { data: [{ price: planPrice('price_team_dkk', 54900) }] },
					},
					previous_attributes: { items: { data: [{ price: { id: 'price_pro_dkk' } }] } },
				},
			},
		)
		expect(eventNames()).toContain('subscription_changed')
		expect(eventNames()).not.toContain('subscription_started')
		expect(eventProps('subscription_changed')).toMatchObject({
			plan: 'team',
			plan_before: 'pro',
			monthly_amount_minor: 54900,
		})
	})

	it('sends nothing extra on an update that changes neither plan nor price', async () => {
		await deliver(
			{ plan: 'pro', status: 'active', stripe_subscription_id: 'sub_c' },
			{
				type: 'customer.subscription.updated',
				data: {
					object: {
						id: 'sub_c',
						customer: 'cus_1',
						status: 'active',
						metadata: { workspace_id: randomUUID() },
						items: { data: [{ price: planPrice('price_pro_dkk', 24900) }] },
					},
					previous_attributes: { cancel_at_period_end: true },
				},
			},
		)
		expect(eventNames().filter((n) => n.startsWith('subscription_'))).toEqual([])
	})

	it('sends subscription_started when an unpaid subscription goes live on an update', async () => {
		await deliver(
			{ plan: 'trial', status: 'active' },
			{
				type: 'customer.subscription.updated',
				data: {
					object: {
						id: 'sub_late',
						customer: 'cus_1',
						status: 'active',
						metadata: { workspace_id: randomUUID() },
						items: { data: [{ price: planPrice('price_pro_dkk', 24900) }] },
					},
					previous_attributes: { status: 'incomplete' },
				},
			},
		)
		expect(eventNames()).toContain('subscription_started')
	})

	it('sends subscription_cancelled with the lost monthly value and Stripe reason, never the comment', async () => {
		await deliver(
			{ plan: 'team', status: 'active', stripe_subscription_id: 'sub_x' },
			{
				type: 'customer.subscription.deleted',
				data: {
					object: {
						id: 'sub_x',
						customer: 'cus_x',
						status: 'canceled',
						start_date: 1_700_000_000,
						canceled_at: 1_700_000_000 + 40 * 86_400,
						cancellation_details: { reason: 'cancellation_requested', comment: 'Too dear' },
						metadata: { workspace_id: randomUUID() },
						items: { data: [{ price: planPrice('price_team_dkk', 54900) }] },
					},
				},
			},
		)
		const props = eventProps('subscription_cancelled')
		expect(props).toMatchObject({
			plan: 'team',
			interval: 'month',
			amount_minor: 54900,
			monthly_amount_minor: 54900,
			currency: 'dkk',
			reason: 'cancellation_requested',
			days_subscribed: 40,
		})
		expect(JSON.stringify(props)).not.toContain('Too dear')
	})

	it('sends renewal_paid for a recurring invoice with the amount paid', async () => {
		await deliver(
			{ plan: 'pro', status: 'active', stripe_subscription_id: 'sub_r' },
			{
				type: 'invoice.paid',
				data: {
					object: {
						billing_reason: 'subscription_cycle',
						amount_paid: 31125,
						currency: 'dkk',
						metadata: { workspace_id: randomUUID() },
						lines: {
							data: [{ proration: false, quantity: 1, price: planPrice('price_pro_dkk', 24900) }],
						},
					},
				},
			},
		)
		expect(eventProps('renewal_paid')).toMatchObject({
			plan: 'pro',
			interval: 'month',
			amount_minor: 31125,
			monthly_amount_minor: 24900,
			currency: 'dkk',
			livemode: false,
		})
	})

	it('sends no renewal_paid for the first invoice of a subscription', async () => {
		await deliver(
			{ plan: 'pro', status: 'active' },
			{
				type: 'invoice.paid',
				data: {
					object: {
						billing_reason: 'subscription_create',
						amount_paid: 24900,
						metadata: { workspace_id: randomUUID() },
						lines: { data: [{ price: planPrice('price_pro_dkk', 24900) }] },
					},
				},
			},
		)
		expect(eventNames()).not.toContain('renewal_paid')
	})

	it('tells a credit top-up from a subscription payment with kind, and carries workspace_id and livemode', async () => {
		await deliver(
			{ plan: 'pro', status: 'active', credit_balance_cents: 0 },
			{
				type: 'checkout.session.completed',
				data: {
					object: {
						id: 'cs_topup',
						mode: 'payment',
						currency: 'usd',
						amount_total: 5000,
						livemode: true,
						customer: 'cus_1',
						client_reference_id: randomUUID(),
						metadata: { kind: 'credit_topup', amount_usd_cents: '5000' },
					},
				},
			},
		)
		expect(eventProps('checkout_session_completed')).toMatchObject({
			kind: 'credit_topup',
			livemode: true,
			amount_total: 5000,
			currency: 'usd',
		})
		expect(eventProps('checkout_session_completed')?.workspace_id).toEqual(expect.any(String))
		// One delivery, one event: the VAT guard is the only emitter.
		expect(eventNames().filter((n) => n === 'checkout_session_completed')).toHaveLength(1)
	})

	it('sends refund_issued with only this refund, not the running total', async () => {
		await deliver(
			{ plan: 'pro', status: 'active' },
			{
				type: 'charge.refunded',
				data: {
					object: {
						amount_refunded: 12000,
						currency: 'dkk',
						refunded: false,
						invoice: 'in_1',
						customer: 'cus_1',
						metadata: { workspace_id: randomUUID() },
					},
					previous_attributes: { amount_refunded: 5000 },
				},
			},
		)
		expect(eventProps('refund_issued')).toMatchObject({
			plan: 'pro',
			interval: null,
			amount_minor: 7000,
			currency: 'dkk',
			kind: 'subscription',
			fully_refunded: false,
			livemode: false,
		})
	})

	it('acks a charge.refunded with nothing new refunded without an event', async () => {
		await deliver(
			{ plan: 'pro', status: 'active' },
			{
				type: 'charge.refunded',
				data: {
					object: {
						amount_refunded: 5000,
						currency: 'dkk',
						refunded: false,
						metadata: { workspace_id: randomUUID() },
					},
					previous_attributes: { amount_refunded: 5000 },
				},
			},
		)
		expect(eventNames()).not.toContain('refund_issued')
	})
})
