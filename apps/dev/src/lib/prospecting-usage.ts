import type { Database } from '@maskin/db'
import { lookupCalls } from '@maskin/db/schema'
import { usagePercent } from '@maskin/shared'
import { and, count, eq, gte } from 'drizzle-orm'
import { LOOKUP_PRICE_USD_CENTS } from './lookup-billing'

// How much of a prospecting tier's included lookups a workspace has used, as a percent. The tier
// owns only its included lookups: credits, the workspace percent meter and the Maskin plan stay
// with the plan (see the Part B spec, section 3). Included lookups per tier are internal and are
// never returned, only the percent, so no kroner, no token counts and no counts leave the server.

export type ProspectingUsage = {
	/** Whole percent of the tier's included lookups used this period, 0 to 100. */
	percent_used: number
	/**
	 * True when the tier is used up and nothing else pays for another lookup (the credit balance is
	 * below one lookup, or the account is not in good standing). A lookup then waits for next month,
	 * an upgrade or a top-up.
	 */
	lookups_wait: boolean
}

type TierBilling = {
	status?: string
	credit_balance_cents?: number
	lookup_included?: number
	lookup_period_start?: number
}

/** Same rule the charge uses to decide whether the credit balance can pay for a lookup. */
export function creditsCoverALookup(billing: TierBilling | undefined): boolean {
	const spendable = billing?.status !== 'past_due' && billing?.status !== 'canceled'
	const balance =
		typeof billing?.credit_balance_cents === 'number' ? Math.floor(billing.credit_balance_cents) : 0
	return spendable && balance >= LOOKUP_PRICE_USD_CENTS
}

/** Pure: the percent and the stop flag from a used count. Null without a tier. */
export function prospectingUsageFrom(
	used: number,
	billing: TierBilling | undefined,
): ProspectingUsage | null {
	const included = billing?.lookup_included
	if (typeof included !== 'number' || included <= 0) return null
	const percent = usagePercent(used, included)
	if (percent === null) return null
	return { percent_used: percent, lookups_wait: percent >= 100 && !creditsCoverALookup(billing) }
}

/**
 * Reads the tier's lookups used in its current period. Returns null, with no query, for a workspace
 * that has no prospecting tier. Counts the same rows the charge counts: source 'tier' since the
 * tier's period start.
 */
export async function readProspectingUsage(
	db: Database,
	workspaceId: string,
	billing: TierBilling | undefined,
): Promise<ProspectingUsage | null> {
	const included = billing?.lookup_included
	if (typeof included !== 'number' || included <= 0) return null
	const periodStartMs =
		typeof billing?.lookup_period_start === 'number' ? billing.lookup_period_start * 1000 : 0
	const [row] = await db
		.select({ n: count() })
		.from(lookupCalls)
		.where(
			and(
				eq(lookupCalls.workspaceId, workspaceId),
				eq(lookupCalls.source, 'tier'),
				gte(lookupCalls.createdAt, new Date(periodStartMs)),
			),
		)
	return prospectingUsageFrom(row?.n ?? 0, billing)
}
