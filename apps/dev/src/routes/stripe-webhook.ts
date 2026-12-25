import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database, Transaction } from '@maskin/db'
import {
	actors,
	webhookDeliveries,
	workspaceCreditLedger,
	workspaceMembers,
	workspaces,
} from '@maskin/db/schema'
import { PAID_PLANS, isPaidPlan, workspaceSettingsSchema } from '@maskin/shared'
import { and, eq, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { AUTO_TOP_UP_INVOICE_KIND, creditPaidAutoTopUp } from '../lib/auto-top-up'
import { evictBillingUsage } from '../lib/billing-usage-cache'
import { isEnterprise } from '../lib/enterprise'
import { createApiError } from '../lib/errors'

/**
 * Is this subscription the LinkedIn add-on's own, rather than the workspace
 * plan's? Signals, in order:
 *
 *   - its metadata says so, or
 *   - NO item carries a plan price (a plan item anywhere makes it the plan's
 *     subscription: the add-on rides on it as an extra item, and that item can
 *     come first), and either an item carries the configured add-on price or
 *     its id already matches the add-on subscription id we stored.
 *
 * Two add-on signals, because each covers the other's blind spot. The price
 * check fails if `STRIPE_PRICE_LINKEDIN_IDENTITY` is rotated or unset in this
 * environment; the stored-id check fails on `customer.subscription.created`,
 * which is the first time we ever see the id. Getting this wrong in the
 * false-negative direction is the dangerous one: an add-on event treated as a
 * plan event rewrites the workspace's plan, cap and period.
 */
function isAddonSubscription(
	sub: Stripe.Subscription,
	billing: { linkedin_addon_subscription_id?: string | null },
	env: StripeEnv,
): boolean {
	if (sub.metadata?.kind === LINKEDIN_ADDON_METADATA_KIND) return true
	if (planFromSubscription(sub, env)) return false
	if (priceIdsFromSubscription(sub).some((id) => isLinkedInAddonPrice(id, env))) return true
	return Boolean(
		billing.linkedin_addon_subscription_id && billing.linkedin_addon_subscription_id === sub.id,
	)
}

import {
	type BillingEvent,
	PLAN_BILLING_INTERVAL,
	billingTerms,
	refundIssuedEvent,
	renewalPaidEvent,
	sendBillingEvents,
	subscriptionCancelledEvent,
	subscriptionChangedEvent,
	subscriptionStartedEvent,
	trialConvertedEvent,
} from '../lib/analytics/billing-events'
import { creditedAmountUsdMinor } from '../lib/credit-billing'
import { recordEvent } from '../lib/events/record-event'
import { billingAfterCancel, settingsAfterPaidPlanActivation } from '../lib/llm-source-mutex'
import { logger } from '../lib/logger'
import {
	CREDIT_TOPUP_METADATA_KIND,
	LINKEDIN_ADDON_METADATA_KIND,
	assertCreditsCurrency,
	getStripeClient,
	hardCapForPrice,
	isHandledStripeEvent,
	isLinkedInAddonPrice,
	mapSubscriptionStatus,
	planForPriceId,
	planFromSubscription,
	priceIdsFromSubscription,
	readStripeEnv,
	resolveSeatPriceIds,
	resolveWorkspaceIdFromEvent,
	seatsForSubscription,
	verifyStripeWebhook,
} from '../lib/stripe'
import type { StripeEnv } from '../lib/stripe'
import { applyVatEventIfHandled, resolveDisputeWorkspaceId } from '../lib/vat-webhook'

const STRIPE_SYSTEM_ACTOR_NAME = 'Stripe'

type Tx = Pick<Database, 'select' | 'insert'>

type Env = {
	Variables: {
		db: Database
	}
}

const app = new OpenAPIHono<Env>()

const PROVIDER = 'stripe'

app.post('/', async (c) => {
	let stripeEnv: StripeEnv
	try {
		stripeEnv = readStripeEnv()
	} catch (err) {
		logger.error('Stripe webhook received but Stripe env not configured', {
			error: err instanceof Error ? err.message : String(err),
		})
		return c.json(createApiError('INTERNAL_ERROR', 'Stripe is not configured'), 500)
	}

	const rawBody = await c.req.text()
	const signature = c.req.header('stripe-signature')
	if (!signature) {
		logger.warn('Stripe webhook missing signature header')
		return c.json(createApiError('UNAUTHORIZED', 'Missing stripe-signature header'), 401)
	}

	const stripe = getStripeClient(stripeEnv)
	let event: Stripe.Event
	try {
		event = verifyStripeWebhook(stripe, rawBody, signature, stripeEnv.webhookSecret)
	} catch (err) {
		logger.warn('Stripe webhook signature verification failed', {
			error: err instanceof Error ? err.message : String(err),
		})
		return c.json(createApiError('UNAUTHORIZED', 'Invalid webhook signature'), 401)
	}

	if (!isHandledStripeEvent(event.type)) {
		logger.info('Stripe webhook event type not handled', {
			eventId: event.id,
			type: event.type,
		})
		return c.json({ ok: true, skipped: true, reason: 'unhandled_event_type' })
	}

	const workspaceId = await resolveWorkspaceId(c.get('db'), event, stripe)
	if (!workspaceId) {
		// We can't link this back to a workspace. Acknowledge so Stripe stops
		// retrying - silent retries on orphaned events are noise, not a bug.
		logger.warn('Stripe webhook could not resolve workspace_id', {
			eventId: event.id,
			type: event.type,
		})
		return c.json({ ok: true, skipped: true, reason: 'no_workspace' })
	}

	// Claim BEFORE doing the workspace update. Without the claim, every Stripe
	// retry (and they retry aggressively on 5xx) would re-apply the same
	// state mutation. See packages/db/src/schema.ts:webhookDeliveries.
	const db = c.get('db')
	let claimRowId: string | null = null
	try {
		const rows = await db
			.insert(webhookDeliveries)
			.values({
				provider: PROVIDER,
				externalId: event.id,
				workspaceId,
			})
			.onConflictDoNothing({
				target: [
					webhookDeliveries.provider,
					webhookDeliveries.externalId,
					webhookDeliveries.workspaceId,
				],
			})
			.returning({ id: webhookDeliveries.id })
		if (rows.length === 0) {
			logger.info('Stripe webhook duplicate event ignored', {
				eventId: event.id,
				workspaceId,
				type: event.type,
			})
			return c.json({ ok: true, duplicate: true })
		}
		claimRowId = rows[0]?.id ?? null
	} catch (err) {
		// Fail open: the dedup ledger going down must not block real billing
		// updates. The reconciler will retry on the next event.
		logger.error('Failed to claim Stripe webhook delivery; processing without dedup', {
			eventId: event.id,
			workspaceId,
			error: err instanceof Error ? err.message : String(err),
		})
	}

	try {
		await applyEvent(db, workspaceId, event, stripeEnv, stripe)
		if (claimRowId) {
			// Mark the claim processed so the reconciler doesn't release it after the
			// 15m stale threshold. Without this, every successful Stripe delivery
			// would become re-processable within ~20m, but Stripe retries old events
			// for up to ~3 days - replaying a stale subscription.updated over current
			// state would regress the workspace (e.g. resurrect a canceled sub). If
			// the UPDATE itself fails we still ack the event: the work is done, the
			// dedup metadata is best-effort, and on-call has the log line.
			try {
				await db
					.update(webhookDeliveries)
					.set({ processedAt: new Date() })
					.where(eq(webhookDeliveries.id, claimRowId))
			} catch (markErr) {
				logger.error(
					'Failed to mark Stripe webhook delivery as processed; reconciler may release the claim prematurely',
					{
						eventId: event.id,
						workspaceId,
						claimRowId,
						error: markErr instanceof Error ? markErr.message : String(markErr),
					},
				)
			}
		}
		logger.info('Stripe webhook applied', {
			eventId: event.id,
			workspaceId,
			type: event.type,
		})
		return c.json({ ok: true })
	} catch (err) {
		logger.error('Stripe webhook handler failed', {
			eventId: event.id,
			workspaceId,
			type: event.type,
			error: err instanceof Error ? err.message : String(err),
		})
		if (claimRowId) {
			try {
				await db.delete(webhookDeliveries).where(eq(webhookDeliveries.id, claimRowId))
			} catch (releaseErr) {
				logger.error('Failed to release Stripe webhook claim after handler failure', {
					eventId: event.id,
					workspaceId,
					error: releaseErr instanceof Error ? releaseErr.message : String(releaseErr),
				})
			}
		}
		return c.json(createApiError('INTERNAL_ERROR', 'Failed to apply webhook'), 500)
	}
})

async function resolveWorkspaceId(
	db: Database,
	event: Stripe.Event,
	stripe: Stripe,
): Promise<string | null> {
	const direct = resolveWorkspaceIdFromEvent(event)
	if (direct) return direct

	// `charge.dispute.created` carries a Dispute object, which references
	// a Charge on its `charge` field, not a Customer. The generic customer
	// extractor below returns null on this shape, which — before this
	// branch existed — sent every dispute out as `no_workspace` and Delta 5
	// silently died. Resolve customer via a `charges.retrieve` before
	// falling through. (CTO deliverability review fix #2, 10 Sep 2026.)
	if (event.type === 'charge.dispute.created') {
		return await resolveDisputeWorkspaceId(db, event, stripe)
	}

	// Fallback: look up by stripe_customer_id stored on settings.billing.
	// Subscription / invoice events don't always carry metadata, but they
	// always carry `customer`. The JSONB path matches the partial expression
	// index `workspaces_billing_stripe_customer_id_idx` (migration 0026) so
	// this is a single indexable lookup per webhook delivery.
	const customerId = customerIdFromEvent(event)
	if (!customerId) return null

	const rows = await db
		.select({ id: workspaces.id })
		.from(workspaces)
		.where(sql`${workspaces.settings}->'billing'->>'stripe_customer_id' = ${customerId}`)
		.limit(1)
	return rows[0]?.id ?? null
}

function customerIdFromEvent(event: Stripe.Event): string | null {
	const obj = event.data.object as { customer?: string | { id: string } | null }
	if (!obj.customer) return null
	if (typeof obj.customer === 'string') return obj.customer
	return obj.customer.id ?? null
}

async function applyEvent(
	db: Database,
	workspaceId: string,
	event: Stripe.Event,
	rawStripeEnv: StripeEnv,
	stripe: Stripe,
): Promise<void> {
	// VAT-correct-checkout bet (Delta 2 + 2a + Delta 5). Dispatched BEFORE
	// the workspace transaction below:
	//   • `customer.tax_id.*` and `charge.dispute.created` mutate their own
	//     tables (or nothing) — they do not need the `workspaces` row lock.
	//   • `checkout.session.completed` may need the guard's short-circuit
	//     branches (pending → UPSERT `awaiting_vies`, unverified → void)
	//     to complete before falling through. `handled: false` means the
	//     guard decided "fulfil now" and the existing switch below owns
	//     the mutation. When the flag is off, the helper returns
	//     `{ handled: false }` for `checkout.session.completed` unchanged.
	const vatDispatch = await applyVatEventIfHandled(db, workspaceId, event, stripe)
	if (vatDispatch.handled) return

	// A refund changes no workspace state: it only becomes the refund_issued analytics event.
	if (event.type === 'charge.refunded') {
		await sendRefundEvent(db, workspaceId, event)
		return
	}

	// A seat env value may be a lookup key. Stripe sends real price ids on the
	// subscription and invoice, so the env must be resolved to ids before the
	// sync, I/O-free matchers (planForPriceId, seatsForSubscription) compare
	// them. An unresolved key throws here, loudly, before any workspace write.
	const stripeEnv = await resolveSeatPriceIds(stripe, rawStripeEnv)

	// Analytics events built while the delivery is applied, sent once it has committed. A delivery
	// that rolls back (Stripe retries it) must not send them twice.
	const billingEvents: BillingEvent[] = []
	const isAddonPrice = (priceId: string | null) => isLinkedInAddonPrice(priceId, stripeEnv)

	// Concurrent webhook deliveries on the same workspace each do a
	// SELECT -> mutate JSON -> UPDATE. Without serialization, a later writer
	// that read before an earlier writer's UPDATE silently clobbers fields
	// only the earlier writer touched. A row lock inside a transaction
	// serializes them on the workspace row; a single delivery still completes
	// in one round-trip per query so the lock window stays bounded.
	let autoTopUpCredited = false
	await db.transaction(async (tx) => {
		const [workspace] = await tx
			.select({
				id: workspaces.id,
				settings: workspaces.settings,
				enterpriseGranted: workspaces.enterpriseGranted,
				billingOwnerId: workspaces.billingOwnerId,
			})
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.for('update')
			.limit(1)
		if (!workspace) {
			throw new Error(`workspace ${workspaceId} not found while applying ${event.type}`)
		}

		const currentSettings =
			workspaceSettingsSchema.partial().safeParse(workspace.settings ?? {}).data ?? {}
		const current = currentSettings.billing ?? {
			plan: 'trial' as const,
			status: 'incomplete' as const,
		}
		let next = { ...current }
		// True once a branch has applied a subscription/invoice-shaped
		// mutation. The BYO-LLM mutex below keys off this rather than off
		// `status === 'active'`: a credit top-up on an already-active pro/team
		// workspace leaves `status` untouched at 'active', and stripping BYO
		// slots on that path silently wiped `claude_oauth` / `custom_llm` /
		// `llm_keys.anthropic` for the entitled workspaces that are allowed to
		// hold both (see lib/enterprise-allowlist.ts's `isEnterprise`).
		let planMutated = false

		switch (event.type) {
			case 'checkout.session.completed': {
				const session = event.data.object as Stripe.Checkout.Session
				// The checkout_session_completed PostHog event is emitted once, by the VAT guard
				// (emitCompletedEvent in lib/vat-webhook.ts), which runs before this switch.
				// Distinct id = customer id when the session carries one, otherwise the session id,
				// so the billing events below still key on the same buyer.
				const posthogDistinctId =
					(typeof session.customer === 'string' ? session.customer : session.customer?.id) ??
					session.id
				if (session.mode === 'payment' && session.metadata?.kind === CREDIT_TOPUP_METADATA_KIND) {
					// Prepaid usage-credits top-up: money has already been captured
					// by Stripe — credit the balance unconditionally (eligibility
					// gates *spending* the balance later, not receiving money
					// already paid for). Reuses the row lock taken above; must NOT
					// touch plan/status/period_* — only `next.credit_balance_cents`
					// changes here, so this intentionally never falls into the
					// subscription-shaped mutation below.
					//
					// Currency contract (CTO pre-merge fix #4, 10 Sep 2026):
					// `session.metadata.amount_usd_cents` is a legacy field name —
					// its value is minor units in `session.currency` (USD/EUR/DKK),
					// NOT USD minor. We normalize here so a DKK 349 payment credits
					// ~$50 in USD cents into `credit_balance_cents` (which is USD
					// cents). For a USD top-up normalize is identity. There is no
					// bonus: the credit equals the amount paid.
					const amountMinor = Number(
						session.metadata?.amount_usd_cents ?? session.amount_total ?? Number.NaN,
					)
					if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
						logger.error('Credit top-up checkout.session.completed with invalid amount', {
							sessionId: session.id,
							workspaceId,
						})
						break
					}
					const rawCurrency = session.currency ?? 'usd'
					const currency = assertCreditsCurrency(rawCurrency)
					if (!currency) {
						logger.warn(
							'Credit top-up checkout.session.completed with unrecognized currency — falling back to usd (raw minor units credited unchanged)',
							{ sessionId: session.id, workspaceId, currency: rawCurrency },
						)
					}
					const amountCents = creditedAmountUsdMinor(amountMinor, currency ?? 'usd')
					const currentBalance =
						typeof current.credit_balance_cents === 'number' && current.credit_balance_cents > 0
							? current.credit_balance_cents
							: 0
					const balanceAfter = currentBalance + amountCents

					// Claim the ledger row FIRST and only credit the balance if the
					// claim succeeded. The partial unique index on
					// `stripe_checkout_session_id` makes this insert the idempotency
					// gate for the *money*, not just for the audit row: applying the
					// balance delta before it meant a redelivered top-up credited the
					// customer twice while the ledger recorded one payment. Two live
					// replay paths reach here — the dedup-claim fail-open above, and a
					// failed `processed_at` mark that the reconciler releases — and
					// Stripe retries for ~3 days. Mirrors the debit side, which
					// likewise returns before mutating (lib/credit-billing.ts).
					const ledgerClaim = await tx
						.insert(workspaceCreditLedger)
						.values({
							workspaceId,
							type: 'topup',
							amountCents,
							balanceAfterCents: balanceAfter,
							stripeCheckoutSessionId: session.id,
						})
						.onConflictDoNothing({
							target: [workspaceCreditLedger.stripeCheckoutSessionId],
							where: sql`${workspaceCreditLedger.type} = 'topup' AND ${workspaceCreditLedger.stripeCheckoutSessionId} IS NOT NULL`,
						})
						.returning({ id: workspaceCreditLedger.id })

					if (!ledgerClaim[0]?.id) {
						// Already credited by an earlier delivery of this same checkout
						// session. Leave the balance untouched and fall through to the
						// unconditional settings write below, which is a no-op for
						// billing since `next` still equals `current` here.
						logger.warn('Credit top-up replay suppressed — balance already credited', {
							sessionId: session.id,
							workspaceId,
							amountCents,
						})
						break
					}

					next = { ...next, credit_balance_cents: balanceAfter }

					// Persist the Stripe customer this top-up ran against when the
					// workspace doesn't have one yet. A first-time buyer (typically a
					// trial workspace topping up straight from the NO CREDITS prompt)
					// arrives with `customer` unset, so Checkout mints one; without
					// recording it here every later checkout would mint another and
					// our customer→workspace map would drift. Deliberately additive:
					// plan/status/period_* stay untouched on this path.
					const topUpCustomerId =
						typeof session.customer === 'string' ? session.customer : (session.customer?.id ?? null)
					if (topUpCustomerId && !next.stripe_customer_id) {
						next = { ...next, stripe_customer_id: topUpCustomerId }
					}

					const systemActorId = await getOrCreateStripeSystemActor(tx, workspaceId)
					await recordEvent(tx, {
						workspaceId,
						actorId: systemActorId,
						action: 'workspace_credit_topup',
						entityType: 'workspace',
						entityId: workspaceId,
						data: {
							amount_cents: amountCents,
							balance_after_cents: balanceAfter,
							stripe_checkout_session_id: session.id,
						},
					})
					break
				}
				const subscriptionId =
					typeof session.subscription === 'string'
						? session.subscription
						: (session.subscription?.id ?? null)
				const customerId =
					typeof session.customer === 'string' ? session.customer : (session.customer?.id ?? null)
				if (session.metadata?.kind === LINKEDIN_ADDON_METADATA_KIND) {
					// The LinkedIn add-on's OWN subscription (trial workspaces, which
					// have no plan subscription to hang an item on). It must never
					// touch plan/status/period_* — writing `stripe_subscription_id`
					// here would make a $49 add-on look like the workspace's plan,
					// and `settingsAfterPaidPlanActivation` would then grant
					// maskin_plan LLM routing to a workspace that never bought it.
					next = {
						...next,
						stripe_customer_id: customerId ?? next.stripe_customer_id,
						linkedin_addon_subscription_id: subscriptionId ?? next.linkedin_addon_subscription_id,
					}
					break
				}
				if (session.mode === 'subscription') {
					// Success event for the pricing bet. Counts, categories and booleans
					// only: the plan name, the currency and whether this was the trial's
					// first purchase. `from_trial` reads the plan before this write.
					const checkoutPlan = session.metadata?.plan
					billingEvents.push({
						name: 'checkout_completed',
						distinctId: posthogDistinctId,
						props: {
							workspace_id: workspaceId,
							plan: PAID_PLANS.find((p) => p === checkoutPlan) ?? 'unknown',
							interval: PLAN_BILLING_INTERVAL,
							amount_minor: session.amount_total ?? null,
							currency: session.currency ?? null,
							livemode: session.livemode ?? null,
							from_trial: (current.plan ?? 'trial') === 'trial',
						},
					})
				}
				// Clear stale period bounds so the billing route's fallback shows a
				// future reset time while we wait for customer.subscription.created to
				// arrive with the real Stripe period. Only clear when period_end is
				// already in the past — a future period_end means an out-of-order
				// customer.subscription.created already wrote real data and we must not
				// clobber it.
				const nowSec = Math.floor(Date.now() / 1000)
				const periodEndIsStale = typeof next.period_end === 'number' && next.period_end <= nowSec
				planMutated = true
				next = {
					...next,
					stripe_customer_id: customerId ?? next.stripe_customer_id,
					stripe_subscription_id: subscriptionId ?? next.stripe_subscription_id,
					status: 'active',
					...(periodEndIsStale ? { period_start: null, period_end: null } : {}),
				}
				break
			}
			case 'customer.subscription.created':
			case 'customer.subscription.updated': {
				const sub = event.data.object as Stripe.Subscription
				if (isAddonSubscription(sub, next, stripeEnv)) {
					// Add-on subscription, not the plan. Record its ids and stop:
					// falling through would set `plan` from a null lookup, reset
					// `hard_cap_usd_cents`, and overwrite the plan's period bounds
					// with the add-on's — silently changing what the workspace is
					// entitled to because it connected LinkedIn.
					const addonItem =
						sub.items?.data?.find((item) =>
							isLinkedInAddonPrice(item.price?.id ?? null, stripeEnv),
						) ?? sub.items?.data?.[0]
					next = {
						...next,
						linkedin_addon_subscription_id: sub.id,
						linkedin_addon_item_id: addonItem?.id ?? next.linkedin_addon_item_id,
					}
					break
				}
				const matched = planFromSubscription(sub, stripeEnv)
				if (!matched) {
					// A price we cannot map. The workspace keeps its plan and cap (the
					// safe direction), but this means a price was sold or moved that
					// the environment does not know, so it must be loud.
					logger.error('Stripe subscription has no known plan price - plan left unchanged', {
						workspaceId,
						subscriptionId: sub.id,
						eventId: event.id,
						eventType: event.type,
						priceIds: priceIdsFromSubscription(sub),
					})
				}
				addSubscriptionEvents(billingEvents, {
					event,
					sub,
					workspaceId,
					current,
					matchedPlan: matched?.plan ?? null,
					isAddonPrice,
				})
				planMutated = true
				// Per-seat plans: the subscription's line items are the truth for
				// how many seats are paid for, and the seat cap reads this number.
				// Null on a legacy USD or old DKK price, which keeps its old cap
				// and must not have a seats value written for it.
				const seats = seatsForSubscription(sub, stripeEnv)
				// The LinkedIn add-on rides on the plan subscription as an extra item,
				// and the stored item id is what the quantity sync updates or deletes.
				// A new plan subscription carries a new item id, so it is re-read from
				// the items on every plan event. No add-on item on the plan means none
				// is stored, unless the add-on lives on its own subscription (a trial
				// that later upgraded): that item is still live and keeps its id.
				const planAddonItem = sub.items?.data?.find((item) =>
					isLinkedInAddonPrice(item.price?.id ?? null, stripeEnv),
				)
				const addonOnOwnSubscription = Boolean(
					next.linkedin_addon_subscription_id && next.linkedin_addon_subscription_id !== sub.id,
				)
				next = {
					...next,
					linkedin_addon_item_id: planAddonItem
						? planAddonItem.id
						: addonOnOwnSubscription
							? (next.linkedin_addon_item_id ?? null)
							: null,
					plan: matched?.plan ?? next.plan,
					stripe_customer_id:
						(typeof sub.customer === 'string' ? sub.customer : (sub.customer?.id ?? null)) ??
						next.stripe_customer_id,
					stripe_subscription_id: sub.id,
					status: mapSubscriptionStatus(sub.status),
					// The stored cap is what both the stop and the percent divide by, so
					// it is rewritten on every plan event, not only when the plan changes.
					hard_cap_usd_cents: matched
						? hardCapForPrice(matched.plan, matched.priceId, stripeEnv)
						: next.hard_cap_usd_cents,
					// A delayed or retried older subscription event must not move the same
					// subscription's period back; a different subscription replaces it.
					...periodAfterEvent(
						next,
						subscriptionPeriod(sub, stripeEnv),
						next.stripe_subscription_id === sub.id,
					),
					...(seats !== null ? { seats } : {}),
				}
				break
			}
			case 'customer.subscription.deleted': {
				const sub = event.data.object as Stripe.Subscription
				if (isAddonSubscription(sub, next, stripeEnv)) {
					// Cancelling the $49 add-on is not cancelling the plan. Without
					// this guard `billingAfterCancel` would run and drop a paying
					// workspace to trial (or enterprise) because it disconnected
					// its last LinkedIn identity.
					next = {
						...next,
						linkedin_addon_subscription_id: null,
						linkedin_addon_item_id: null,
					}
					break
				}
				const endedAt = sub.ended_at ?? sub.canceled_at ?? event.created
				billingEvents.push(
					subscriptionCancelledEvent({
						workspaceId,
						plan: planFromSubscription(sub, stripeEnv)?.plan ?? current.plan,
						terms: billingTerms(sub.items?.data ?? [], isAddonPrice),
						livemode: event.livemode,
						reason: sub.cancellation_details?.reason ?? null,
						daysSubscribed:
							typeof sub.start_date === 'number'
								? Math.max(0, Math.floor((endedAt - sub.start_date) / DAY_SECONDS))
								: null,
					}),
				)
				planMutated = true
				// `plan: 'enterprise'` is NOT safe to write unconditionally here.
				// It sits at the top of PLAN_TIER_ORDER with null (unlimited)
				// seat and ownership caps, so an unentitled workspace could
				// cancel its subscription to self-grant unlimited seats and
				// unlimited workspace ownership - the exact circularity
				// `isEnterprise` documents. It also routes nowhere: 'enterprise'
				// is excluded from MASKIN_PLAN_ROUTED_PLANS, so a non-BYO
				// workspace landing there can start no sessions at all, with
				// no cap error and no upgrade CTA. `billingAfterCancel`
				// already encodes the right split (entitled -> enterprise,
				// everyone else -> trial), so this uses the same helper as
				// POST /api/billing/cancel.
				const canceled = billingAfterCancel(next, isEnterprise(workspace))
				next = {
					...(canceled ?? next),
					hard_cap_usd_cents: null,
					period_start: sub.canceled_at ?? next.period_start,
					// No subscription, no paid seats. The workspace drops to Free
					// (cap 3) or, if entitled, Enterprise (unlimited).
					seats: undefined,
				}
				break
			}
			case 'invoice.paid': {
				const invoice = event.data.object as Stripe.Invoice
				if (invoice.metadata?.kind === AUTO_TOP_UP_INVOICE_KIND) {
					// An auto top-up charge, not a plan invoice: it must never touch
					// status or period_*. The charge path credits it right after paying;
					// this is the safety net for a process that died in between. The
					// credit is written with key writes inside this transaction, so the
					// whole-settings save below must not run after it.
					autoTopUpCredited = await creditPaidAutoTopUpInvoice(tx, workspaceId, invoice)
					return
				}
				// A recurring payment of the plan (not the first payment, not a proration on its own).
				if (invoice.billing_reason === 'subscription_cycle') {
					const terms = billingTerms(
						(invoice.lines?.data ?? []).filter((line) => !line.proration),
						isAddonPrice,
					)
					if (terms.amountMinor !== null) {
						billingEvents.push(
							renewalPaidEvent({
								workspaceId,
								plan: current.plan,
								terms,
								amountPaidMinor: invoice.amount_paid,
								livemode: event.livemode,
							}),
						)
					}
				}
				// An invoice's own `period_start/end` is the period it BILLS, which on a
				// renewal is the one that just ended (and on a first invoice both are the
				// same instant). Taking it overwrote the new period one cycle back, so the
				// usage meter counted two periods of spend and read 100%. The period of the
				// plan comes from the invoice's plan line, and only moves the stored one
				// forward, so an event that arrives late or twice changes nothing.
				// Only a renewal or a first invoice starts a period. A plan change
				// (subscription_update) is billed from the change instant to the end of the
				// cycle that is already running, so its plan line would move the start to
				// the change and the usage meter would count from there. That period belongs
				// to customer.subscription.updated, so any other reason leaves it alone.
				const linePeriod = PERIOD_STARTING_INVOICE_REASONS.has(invoice.billing_reason ?? '')
					? planLinePeriod(invoice, next.stripe_subscription_id, stripeEnv)
					: null
				planMutated = true
				next = {
					...next,
					status: 'active',
					...periodAfterEvent(next, linePeriod, true),
				}
				break
			}
			case 'invoice.payment_failed': {
				const invoice = event.data.object as Stripe.Invoice
				if (invoice.metadata?.kind === AUTO_TOP_UP_INVOICE_KIND) {
					// A declined auto top-up is not a plan problem: the charge path
					// already fails the rule and voids the invoice. Marking the plan
					// past due here would lock a healthy subscription over a top-up.
					return
				}
				planMutated = true
				next = { ...next, status: 'past_due' }
				break
			}
		}

		// A paid plan ends the wait for a trial card: the person paid, so the card step has nothing
		// left to ask, and a later fall back to trial must not send them to it.
		if (next.plan !== 'trial' && next.trial_state === 'awaiting_card') {
			next = { ...next, trial_state: undefined }
		}

		// BYO-LLM -> paid plan mutex: when the subscription lands in an active
		// paid state, clear every BYO source in the same workspace update so we
		// never keep both sides "active" at once.
		const baseSettings = (workspace.settings ?? {}) as Record<string, unknown>
		const carrierSettings =
			planMutated && next.status === 'active'
				? settingsAfterPaidPlanActivation(baseSettings)
				: baseSettings
		const merged = { ...carrierSettings, billing: next }
		await tx
			.update(workspaces)
			.set({ settings: merged, updatedAt: new Date() })
			.where(eq(workspaces.id, workspaceId))

		// Audit + real-time. Without this row the subscription lifecycle is
		// invisible: no PG NOTIFY, so the billing UI keeps rendering the old
		// plan until something else refetches, and a disputed charge has no
		// who/when record. Mirrors the credit-topup branch above; skipped when
		// nothing plan-shaped changed (a top-up already wrote its own event).
		if (planMutated) {
			const systemActorId = await getOrCreateStripeSystemActor(tx, workspaceId)
			await recordEvent(tx, {
				workspaceId,
				actorId: systemActorId,
				action: 'workspace_billing_updated',
				entityType: 'workspace',
				entityId: workspaceId,
				data: {
					stripe_event_type: event.type,
					stripe_event_id: event.id,
					plan_before: current.plan ?? null,
					plan_after: next.plan ?? null,
					status_before: current.status ?? null,
					status_after: next.status ?? null,
					// Numbers only, so a stored period that differs from Stripe shows without a hand check.
					period_start_before: numberOrNull(current.period_start),
					period_start_after: numberOrNull(next.period_start),
					period_end_before: numberOrNull(current.period_end),
					period_end_after: numberOrNull(next.period_end),
				},
			})
		}
	})
	// After the commit, so a usage read in between cannot re-cache the old balance.
	if (autoTopUpCredited) evictBillingUsage(workspaceId)
	await sendBillingEvents(billingEvents)
}

const DAY_SECONDS = 24 * 60 * 60

/** The invoice reasons whose plan line is a new billing period: a renewal and a first invoice. */
const PERIOD_STARTING_INVOICE_REASONS: ReadonlySet<string> = new Set([
	'subscription_cycle',
	'subscription_create',
])

/** A billing period we can store: whole numbers, and the end after the start. */
interface BillingPeriod {
	start: number
	end: number
}

function usablePeriod(start: unknown, end: unknown): BillingPeriod | null {
	if (typeof start !== 'number' || typeof end !== 'number') return null
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null
	return end > start ? { start, end } : null
}

function numberOrNull(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * The fields of an invoice line or subscription item this file reads, in both Stripe shapes. The
 * webhook endpoint sends the shape of its own API version (2019-10-17 today: a `plan`, no `price`,
 * the period on the subscription), the code client is pinned to a newer one (a `price`), and the
 * newest versions nest the price under `pricing` and the period on the items. All are read, so an
 * endpoint version change does not switch the behaviour.
 */
interface PeriodCarrier {
	proration?: boolean | null
	period?: { start?: unknown; end?: unknown } | null
	current_period_start?: unknown
	current_period_end?: unknown
	price?: { id?: string | null } | null
	plan?: { id?: string | null } | null
	pricing?: { price_details?: { price?: string | null } | null } | null
	subscription?: string | { id?: string } | null
	parent?: {
		subscription_item_details?: { proration?: boolean | null; subscription?: string | null } | null
		subscription_details?: { subscription?: string | null } | null
	} | null
}

function priceIdOf(row: PeriodCarrier): string | null {
	return row.price?.id ?? row.plan?.id ?? row.pricing?.price_details?.price ?? null
}

function subscriptionIdOf(row: PeriodCarrier | undefined | null): string | null {
	const direct = row?.subscription
	if (typeof direct === 'string') return direct
	if (direct && typeof direct === 'object' && typeof direct.id === 'string') return direct.id
	return row?.parent?.subscription_item_details?.subscription ?? null
}

/** The period of a subscription: its plan item first, then the subscription's own fields. */
function subscriptionPeriod(sub: Stripe.Subscription, env: StripeEnv): BillingPeriod | null {
	const planItem = (sub.items?.data ?? []).find((item) => {
		const priceId = priceIdOf(item as unknown as PeriodCarrier)
		return priceId !== null && planForPriceId(priceId, env) !== null
	}) as unknown as PeriodCarrier | undefined
	return (
		usablePeriod(planItem?.current_period_start, planItem?.current_period_end) ??
		usablePeriod(sub.current_period_start, sub.current_period_end)
	)
}

/**
 * The period an invoice bills for the plan, read from its plan line. Never the
 * invoice-level fields: those describe the period just ended on a renewal, and are
 * a single instant on the first invoice. Only a line at a plan price counts, so
 * proration lines and the LinkedIn add-on's line are skipped. An invoice that belongs
 * to another subscription than the one stored, or one with no plan line, gives nothing:
 * the subscription event owns the period then.
 */
function planLinePeriod(
	invoice: Stripe.Invoice,
	storedSubscriptionId: string | null | undefined,
	env: StripeEnv,
): BillingPeriod | null {
	const header = invoice as unknown as PeriodCarrier
	const invoiceSubscriptionId =
		subscriptionIdOf(header) ?? header.parent?.subscription_details?.subscription ?? null
	if (
		storedSubscriptionId &&
		invoiceSubscriptionId &&
		storedSubscriptionId !== invoiceSubscriptionId
	) {
		return null
	}
	const lines = (invoice.lines?.data ?? []) as unknown as PeriodCarrier[]
	const planLine = lines.find((line) => {
		if (line.proration || line.parent?.subscription_item_details?.proration) return false
		const priceId = priceIdOf(line)
		if (priceId === null || isLinkedInAddonPrice(priceId, env)) return false
		return planForPriceId(priceId, env) !== null
	})
	return usablePeriod(planLine?.period?.start, planLine?.period?.end)
}

/**
 * The period fields to store after an event brought `incoming`. A period only ever moves
 * forward: when the stored one is valid and the incoming one starts earlier, the stored
 * one stays (the event arrived late). The same start is taken, so a replay is a no-op. An unusable or missing incoming period
 * changes nothing; an unusable stored one is replaced. `forwardOnly` false (a different
 * subscription than the stored one) takes the incoming period as it is.
 */
function periodAfterEvent(
	stored: { period_start?: number | null; period_end?: number | null },
	incoming: BillingPeriod | null,
	forwardOnly: boolean,
): { period_start?: number | null; period_end?: number | null } {
	const keep = { period_start: stored.period_start, period_end: stored.period_end }
	if (!incoming) return keep
	const current = usablePeriod(stored.period_start, stored.period_end)
	if (forwardOnly && current && incoming.start < current.start) return keep
	return { period_start: incoming.start, period_end: incoming.end }
}

/** The stored billing fields the subscription events read. */
interface StoredBilling {
	plan?: string | null
	stripe_subscription_id?: string | null
	period_start?: number | null
	trial_state?: string | null
}

/**
 * The analytics events of a plan subscription event: started (and trial converted) when it goes live,
 * changed when its plan or price moves. Add-on items never count as the plan. Nothing here writes state.
 */
function addSubscriptionEvents(
	out: BillingEvent[],
	p: {
		event: Stripe.Event
		sub: Stripe.Subscription
		workspaceId: string
		current: StoredBilling
		matchedPlan: string | null
		isAddonPrice: (priceId: string | null) => boolean
	},
): void {
	const { event, sub, workspaceId, current, isAddonPrice } = p
	const status = mapSubscriptionStatus(sub.status)
	if (status !== 'active' && status !== 'past_due') return
	const terms = billingTerms(sub.items?.data ?? [], isAddonPrice)
	const plan = p.matchedPlan ?? current.plan
	const previous = event.data.previous_attributes as Partial<Stripe.Subscription> | undefined

	// A subscription that was created unpaid goes live on a later update, with no second created event.
	const startedNow =
		event.type === 'customer.subscription.created' || previous?.status === 'incomplete'
	if (startedNow) {
		out.push(subscriptionStartedEvent({ workspaceId, plan, terms, livemode: event.livemode }))
		if ((current.plan ?? 'trial') === 'trial') {
			out.push(
				trialConvertedEvent({
					workspaceId,
					plan,
					terms,
					livemode: event.livemode,
					daysInTrial:
						current.trial_state === 'started' && typeof current.period_start === 'number'
							? Math.max(0, Math.floor((event.created - current.period_start) / DAY_SECONDS))
							: null,
				}),
			)
		}
		return
	}

	// Changed: the same live subscription moved to another plan or another price.
	if (event.type !== 'customer.subscription.updated' || current.stripe_subscription_id !== sub.id) {
		return
	}
	if (!isPaidPlan(current.plan)) return
	const planIds = (items: readonly { price?: { id: string } | null }[] | undefined) =>
		(items ?? [])
			.map((item) => item.price?.id ?? null)
			.filter((id): id is string => id !== null && !isAddonPrice(id))
			.sort()
			.join(',')
	const previousItems = previous?.items?.data
	const priceChanged =
		previousItems !== undefined && planIds(previousItems) !== planIds(sub.items?.data)
	if ((p.matchedPlan !== null && p.matchedPlan !== current.plan) || priceChanged) {
		out.push(
			subscriptionChangedEvent({
				workspaceId,
				plan,
				planBefore: current.plan,
				terms,
				livemode: event.livemode,
			}),
		)
	}
}

/** `refund_issued` from `charge.refunded`. Stripe sends the running total, so this sends the difference. */
async function sendRefundEvent(
	db: Database,
	workspaceId: string,
	event: Stripe.Event,
): Promise<void> {
	const charge = event.data.object as Stripe.Charge
	const previous = event.data.previous_attributes as Partial<Stripe.Charge> | undefined
	const amountMinor =
		charge.amount_refunded -
		(typeof previous?.amount_refunded === 'number' ? previous.amount_refunded : 0)
	if (!(amountMinor > 0)) return
	const [row] = await db
		.select({ settings: workspaces.settings })
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.limit(1)
	const billing = workspaceSettingsSchema.partial().safeParse(row?.settings ?? {}).data?.billing
	await sendBillingEvents([
		refundIssuedEvent({
			workspaceId,
			plan: billing?.plan ?? null,
			amountMinor,
			currency: charge.currency,
			livemode: event.livemode,
			kind: charge.invoice ? 'subscription' : 'one_time',
			fullyRefunded: charge.refunded,
		}),
	])
}

async function creditPaidAutoTopUpInvoice(
	tx: Transaction,
	workspaceId: string,
	invoice: Stripe.Invoice,
): Promise<boolean> {
	const amountCents = Number(invoice.metadata?.amount_cents)
	if (
		invoice.metadata?.workspace_id !== workspaceId ||
		!Number.isSafeInteger(amountCents) ||
		amountCents <= 0
	) {
		// Nothing safe to credit. Acknowledge: a retry would read the same invoice.
		logger.error('Auto top-up invoice paid without a usable workspace or amount', {
			invoiceId: invoice.id,
			workspaceId,
		})
		return false
	}
	const credited = await creditPaidAutoTopUp(tx, {
		workspaceId,
		actorId: await getOrCreateStripeSystemActor(tx, workspaceId),
		token: invoice.metadata?.claim ?? null,
		invoiceId: invoice.id as string,
		amountCents,
		nowMs: Date.now(),
	})
	if (credited) {
		logger.warn('Auto top-up credited from the paid-invoice event', {
			invoiceId: invoice.id,
			workspaceId,
			amountCents,
		})
	}
	return credited
}

/**
 * Get-or-create the shared "Stripe" system actor used to attribute
 * webhook-driven audit events, mirroring the pattern in
 * `routes/integrations.ts` (system actor per provider, ensured as a
 * workspace member so the events row's workspace-scoped reads resolve it).
 */
async function getOrCreateStripeSystemActor(tx: Tx, workspaceId: string): Promise<string> {
	let [systemActor] = await tx
		.select({ id: actors.id })
		.from(actors)
		.where(and(eq(actors.type, 'system'), eq(actors.name, STRIPE_SYSTEM_ACTOR_NAME)))
		.limit(1)

	if (!systemActor) {
		const [newActor] = await tx
			.insert(actors)
			.values({
				type: 'system',
				name: STRIPE_SYSTEM_ACTOR_NAME,
			})
			.returning({ id: actors.id })
		if (!newActor) {
			throw new Error('Failed to create Stripe system actor')
		}
		systemActor = newActor
	}

	const [existingMember] = await tx
		.select({ workspaceId: workspaceMembers.workspaceId })
		.from(workspaceMembers)
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				eq(workspaceMembers.actorId, systemActor.id),
			),
		)
		.limit(1)

	if (!existingMember) {
		await tx.insert(workspaceMembers).values({
			workspaceId,
			actorId: systemActor.id,
			role: 'system',
		})
	}

	return systemActor.id
}

export default app
