import type { Hook, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'

/**
 * What Prospekt needs from the host app (apps/dev). The host passes these in once, at start-up
 * (configureProspekt), so this module never imports the open-source app and the app only
 * depends on the module through this one seam.
 */

/** A database transaction, as handed to the callback of db.transaction. */
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0]

export interface WindowLimiterLike {
	hit(key: string, now?: number): { allowed: boolean; retryAfterMs: number }
	reset(): void
}

export interface ProspektHost {
	/** Converts a minor-unit amount in a currency to USD cents, at the fixed reference rate. */
	normalizeToUsdMinor(amountMinor: number, currency: 'dkk'): number
	/** Spendable credit balance of a workspace's billing settings, in USD cents. */
	creditBalanceCents(billing: { credit_balance_cents?: number } | undefined): number
	/** Drops the cached billing usage of a workspace after a debit. */
	evictBillingUsage(workspaceId: string): void
	/** Writes one audit event inside the caller's transaction. */
	recordEvent(
		tx: Tx,
		params: {
			workspaceId: string
			actorId: string
			action: string
			entityType: string
			entityId: string
			data?: Record<string, unknown>
		},
	): Promise<void>
	/** Sends one analytics event. Never throws. */
	captureEvent(
		event: string,
		distinctId: string,
		properties: Record<string, string | number | boolean | null>,
	): Promise<unknown>
	/** Route plumbing the host already has, passed in so the module does not copy it. */
	// biome-ignore lint/suspicious/noExplicitAny: mirrors the host's own validation hook, generic over every route Env
	validationFailureHook: Hook<any, any, any, Response | undefined>
	errorSchema: z.ZodTypeAny
	workspaceIdHeader: z.ZodObject<{ 'x-workspace-id': z.ZodString }>
	createWindowLimiter(options: { limit: number; windowMs: number }): WindowLimiterLike
	assertWorkspaceWriterRole(role: string | undefined): void
}

let host: ProspektHost | null = null

/** Called once by the host app. Calling it again replaces the host (tests do). */
export function configureProspekt(next: ProspektHost): void {
	host = next
}

export function getProspektHost(): ProspektHost {
	if (!host) throw new Error('Prospekt is not configured: call configureProspekt() first')
	return host
}
