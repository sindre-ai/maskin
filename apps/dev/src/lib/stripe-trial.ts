import type Stripe from 'stripe'
import { logger } from './logger'

/**
 * A paid plan that starts with a Stripe trial. The app stores a trialing subscription as
 * `active` (see `mapSubscriptionStatus`), so the trial itself is read from Stripe when the
 * Billing page asks for usage. Nothing here changes what Stripe charges.
 */
export interface StripeTrialSnapshot {
	/** Unix seconds: when the trial ends and the first charge is made. */
	ends_at: number
	/**
	 * The first charge as Stripe's upcoming invoice reports it. Null when no charge is coming
	 * (the subscription is set to cancel) or Stripe could not say.
	 */
	first_charge: {
		/** Total of the upcoming invoice, VAT included when Stripe has calculated any. */
		amount_minor: number
		/** The same invoice before VAT. Equal to `amount_minor` when Stripe added no VAT. */
		amount_excl_tax_minor: number
		/** Lowercase ISO 4217 code, as Stripe returns it. */
		currency: string
	} | null
}

const TRIAL_CACHE_TTL_MS = 60_000
const TRIAL_CACHE_CAP = 500

type Entry = { expiresAt: number; value: Promise<StripeTrialSnapshot | null> }
const cache = new Map<string, Entry>()

/** Test seam: drop cached lookups so cases do not see each other's reads. */
export function resetStripeTrialCacheForTests() {
	cache.clear()
}

async function lookupTrial(
	stripe: Stripe,
	subscriptionId: string,
): Promise<StripeTrialSnapshot | null> {
	const sub = await stripe.subscriptions.retrieve(subscriptionId)
	if (sub.status !== 'trialing' || typeof sub.trial_end !== 'number' || sub.trial_end <= 0) {
		return null
	}
	// A trial that is set to cancel never charges, so there is no first charge to announce.
	if (sub.cancel_at_period_end || sub.cancel_at) {
		return { ends_at: sub.trial_end, first_charge: null }
	}
	try {
		// createPreview, not the old retrieveUpcoming: that one returns a 400 on subscriptions in
		// flexible billing mode (Mesh Firm's is one). Both only read.
		const preview = await stripe.invoices.createPreview({ subscription: subscriptionId })
		const total = preview.total
		const excl = preview.total_excluding_tax ?? total
		if (typeof total !== 'number' || !preview.currency) {
			return { ends_at: sub.trial_end, first_charge: null }
		}
		return {
			ends_at: sub.trial_end,
			first_charge: {
				amount_minor: total,
				amount_excl_tax_minor: excl,
				currency: preview.currency,
			},
		}
	} catch (err) {
		// The date is still worth showing without an amount.
		logger.warn('Stripe upcoming invoice lookup failed for a trialing subscription', {
			subscriptionId,
			error: err instanceof Error ? err.message : String(err),
		})
		return { ends_at: sub.trial_end, first_charge: null }
	}
}

/**
 * The trial on a workspace's Stripe subscription, or null when it is not trialing (or Stripe
 * cannot be reached: the Billing page must keep loading). Cached per subscription for a minute so
 * several members opening the page share one Stripe read.
 */
export function readStripeTrial(
	stripe: Stripe,
	subscriptionId: string,
	now: number = Date.now(),
): Promise<StripeTrialSnapshot | null> {
	const existing = cache.get(subscriptionId)
	if (existing && existing.expiresAt > now) return existing.value

	const value = lookupTrial(stripe, subscriptionId).catch((err) => {
		logger.warn('Stripe trial lookup failed', {
			subscriptionId,
			error: err instanceof Error ? err.message : String(err),
		})
		return null
	})
	const entry: Entry = { expiresAt: now + TRIAL_CACHE_TTL_MS, value }
	cache.set(subscriptionId, entry)

	if (cache.size > TRIAL_CACHE_CAP) {
		for (const [k, e] of cache) {
			if (e.expiresAt <= now) cache.delete(k)
		}
	}
	return value
}
