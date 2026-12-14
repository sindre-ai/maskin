/**
 * The Maskin plans in kroner, and the one fixed rate that turns kroner into
 * the dollars usage is metered in. Backend (`apps/dev/src/lib/billing-defaults.ts`,
 * the caps that stop spend) and frontend (plan cards, plan picker) both read this
 * file, so a price or an included amount can only change in one place.
 * `scripts/verify-billing-cap-literals.mjs` reads it too and fails CI when any
 * pinned copy of a derived number drifts.
 */

/**
 * The one fixed exchange rate, kroner per dollar (CCO, 9 Nov 2026). Margin of
 * about 77% at full use holds between 6 and 8 kroner per dollar.
 */
export const DKK_PER_USD = 7.0

/**
 * Monthly price in whole kroner, excluding VAT. Starter, Standard and Pro are
 * per user; Ultra is a base price for three users (see `ULTRA_INCLUDED_USERS`).
 * Team is legacy: it is no longer sold and the value is kept only so an
 * existing Team workspace still renders its old price. The Free plan (stored as
 * `trial`) and Enterprise have no price.
 */
export const PLAN_PRICE_DKK = {
	starter: 179,
	standard: 349,
	pro: 995,
	team: 549,
	ultra: 4995,
} as const

/** Users included in Ultra's base price. Each user beyond these is `ULTRA_EXTRA_USER_DKK`. */
export const ULTRA_INCLUDED_USERS = 3

/** Ultra's price per user beyond the three included, in whole kroner, excluding VAT. */
export const ULTRA_EXTRA_USER_DKK = 1295

/**
 * Included usage per plan in whole kroner a month: the cost-side budget that
 * becomes the workspace's hard cap. Starter (5.6M tokens) and Standard (11M)
 * are sized from the price list at about 6.6 kroner per million; Team is legacy
 * and Pro and Ultra keep their existing values. The Free plan (stored as
 * `trial`) is different: 50 kroner ONCE, a budget that never refills. Nothing
 * resets it on the 1st; more usage is bought as a top-up.
 */
export const INCLUDED_USAGE_DKK = {
	trial: 50,
	starter: 37,
	standard: 73,
	pro: 50,
	team: 110,
	ultra: 300,
} as const

/** Kroner to dollar cents at the fixed rate, rounded to the nearest cent. */
export function dkkToUsdCents(dkk: number): number {
	return Math.round((dkk / DKK_PER_USD) * 100)
}

/** "249 kr", "1.499 kr": Danish thousands separator, no decimals. */
export function formatKroner(dkk: number): string {
	return `${String(Math.round(dkk)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')} kr`
}

/**
 * How much of the plan is used, as a whole percent. The one division behind the
 * meter, the banner and the 100% stop: `capCents` is the same stored cap that
 * `checkPlanCap` compares against, so the number shown reaches 100 exactly when
 * work stops. It rounds down (99.6% shows 99%) and is never above 100.
 * Null when no cap is known: a figure is not made up.
 */
export function usagePercent(
	usedCents: number | null | undefined,
	capCents: number | null | undefined,
): number | null {
	if (typeof usedCents !== 'number' || typeof capCents !== 'number') return null
	if (!Number.isFinite(usedCents) || !Number.isFinite(capCents) || capCents <= 0) return null
	if (usedCents >= capCents) return 100
	return Math.max(0, Math.floor((usedCents / capCents) * 100))
}
