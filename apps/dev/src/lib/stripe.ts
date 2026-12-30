import {
	CREDIT_TOPUP_MAX_DKK,
	CREDIT_TOPUP_MIN_DKK,
	CREDIT_TOPUP_PRESETS_DKK,
	PAID_PLANS,
	type PaidPlan,
	ULTRA_INCLUDED_USERS,
} from '@maskin/shared'
import Stripe from 'stripe'
import {
	LEGACY_USD_PRO_HARD_CAP_USD_CENTS,
	LEGACY_USD_TEAM_HARD_CAP_USD_CENTS,
	resolvePlanCapCents,
} from './billing-defaults'
import { logger } from './logger'

export type PaidMaskinPlan = PaidPlan

// ── Delta 1c — Adaptive Pricing note ───────────────────────────────────────
//
// Adaptive Pricing is on every Checkout Session and remains compatible with
// Stripe Tax once the Delta 1 flags land. Two constraints that follow, for
// the finance/ops team when they read a filing:
//   1. Tax is calculated on the Price currency, NOT the presentment currency.
//      Small reconciliation deltas (single-digit basis points) will appear on
//      filings for non-USD/DKK/EUR presentments — that's Adaptive Pricing's
//      FX layer running underneath Stripe Tax's per-Price calculation.
//   2. Filing conversion uses tax-authority FX, not the customer-facing FX
//      that Adaptive Pricing shows the buyer. Same reason — the two FX
//      pipelines are independent.
// No code change lives at this comment; it exists so a future reader diffing
// a filing against a receipt doesn't chase a phantom bug.

// ── Delta 1b — currency & amount bounds for the custom-amount top-up ──────
//
// Per bet spec, custom top-up amounts are resolved to the customer's currency
// at Checkout Session creation from country → currency table (US→USD,
// EU-member→EUR, DK→DKK, everything else falls back to USD via Adaptive
// Pricing). All three currencies are baked into the maskin_credits_custom
// Price's currency_options; the app-side min/preset/max below matches what
// Stripe's Price object enforces on the outside so a caller can only build
// a Session Stripe will accept.
export type MaskinCreditsCurrency = 'usd' | 'eur' | 'dkk'
export const MASKIN_CREDITS_CURRENCIES: readonly MaskinCreditsCurrency[] = ['usd', 'eur', 'dkk']

/**
 * Type-narrow a raw currency string (from Stripe or an awaiting_vies row) to
 * a `MaskinCreditsCurrency`. Returns `null` for anything else — callers log
 * and fall back to `'usd'` so a rogue value credits raw minor units rather
 * than silently converting through an unknown rate. Defensive per CTO fix #4
 * (10 Sep 2026): the awaiting_vies CHECK constraint guards `kind` but not
 * `currency`, and Stripe's `session.currency` is a lowercase ISO-4217 string
 * that carries no such constraint at all.
 */
export function assertCreditsCurrency(
	value: string | null | undefined,
): MaskinCreditsCurrency | null {
	if (!value) return null
	const lower = value.toLowerCase()
	return (MASKIN_CREDITS_CURRENCIES as readonly string[]).includes(lower)
		? (lower as MaskinCreditsCurrency)
		: null
}

export interface CreditsAmountBounds {
	min: number
	preset: number
	max: number
}
export const CREDIT_TOPUP_BOUNDS_MINOR: Record<MaskinCreditsCurrency, CreditsAmountBounds> = {
	usd: { min: 2500, preset: 5000, max: 500000 },
	dkk: {
		min: CREDIT_TOPUP_MIN_DKK * 100,
		preset: CREDIT_TOPUP_PRESETS_DKK[1] * 100,
		max: CREDIT_TOPUP_MAX_DKK * 100,
	},
	eur: { min: 2250, preset: 4500, max: 450000 },
}

/**
 * Free Trial price (tax-exclusive replacement per bet Delta 3). Held here for
 * reference: the pre-bet archived price `price_1U1RPeK6EV92oY0m3UIAnvnp` is
 * NOT referenced anywhere in the codebase (verified via grep across apps/,
 * packages/, scripts/, .env.example — zero hits). Delta 3's swap is therefore
 * vacuously true on the "no old-price hits" side; naming the replacement here
 * pins the intent so a future signup wiring picks up the tax-exclusive price
 * rather than reintroducing the archived one.
 */
export const MASKIN_FREE_TRIAL_PRICE_ID = 'price_1UB7AaK6EV92oY0mB37GrcOA'
export const MASKIN_FREE_TRIAL_LOOKUP_KEY = 'maskin_free_trial'

/**
 * The archived live-mode Starter 349 price. One live trial subscription (two
 * seats plus LinkedIn) still sits on it, so the webhook reads it as Standard
 * until the CCO moves that subscription to the Standard 349 price. Remove this
 * constant once the subscription has moved (the live-mode id means it never
 * matches a test-mode price).
 */
export const MASKIN_ARCHIVED_STARTER_349_PRICE_ID = 'price_1UgJqwK6EV92oY0mI7PjdK0m'

/**
 * Delta 1 Checkout Session params — added to EVERY stripe.checkout.sessions.create
 * call built by createCheckoutSession, createCreditCheckoutSession, and
 * createLinkedInAddonCheckoutSession.
 *
 * customer_update is only valid when the session already has a Customer
 * attached. Stripe rejects a session at creation with "customer_update can
 * only be used with customer." if customer_update is set while `customer` is
 * not — the "attach the collected billing address to the persisted customer"
 * semantics are meaningless when no persisted customer exists yet. For a
 * first-time buyer (no existingCustomerId), the Customer is minted during
 * Checkout and Stripe populates its address from the collected billing_address
 * automatically, so customer_update must be omitted. Callers pass
 * `hasCustomer` reflecting whether they will also set `params.customer`.
 *
 * Callers spread this into their SessionCreateParams object; do not mutate it.
 */
export function vatCheckoutSessionParams(opts: { hasCustomer: boolean }): Pick<
	Stripe.Checkout.SessionCreateParams,
	'automatic_tax' | 'tax_id_collection' | 'billing_address_collection' | 'customer_update'
> {
	const base = {
		automatic_tax: { enabled: true },
		tax_id_collection: {
			enabled: true,
			required: 'never' as const,
		},
		billing_address_collection: 'required' as const,
	}
	if (!opts.hasCustomer) return base
	return {
		...base,
		customer_update: {
			address: 'auto',
			name: 'auto',
		},
	}
}

export interface StripeEnv {
	secretKey: string
	webhookSecret: string
	/** The old dollar Pro price ($49). Still mapped so a subscription on it keeps its plan; never sold. */
	pricePro: string
	/** The old dollar Team price ($200). Still mapped so a subscription on it keeps its plan; never sold. */
	priceTeam: string
	/**
	 * The old kroner prices (one per plan, tax exclusive). No longer sold, but
	 * still read so the webhook recognises a subscription that is already on
	 * one and keeps its plan. Null when the id is not set in this environment.
	 */
	priceDkk: Record<PaidMaskinPlan, string | null>
	/**
	 * The per-seat kroner prices checkout sells (tax exclusive). Starter,
	 * Standard and Pro are one line at the seat price with quantity = seats;
	 * Ultra is a base price (three users) plus an extra-user price for every
	 * user beyond the third. Null when unset: checkout for that plan then fails
	 * with a clear message and the webhook cannot recognise the price.
	 */
	priceSeat: {
		starter: string | null
		standard: string | null
		pro: string | null
		ultraBase: string | null
		ultraSeat: string | null
	}
	/**
	 * Recurring monthly price for one connected LinkedIn identity. The plan surface reads the amount and currency from it. Optional,
	 * unlike the plan prices: a deployment that has not created the Stripe
	 * Product yet still boots, and the add-on simply cannot be billed — every
	 * call site checks for null and says so, rather than throwing at boot and
	 * taking the whole API down over a feature most workspaces do not use.
	 */
	priceLinkedinIdentity: string | null
	/**
	 * Stripe Price id backing the maskin_credits_custom Product — the "customer
	 * picks the number" credit top-up Price whose Product carries the tax_code
	 * Stripe Tax classifies against. Environment-specific (test-mode and
	 * live-mode Products are different Stripe objects with different ids), so
	 * it must come from env rather than the codebase. Optional: null when unset,
	 * which disables the credit top-up (`POST /billing/credits/checkout` → 404)
	 * without affecting subscription checkout.
	 */
	priceCreditsCustom: string | null
}

interface CheckoutInputs {
	workspaceId: string
	plan: SellablePlan
	/** Total user seats to bill. Starter, Standard and Pro charge every seat; Ultra charges the base plus seats - 3. */
	seatCount: number
	successUrl: string
	cancelUrl: string
	existingCustomerId?: string | null
}

interface CreditCheckoutInputs {
	workspaceId: string
	/**
	 * Amount to top up, in the minor units of `currency`. Passed to the
	 * maskin_credits_custom Price via price_data override so Stripe Tax can
	 * classify it.
	 */
	amountMinor: number
	successUrl: string
	cancelUrl: string
	/** Undefined for a first-time buyer — Stripe Checkout mints the customer
	 *  and the webhook persists the id. */
	existingCustomerId?: string | null
	/** Currency for the top-up. Defaults to 'usd'; the kroner top-up passes 'dkk'. */
	currency?: MaskinCreditsCurrency
}

let cachedClient: Stripe | null = null

/**
 * Read Stripe config from the environment. Throws synchronously if any
 * required var is missing so misconfiguration surfaces at boot/first-request,
 * not as a webhook silent-fail much later.
 */
export function readStripeEnv(env: NodeJS.ProcessEnv = process.env): StripeEnv {
	const required = [
		'STRIPE_SECRET_KEY',
		'STRIPE_WEBHOOK_SECRET',
		'STRIPE_PRICE_PRO',
		'STRIPE_PRICE_TEAM',
	] as const
	const missing = required.filter((k) => !env[k])
	if (missing.length > 0) {
		throw new Error(`Stripe env vars missing: ${missing.join(', ')}`)
	}
	return {
		secretKey: env.STRIPE_SECRET_KEY as string,
		webhookSecret: env.STRIPE_WEBHOOK_SECRET as string,
		pricePro: env.STRIPE_PRICE_PRO as string,
		priceTeam: env.STRIPE_PRICE_TEAM as string,
		priceDkk: {
			starter: env.STRIPE_PRICE_STARTER_DKK || null,
			// No old kroner Standard price exists; the archived Starter 349 id is
			// mapped to Standard by MASKIN_ARCHIVED_STARTER_349_PRICE_ID.
			standard: null,
			pro: env.STRIPE_PRICE_PRO_DKK || null,
			team: env.STRIPE_PRICE_TEAM_DKK || null,
			ultra: env.STRIPE_PRICE_ULTRA_DKK || null,
		},
		priceSeat: {
			starter: env.STRIPE_PRICE_STARTER_SEAT_DKK || null,
			standard: env.STRIPE_PRICE_STANDARD_SEAT_DKK || null,
			pro: env.STRIPE_PRICE_PRO_SEAT_DKK || null,
			ultraBase: env.STRIPE_PRICE_ULTRA_BASE_DKK || null,
			ultraSeat: env.STRIPE_PRICE_ULTRA_SEAT_DKK || null,
		},
		priceLinkedinIdentity: env.STRIPE_PRICE_LINKEDIN_IDENTITY || null,
		priceCreditsCustom: env.STRIPE_PRICE_USAGE_CREDITS || env.STRIPE_PRICE_CREDITS_CUSTOM || null,
	}
}

// Pinned explicitly (rather than left to the SDK's bundled default) because
// overage billing depends on the Billing Meters API's current shape — an
// unpinned client silently picking up a newer default apiVersion on a stripe@17
// bump could change meter-event semantics out from under us.
const STRIPE_API_VERSION: Stripe.LatestApiVersion = '2025-02-24.acacia'

export function getStripeClient(env?: StripeEnv): Stripe {
	if (cachedClient) return cachedClient
	const cfg = env ?? readStripeEnv()
	cachedClient = new Stripe(cfg.secretKey, {
		apiVersion: STRIPE_API_VERSION,
		typescript: true,
	})
	return cachedClient
}

/**
 * Whether the configured Stripe key is a live-mode key. For events that have no Stripe object to
 * read `livemode` from (a promo trial never calls Stripe). Anything but a live key reads as test.
 */
export function isStripeLivemode(secretKey: string | undefined = process.env.STRIPE_SECRET_KEY) {
	return Boolean(secretKey && /^(sk|rk)_live_/.test(secretKey))
}

/** Test seam — drop the cached client so a fresh client picks up new env. */
export function resetStripeClientForTests() {
	cachedClient = null
}

/** The plans checkout can sell. Team is legacy: it is no longer sold. */
export const SELLABLE_PLANS = ['starter', 'standard', 'pro', 'ultra'] as const
export type SellablePlan = (typeof SELLABLE_PLANS)[number]

/** The env var behind each seat price, so a failed lookup key resolution names the setting to fix. */
const SEAT_PRICE_ENV_VARS: Record<keyof StripeEnv['priceSeat'], string> = {
	starter: 'STRIPE_PRICE_STARTER_SEAT_DKK',
	standard: 'STRIPE_PRICE_STANDARD_SEAT_DKK',
	pro: 'STRIPE_PRICE_PRO_SEAT_DKK',
	ultraBase: 'STRIPE_PRICE_ULTRA_BASE_DKK',
	ultraSeat: 'STRIPE_PRICE_ULTRA_SEAT_DKK',
}

/**
 * Resolved lookup keys, keyed by the key itself. A lookup key is the same
 * string in test and live mode; the client decides which mode's Price comes
 * back, so a successful resolution is kept for the life of the process. A failed
 * one is dropped so the next call retries. Tests clear the map.
 */
const resolvedSeatLookupKeys = new Map<string, Promise<string>>()

/** Test seam — drop cached lookup-key resolutions so a fresh stubbed client is consulted. */
export function resetStripeLookupKeyCacheForTests() {
	resolvedSeatLookupKeys.clear()
}

function isStripePriceId(value: string): boolean {
	return value.startsWith('price_')
}

/**
 * A seat env value may be a Stripe price id or a lookup key. A price id is
 * returned as is; a lookup key is resolved through Stripe once and cached, so
 * the same value works in test and live mode without a per-checkout call.
 * Throws with the env var name and the key when no Price carries the key, so a
 * misconfigured environment fails loudly instead of at a buyer's click.
 */
async function resolveSeatPriceValue(
	stripe: Stripe,
	value: string,
	envVarName: string,
): Promise<string> {
	if (isStripePriceId(value)) return value
	let pending = resolvedSeatLookupKeys.get(value)
	if (!pending) {
		pending = stripe.prices.list({ lookup_keys: [value], limit: 1 }).then((prices) => {
			const price = prices.data[0]
			if (!price) {
				throw new Error(
					`${envVarName} holds the Stripe lookup key "${value}" but no price with that lookup key exists`,
				)
			}
			return price.id
		})
		resolvedSeatLookupKeys.set(value, pending)
		// A failed resolution must not stay cached: a transient Stripe error would
		// otherwise break checkout for this plan until the process restarts. Drop
		// the entry so the next call retries. This also marks the rejection handled,
		// so it does not surface as an unhandled rejection if the first caller awaits
		// it a moment later. The identity check keeps a newer entry from being dropped.
		const failed = pending
		void failed.catch(() => {
			if (resolvedSeatLookupKeys.get(value) === failed) resolvedSeatLookupKeys.delete(value)
		})
	}
	return pending
}

function resolveSeatPriceOrNull(
	stripe: Stripe,
	value: string | null,
	envVarName: string,
): Promise<string | null> {
	return value ? resolveSeatPriceValue(stripe, value, envVarName) : Promise.resolve(null)
}

/**
 * Return the env with every configured seat value resolved to a price id.
 * Price ids pass through untouched, so an environment that already holds the
 * live ids (production today) makes no Stripe call. Call this from the async
 * callers (checkout creation, the webhook) and pass the result to the sync,
 * I/O-free `seatPriceLines`, `planForPriceId` and `seatsForSubscription`.
 */
export async function resolveSeatPriceIds(stripe: Stripe, env: StripeEnv): Promise<StripeEnv> {
	const [starter, standard, pro, ultraBase, ultraSeat] = await Promise.all([
		resolveSeatPriceOrNull(stripe, env.priceSeat.starter, SEAT_PRICE_ENV_VARS.starter),
		resolveSeatPriceOrNull(stripe, env.priceSeat.standard, SEAT_PRICE_ENV_VARS.standard),
		resolveSeatPriceOrNull(stripe, env.priceSeat.pro, SEAT_PRICE_ENV_VARS.pro),
		resolveSeatPriceOrNull(stripe, env.priceSeat.ultraBase, SEAT_PRICE_ENV_VARS.ultraBase),
		resolveSeatPriceOrNull(stripe, env.priceSeat.ultraSeat, SEAT_PRICE_ENV_VARS.ultraSeat),
	])
	return {
		...env,
		priceSeat: { starter, standard, pro, ultraBase, ultraSeat },
	}
}

/**
 * Start resolving configured seat lookup keys at boot without awaiting the
 * Stripe call, so a bad key fails loudly at startup rather than only on the
 * first buyer's checkout. An environment that holds price ids makes no call.
 * No Stripe config (local dev without billing) is not an error here.
 */
export function warmStripeSeatPriceIds(): void {
	let env: StripeEnv
	try {
		env = readStripeEnv()
	} catch {
		return
	}
	void resolveSeatPriceIds(getStripeClient(env), env).catch((err) => {
		logger.error('Stripe seat price lookup key did not resolve', {
			error: err instanceof Error ? err.message : String(err),
		})
	})
}

/**
 * The line items for a per-seat checkout. Starter, Standard and Pro are one
 * line at the seat price with quantity = seats. Ultra's base price covers `ULTRA_INCLUDED_USERS`
 * users, plus the extra-user price for every user beyond them (the extra line is
 * omitted at three or fewer). Throws when this environment has no id for a line
 * it needs.
 */
export function seatPriceLines(
	plan: SellablePlan,
	seatCount: number,
	env: StripeEnv,
): Stripe.Checkout.SessionCreateParams.LineItem[] {
	if (plan === 'starter' || plan === 'standard' || plan === 'pro') {
		const price = env.priceSeat[plan]
		if (!price) {
			throw new Error(`STRIPE_PRICE_${plan.toUpperCase()}_SEAT_DKK is not configured`)
		}
		return [{ price, quantity: seatCount }]
	}
	const base = env.priceSeat.ultraBase
	if (!base) {
		throw new Error('STRIPE_PRICE_ULTRA_BASE_DKK is not configured')
	}
	const lines: Stripe.Checkout.SessionCreateParams.LineItem[] = [{ price: base, quantity: 1 }]
	const extraUsers = Math.max(0, seatCount - ULTRA_INCLUDED_USERS)
	if (extraUsers > 0) {
		const extra = env.priceSeat.ultraSeat
		if (!extra) {
			throw new Error('STRIPE_PRICE_ULTRA_SEAT_DKK is not configured')
		}
		lines.push({ price: extra, quantity: extraUsers })
	}
	return lines
}

/**
 * True when the price is the LinkedIn add-on's. The Stripe webhook uses this
 * to tell an add-on subscription from a plan subscription: both arrive as
 * `customer.subscription.*` on the same customer, and without this check a
 * trial workspace's add-on subscription would overwrite
 * `stripe_subscription_id` (making the add-on look like the plan) and its
 * cancellation would run the plan-downgrade path.
 */
export function isLinkedInAddonPrice(priceId: string | null, env: StripeEnv): boolean {
	if (!priceId || !env.priceLinkedinIdentity) return false
	return priceId === env.priceLinkedinIdentity
}

/**
 * Which plan a Stripe price id stands for: the per-seat kroner prices checkout
 * sells (both Ultra lines map to ultra), the archived Starter 349 price the one
 * live trial subscription still sits on (Standard), the old kroner prices, plus
 * the two old dollar prices (Pro, Team) that exist until the paying customer is
 * moved.
 */
export function planForPriceId(priceId: string, env: StripeEnv): PaidMaskinPlan | null {
	if (priceId === env.priceSeat.starter) return 'starter'
	if (priceId === env.priceSeat.standard) return 'standard'
	if (priceId === env.priceSeat.pro) return 'pro'
	if (priceId === env.priceSeat.ultraBase || priceId === env.priceSeat.ultraSeat) return 'ultra'
	// Checked before the old kroner prices: while STRIPE_PRICE_STARTER_DKK still
	// holds the archived 349 id, the subscription must read as Standard, not Starter.
	if (priceId === MASKIN_ARCHIVED_STARTER_349_PRICE_ID) return 'standard'
	for (const plan of PAID_PLANS) {
		if (env.priceDkk[plan] === priceId) return plan
	}
	if (priceId === env.pricePro) return 'pro'
	if (priceId === env.priceTeam) return 'team'
	return null
}

/** True for the old dollar Pro and Team prices, which keep their old dollar caps. */
export function isLegacyUsdPrice(priceId: string, env: StripeEnv): boolean {
	return priceId === env.pricePro || priceId === env.priceTeam
}

/**
 * The hard cap (USD cents) to store when a subscription sits on this price.
 * The old dollar prices keep their old dollar caps; every kroner price gets the
 * plan's included amount from the one resolver.
 */
export function hardCapForPrice(plan: PaidMaskinPlan, priceId: string, env: StripeEnv): number {
	if (isLegacyUsdPrice(priceId, env)) {
		return plan === 'team' ? LEGACY_USD_TEAM_HARD_CAP_USD_CENTS : LEGACY_USD_PRO_HARD_CAP_USD_CENTS
	}
	return resolvePlanCapCents(plan)
}

/**
 * Build the args for a Checkout Session that creates a Stripe Customer
 * tagged with our workspaceId. The customer is the durable link between
 * Stripe and Maskin — webhooks fired post-checkout reference the customer,
 * not the session, so we mirror workspace_id into customer.metadata for
 * fallback lookups too.
 */
export async function createCheckoutSession(
	stripe: Stripe,
	inputs: CheckoutInputs,
	env: StripeEnv,
): Promise<Stripe.Checkout.Session> {
	const metadata = {
		workspace_id: inputs.workspaceId,
		plan: inputs.plan,
		seats: String(inputs.seatCount),
	}
	// A seat env value may be a lookup key; resolve it here, in the async
	// caller, so seatPriceLines and planForPriceId stay sync and I/O-free.
	const resolvedEnv = await resolveSeatPriceIds(stripe, env)
	const params: Stripe.Checkout.SessionCreateParams = {
		mode: 'subscription',
		client_reference_id: inputs.workspaceId,
		success_url: inputs.successUrl,
		cancel_url: inputs.cancelUrl,
		line_items: seatPriceLines(inputs.plan, inputs.seatCount, resolvedEnv),
		metadata,
		subscription_data: { metadata },
		// Delta 1 (VAT bet). customer_update is conditional on there being a
		// customer to update — see the helper.
		...vatCheckoutSessionParams({ hasCustomer: Boolean(inputs.existingCustomerId) }),
	}
	if (inputs.existingCustomerId) {
		params.customer = inputs.existingCustomerId
	}
	const session = await stripe.checkout.sessions.create(params)
	logger.info('Stripe checkout session created', {
		workspaceId: inputs.workspaceId,
		plan: inputs.plan,
		seats: inputs.seatCount,
		sessionId: session.id,
	})
	return session
}

interface BillingPortalInputs {
	customerId: string
	returnUrl: string
}

/**
 * Mint a Stripe customer-portal session for one workspace's customer. The
 * portal is Stripe-hosted, so the address must be created per request and for
 * the signed-in customer. A fixed `billing.stripe.com/p/login/<code>` link only
 * resolves when the account has its portal login page switched on with that
 * exact code; without it the address answers 404 for every customer.
 */
export async function createBillingPortalSession(
	stripe: Stripe,
	inputs: BillingPortalInputs,
): Promise<Stripe.BillingPortal.Session> {
	const session = await stripe.billingPortal.sessions.create({
		customer: inputs.customerId,
		return_url: inputs.returnUrl,
	})
	logger.info('Stripe billing portal session created', { customerId: inputs.customerId })
	return session
}

/** Metadata discriminator the webhook uses to route a `mode: 'payment'` checkout.session.completed to the credit-topup branch instead of the subscription-mirroring branch. */
export const CREDIT_TOPUP_METADATA_KIND = 'credit_topup'

/**
 * One-time-payment Checkout Session for a prepaid usage-credits top-up. Uses
 * inline `price_data` (no pre-created Stripe Price) since the amount is
 * user-chosen. Always attached to the workspace's existing Stripe Customer —
 * this flow is only reachable from an already-paid pro/team subscription
 * (see `POST /billing/credits/checkout`). A workspace with no customer yet (Free)
 * lets Checkout mint one; the webhook stores it.
 */
export async function createCreditCheckoutSession(
	stripe: Stripe,
	inputs: CreditCheckoutInputs,
	env: StripeEnv,
): Promise<Stripe.Checkout.Session> {
	const currency: MaskinCreditsCurrency = inputs.currency ?? 'usd'
	if (!env.priceCreditsCustom) {
		throw new Error('STRIPE_PRICE_USAGE_CREDITS is not configured')
	}

	// Delta 1b: migrate off ad-hoc `price_data` onto the Stripe-managed
	// `maskin_credits_custom` Price. Stripe Tax can only classify a Price
	// object (via its tax_behavior + product tax code), not an inline
	// price_data blob, so this swap is what unlocks VAT calculation on the
	// custom-amount top-up. Amount is overridden via price_data on top of
	// the Price to keep the "customer chooses the number" behaviour Stripe
	// otherwise takes off a fixed-Price line item.
	const params: Stripe.Checkout.SessionCreateParams = {
		mode: 'payment',
		customer: inputs.existingCustomerId ?? undefined,
		client_reference_id: inputs.workspaceId,
		success_url: inputs.successUrl,
		cancel_url: inputs.cancelUrl,
		line_items: [
			{
				price_data: {
					currency,
					product: (await stripe.prices.retrieve(env.priceCreditsCustom)).product as string,
					unit_amount: inputs.amountMinor,
					tax_behavior: 'exclusive',
				},
				quantity: 1,
			},
		],
		// Delta 1 payload additions PLUS invoice_creation (payment mode only —
		// subscription mode gets an invoice automatically from Stripe Billing).
		// The invoice PDF is the legally-required document for reverse-charge
		// sales (EU VAT Directive Art. 226(11a)). customer_update is only
		// emitted when a customer is attached — see the helper.
		...vatCheckoutSessionParams({ hasCustomer: Boolean(inputs.existingCustomerId) }),
		invoice_creation: { enabled: true },
		metadata: {
			workspace_id: inputs.workspaceId,
			kind: CREDIT_TOPUP_METADATA_KIND,
			// Legacy key name: the value is minor units of `currency`. The webhook reads it.
			amount_usd_cents: String(inputs.amountMinor),
			currency,
		},
	}
	const session = await stripe.checkout.sessions.create(params)
	logger.info('Stripe credit top-up checkout session created', {
		workspaceId: inputs.workspaceId,
		amountMinor: inputs.amountMinor,
		currency,
		sessionId: session.id,
	})
	return session
}

/**
 * Verify a raw webhook payload + signature and return the parsed event.
 * Wraps stripe.webhooks.constructEvent so callers don't pull Stripe types.
 */
export function verifyStripeWebhook(
	stripe: Stripe,
	rawBody: string,
	signature: string,
	webhookSecret: string,
): Stripe.Event {
	return stripe.webhooks.constructEvent(rawBody, signature, webhookSecret)
}

type StripeEventName =
	| 'checkout.session.completed'
	| 'customer.subscription.created'
	| 'customer.subscription.updated'
	| 'customer.subscription.deleted'
	| 'invoice.paid'
	| 'invoice.payment_failed'
	| 'customer.tax_id.created'
	| 'customer.tax_id.updated'
	| 'customer.tax_id.deleted'
	| 'charge.dispute.created'
	| 'charge.refunded'

// Front-door acceptance list for `POST /api/webhooks/stripe`. An event type
// not in this Set is 200-acked with `unhandled_event_type` and applyEvent
// never runs — see routes/stripe-webhook.ts. The four VAT-bet event types
// (customer.tax_id.* + charge.dispute.created) are listed HERE in Task 1 so
// that Task 2's applyEvent branches can be added without a Task-1-shaped
// front-door regression. Task 2 (VAT webhook state machine) wires the
// applyEvent switch cases; between merges any of these events arriving
// early is handled by the Task 2 branches being present at applyEvent time.
const HANDLED_EVENTS = new Set<string>([
	'checkout.session.completed',
	'customer.subscription.created',
	'customer.subscription.updated',
	'customer.subscription.deleted',
	'invoice.paid',
	'invoice.payment_failed',
	'customer.tax_id.created',
	'customer.tax_id.updated',
	'customer.tax_id.deleted',
	'charge.dispute.created',
	// Analytics only (refund_issued); it changes no workspace state.
	'charge.refunded',
])

export function isHandledStripeEvent(eventType: string): eventType is StripeEventName {
	return HANDLED_EVENTS.has(eventType)
}

/**
 * Resolve the Maskin workspace_id that a Stripe event applies to.
 * Priority: checkout-session.client_reference_id → object.metadata →
 * subscription/customer.metadata. Returns null if no link can be found;
 * the webhook handler is responsible for choosing what to do (we ack with
 * `skipped: true` rather than 4xx so Stripe doesn't keep retrying).
 */
export function resolveWorkspaceIdFromEvent(event: Stripe.Event): string | null {
	const obj = event.data.object as unknown as {
		client_reference_id?: string | null
		metadata?: Record<string, string> | null
	}
	if (event.type === 'checkout.session.completed' && obj.client_reference_id) {
		return obj.client_reference_id
	}
	if (obj.metadata && typeof obj.metadata.workspace_id === 'string' && obj.metadata.workspace_id) {
		return obj.metadata.workspace_id
	}
	// `charge.dispute.created` carries a Dispute object, which references
	// a charge (not a customer or workspace) on its top-level `metadata`.
	// The webhook route's fallback (workspaces.settings.billing.stripe_customer_id)
	// picks this up when the caller resolves the customer id from the charge
	// (see stripe-webhook.ts `customerIdFromEvent` extension); nothing to do
	// here beyond returning null so the fallback path runs.
	// (CTO deliverability review fix #2, 10 Sep 2026.)
	return null
}

/** Map a Stripe subscription's status to the slot we keep on workspace settings. */
export function mapSubscriptionStatus(
	stripeStatus: Stripe.Subscription.Status,
): 'active' | 'past_due' | 'canceled' | 'incomplete' {
	switch (stripeStatus) {
		case 'active':
		case 'trialing':
			return 'active'
		case 'past_due':
		case 'unpaid':
			return 'past_due'
		case 'canceled':
		case 'incomplete_expired':
			return 'canceled'
		default:
			return 'incomplete'
	}
}

/** Every price id on a subscription, in item order. A plan subscription can carry the LinkedIn add-on as a second item. */
export function priceIdsFromSubscription(subscription: Stripe.Subscription): string[] {
	const ids: string[] = []
	for (const item of subscription.items?.data ?? []) {
		if (item?.price?.id) ids.push(item.price.id)
	}
	return ids
}

/**
 * Total paid user seats on a per-seat subscription, read from its line items.
 * Total paid user seats on a per-seat subscription, read from its line items.
 * Starter, Standard and Pro are one line at the seat price; Ultra's base line
 * covers `ULTRA_INCLUDED_USERS` users and its extra-user line adds one seat
 * each, so the count stays a count of people. The archived Starter 349 price
 * also counts as Standard seats, so the one live trial subscription keeps its
 * paid seat cap before it is moved. Returns null for a subscription on the old
 * USD or old DKK prices, so the webhook never writes seats for a legacy payer.
 */
export function seatsForSubscription(
	subscription: Stripe.Subscription,
	env: StripeEnv,
): number | null {
	let starter = 0
	let standard = 0
	let pro = 0
	let ultraBase = 0
	let ultraSeat = 0
	for (const item of subscription.items?.data ?? []) {
		const priceId = item?.price?.id
		if (!priceId) continue
		const quantity = typeof item.quantity === 'number' ? item.quantity : 1
		if (priceId === env.priceSeat.starter) starter += quantity
		else if (priceId === env.priceSeat.standard || priceId === MASKIN_ARCHIVED_STARTER_349_PRICE_ID)
			standard += quantity
		else if (priceId === env.priceSeat.pro) pro += quantity
		else if (priceId === env.priceSeat.ultraBase) ultraBase += quantity
		else if (priceId === env.priceSeat.ultraSeat) ultraSeat += quantity
	}
	if (starter > 0) return starter
	if (standard > 0) return standard
	if (pro > 0) return pro
	if (ultraBase > 0 || ultraSeat > 0) return ultraBase * ULTRA_INCLUDED_USERS + ultraSeat
	return null
}

/**
 * Find the plan on a subscription by matching price ids on ANY item, not only
 * the first: the add-on item can sit before the plan item, and reading just the
 * first one used to mistake a plan subscription for the add-on's. Returns null
 * when no item carries a known plan price.
 */
export function planFromSubscription(
	subscription: Stripe.Subscription,
	env: StripeEnv,
): { plan: PaidMaskinPlan; priceId: string } | null {
	for (const priceId of priceIdsFromSubscription(subscription)) {
		const plan = planForPriceId(priceId, env)
		if (plan) return { plan, priceId }
	}
	return null
}

/**
 * Metadata discriminator marking a Checkout Session (and the subscription it
 * creates) as the LinkedIn Identity add-on's own. A trial workspace has no
 * plan subscription to attach an item to, so it gets a second, single-line
 * subscription — and the webhook has to be able to tell the two apart on the
 * same customer. `isLinkedInAddonPrice` is the primary discriminator; this
 * metadata is the belt-and-braces one, and survives a price id rotation.
 */
export const LINKEDIN_ADDON_METADATA_KIND = 'linkedin_identity_addon'

interface LinkedInAddonCheckoutInputs {
	workspaceId: string
	quantity: number
	successUrl: string
	cancelUrl: string
	/** Reused when the workspace already has a Stripe customer; null creates one. */
	existingCustomerId?: string | null
}

/**
 * Checkout Session for the LinkedIn add-on as a standalone subscription.
 * Only used when the workspace has NO plan subscription (trial) — a pro/team
 * workspace gets the add-on as an item on the plan subscription instead, so
 * the $49 lands on the same invoice as the plan rather than billing
 * separately on its own anniversary.
 */
export async function createLinkedInAddonCheckoutSession(
	stripe: Stripe,
	inputs: LinkedInAddonCheckoutInputs,
	env: StripeEnv,
): Promise<Stripe.Checkout.Session> {
	if (!env.priceLinkedinIdentity) {
		throw new Error('STRIPE_PRICE_LINKEDIN_IDENTITY is not configured')
	}
	const metadata = {
		workspace_id: inputs.workspaceId,
		kind: LINKEDIN_ADDON_METADATA_KIND,
	}
	const params: Stripe.Checkout.SessionCreateParams = {
		mode: 'subscription',
		client_reference_id: inputs.workspaceId,
		success_url: inputs.successUrl,
		cancel_url: inputs.cancelUrl,
		line_items: [{ price: env.priceLinkedinIdentity, quantity: inputs.quantity }],
		metadata,
		subscription_data: { metadata },
		// Delta 1 (VAT bet) also applies to the LinkedIn Identity add-on.
		// Non-blocking spec correction from CTO's 10 Sep deliverability review:
		// the third builder was originally undernamed in the shaping doc.
		...vatCheckoutSessionParams({ hasCustomer: Boolean(inputs.existingCustomerId) }),
	}
	if (inputs.existingCustomerId) {
		params.customer = inputs.existingCustomerId
	}
	const session = await stripe.checkout.sessions.create(params)
	logger.info('LinkedIn add-on checkout session created', {
		workspaceId: inputs.workspaceId,
		quantity: inputs.quantity,
		sessionId: session.id,
	})
	return session
}
