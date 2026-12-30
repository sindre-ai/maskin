import type { Database } from '@maskin/db'
import { INTEGRATION_STATUS_ACTIVE, integrations } from '@maskin/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { logger } from './logger'
import { type StripeEnv, getStripeClient, readStripeEnv } from './stripe'
import type { StripeTrialSnapshot } from './stripe-trial'

/**
 * The LinkedIn-backed LinkedIn provider — the only provider that today bills
 * as a per-connected-identity add-on on top of the workspace subscription.
 * Matches the `provider` value Task 2's LinkedIn connect callback writes into
 * the `integrations` row on `CREATION_SUCCESS`.
 */
export const LINKEDIN_IDENTITY_PROVIDER = 'linkedin-unipile'

/** What Stripe charges for one connected identity per month, in the currency's minor unit. */
export interface LinkedInIdentityUnitPrice {
	unit_amount: number
	currency: string
}

/** The row the plan surface renders when the add-on is active for a workspace. */
export interface LinkedInIdentityAddonLine {
	/** Number of connected `linkedin-unipile` credentials on the workspace. */
	count: number
	/** Per-identity monthly price in the currency's minor unit, or null when Stripe's price cannot be read. */
	unit_price_cents: number | null
	/** Lowercase ISO currency code of the Stripe price, or null with the price. */
	currency: string | null
	/** count × unit_price_cents, or null with the price. */
	monthly_total_cents: number | null
	/**
	 * The free trial on the add-on's own Stripe subscription (a workspace with no plan
	 * subscription has one), as Stripe reports it. Null when that subscription is not trialing,
	 * or when the add-on is an item on the plan subscription: the plan's trial is shown on the
	 * plan then.
	 */
	trial: StripeTrialSnapshot | null
}

// The price is read from the Stripe Price behind STRIPE_PRICE_LINKEDIN_IDENTITY,
// so the number on the plan surface cannot drift from what Stripe invoices. A
// price changes rarely, so one read per process per 10 minutes is plenty.
const UNIT_PRICE_CACHE_TTL_MS = 10 * 60 * 1000
// A slow or failing Stripe must not hang the billing page or add a Stripe call
// to every page load: give the read a few seconds, then remember the failure.
const UNIT_PRICE_READ_TIMEOUT_MS = 4_000
const UNIT_PRICE_FAILURE_TTL_MS = 45 * 1000
let unitPriceCache: {
	priceId: string
	expiresAt: number
	value: Promise<LinkedInIdentityUnitPrice | null>
} | null = null

/** Test seam: drop the cached Stripe price. */
export function _resetLinkedInUnitPriceCache() {
	unitPriceCache = null
}

async function readUnitPrice(
	stripe: Stripe,
	priceId: string,
): Promise<LinkedInIdentityUnitPrice | null> {
	const price = await stripe.prices.retrieve(priceId, { timeout: UNIT_PRICE_READ_TIMEOUT_MS })
	// The line says "per month, per identity": a tiered, metered or non-monthly
	// price cannot be stated that way, so show no price rather than a wrong one.
	if (
		price.unit_amount == null ||
		price.recurring?.interval !== 'month' ||
		price.recurring.interval_count !== 1
	) {
		return null
	}
	return { unit_amount: price.unit_amount, currency: price.currency.toLowerCase() }
}

/**
 * The price Stripe charges per connected identity: the Price the app is
 * configured with under `STRIPE_PRICE_LINKEDIN_IDENTITY`. Returns `null` when
 * no price is configured (nothing is billed then), when Stripe cannot be read,
 * or when the price is not a flat monthly amount. Never throws: the billing
 * page must still load when Stripe is down. A failed read is cached for 45 seconds and the read times out after 4.
 */
export async function getLinkedInIdentityUnitPrice(deps?: {
	stripe?: Stripe
	env?: StripeEnv
	now?: number
}): Promise<LinkedInIdentityUnitPrice | null> {
	const now = deps?.now ?? Date.now()
	try {
		const env = deps?.env ?? readStripeEnv()
		const priceId = env.priceLinkedinIdentity
		if (!priceId) return null
		if (unitPriceCache && unitPriceCache.priceId === priceId && unitPriceCache.expiresAt > now) {
			return await unitPriceCache.value
		}
		const entry: NonNullable<typeof unitPriceCache> = {
			priceId,
			expiresAt: now + UNIT_PRICE_CACHE_TTL_MS,
			value: readUnitPrice(deps?.stripe ?? getStripeClient(env), priceId),
		}
		unitPriceCache = entry
		try {
			return await entry.value
		} catch (err) {
			// Remember the failure briefly so an outage costs one slow call, not one per load.
			if (unitPriceCache === entry) {
				entry.expiresAt = now + UNIT_PRICE_FAILURE_TTL_MS
				entry.value = Promise.resolve(null)
			}
			throw err
		}
	} catch (err) {
		logger.warn('LinkedIn add-on price could not be read from Stripe', {
			error: err instanceof Error ? err.message : String(err),
		})
		return null
	}
}

/**
 * Counts connected LinkedIn identities for a workspace. Filters on
 * `INTEGRATION_STATUS_ACTIVE` — the literal the LinkedIn hosted-wizard callback
 * writes on `CREATION_SUCCESS` (see `CONNECTED_STATUS` in
 * `routes/integrations-linkedin-unipile.ts`) and the one every other reader in
 * the codebase agrees on. Rows in other states (`pending` during the wizard
 * round-trip, `revoked` after a disconnect) do NOT count toward the add-on.
 *
 * Do not re-spell this as a bare string: a status literal no writer produces
 * makes the count silently zero and hides the add-on line for every workspace.
 * The shared constant plus the `IntegrationStatus` union on the column make
 * that a compile error instead.
 *
 * Each row is one connected identity — the actor-scoped unique index
 * (`integrations_ws_actor_provider_null_external_uniq`) permits at most one
 * `linkedin-unipile` credential per (workspace, actor).
 */
export async function getConnectedLinkedInIdentityCount(
	db: Database,
	workspaceId: string,
): Promise<number> {
	const rows = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, LINKEDIN_IDENTITY_PROVIDER),
				eq(integrations.status, INTEGRATION_STATUS_ACTIVE),
			),
		)
	return rows[0]?.n ?? 0
}

/**
 * Builds the add-on line the plan surface renders — or returns `null` when
 * the add-on should be hidden. The route treats `null` as "render nothing",
 * so keeping the branching here means the response-assembly seam stays flat.
 *
 * Hidden when the workspace has zero connected identities or when the
 * workspace is enterprise: both mean the buyer is not paying for LinkedIn
 * connectivity this period.
 *
 * `exempt` is the enterprise entitlement (`lib/enterprise.ts`'s
 * `isEnterprise()`) — the same predicate that exempts a workspace from the
 * plan spend cap and from credit debiting. Connected identities on an
 * enterprise workspace are free, so there is no line to render and
 * `syncLinkedInAddonQuantity` never creates a Stripe item for them.
 */
export function resolveLinkedInIdentityAddon(input: {
	connectedCount: number
	exempt: boolean
	unitPrice: LinkedInIdentityUnitPrice | null
	trial?: StripeTrialSnapshot | null
}): LinkedInIdentityAddonLine | null {
	if (input.exempt) return null
	if (input.connectedCount <= 0) return null
	return {
		count: input.connectedCount,
		unit_price_cents: input.unitPrice?.unit_amount ?? null,
		currency: input.unitPrice?.currency ?? null,
		monthly_total_cents: input.unitPrice
			? input.connectedCount * input.unitPrice.unit_amount
			: null,
		trial: input.trial ?? null,
	}
}
