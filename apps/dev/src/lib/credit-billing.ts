import type { Database, Transaction } from '@maskin/db'
import { sessions, workspaceCreditLedger, workspaces } from '@maskin/db/schema'
import { isPaidPlan, workspaceSettingsSchema } from '@maskin/shared'
import { and, eq, gte, sql } from 'drizzle-orm'
import { maybeAutoTopUp } from './auto-top-up'
import { evictBillingUsage } from './billing-usage-cache'
import { isEnterpriseWorkspace } from './enterprise'
import { recordEvent } from './events/record-event'
import {
	canUseCreditBalance,
	getWorkspacePlanCap,
	getWorkspacePlanUsdCentsUsage,
	sessionUsageCents as rowUsageCents,
	usageWindowStartMs,
} from './llm-routing'
import { logger } from './logger'
import type { MaskinCreditsCurrency } from './stripe'
import type { WorkspaceSettings } from './types'

/**
 * USD-equivalent normalisation reference for turning a top-up into credits
 * (bet spec Delta 1b, Item 9): $50 = 349 DKK = 45 EUR. This is a credit
 * conversion, NOT a payment or Stripe amount — we deliberately do NOT
 * do live FX here. Live FX for the money side of the transaction happens
 * inside Stripe / Adaptive Pricing.
 */
const USD_EQUIV_50_USD_MINOR = 5000
const USD_EQUIV_349_DKK_MINOR = 34900
const USD_EQUIV_45_EUR_MINOR = 4500

/**
 * Convert a minor-unit amount in `currency` into USD minor units using the
 * fixed reference above. Used ONLY to work out how many credits a custom-amount
 * top-up buys; do not call this from any code that touches the money charged.
 */
export function normalizeToUsdMinor(amountMinor: number, currency: MaskinCreditsCurrency): number {
	if (!Number.isFinite(amountMinor) || amountMinor <= 0) return 0
	switch (currency) {
		case 'usd':
			return Math.round(amountMinor)
		case 'dkk':
			// $50 = 349 DKK  →  ratio = 5000 / 34900
			return Math.round((amountMinor * USD_EQUIV_50_USD_MINOR) / USD_EQUIV_349_DKK_MINOR)
		case 'eur':
			// $50 = 45 EUR  →  ratio = 5000 / 4500
			return Math.round((amountMinor * USD_EQUIV_50_USD_MINOR) / USD_EQUIV_45_EUR_MINOR)
	}
}

/**
 * The single source of truth for how a paid custom-amount top-up becomes
 * credits (CTO pre-merge fix #4, 10 Sep 2026): normalize the payment-currency
 * minor units to USD minor and return the amount to credit to
 * `credit_balance_cents`. Both fulfilment paths — the direct branch on
 * `checkout.session.completed` and the awaiting-vies release — write the
 * returned value straight into the ledger row's `amountCents` and bump the
 * workspace balance by the same number. There is no bonus: pay X, get X of
 * credit (the volume bonus was dropped on 4 Dec 2026).
 */
export function creditedAmountUsdMinor(
	amountMinor: number,
	currency: MaskinCreditsCurrency,
): number {
	return normalizeToUsdMinor(amountMinor, currency)
}

type Queryable = Pick<Database, 'select'>

/**
 * Overage cents the credit ledger has already dealt with in this period: what
 * earlier debits took plus what they wrote off (`accounted_overage_cents`, not
 * the clamped `amount_cents`). Scoped to the same period boundary as the usage
 * read it is subtracted from, so both sides describe one window.
 */
export async function getAccountedOverageCents(
	db: Queryable,
	workspaceId: string,
	periodStartMs: number | undefined,
): Promise<number> {
	const conds = [
		eq(workspaceCreditLedger.workspaceId, workspaceId),
		eq(workspaceCreditLedger.type, 'debit'),
	]
	if (periodStartMs !== undefined) {
		conds.push(gte(workspaceCreditLedger.createdAt, new Date(periodStartMs)))
	}
	const [row] = await db
		.select({
			total: sql<string>`COALESCE(SUM(${workspaceCreditLedger.accountedOverageCents}), 0)`,
		})
		.from(workspaceCreditLedger)
		.where(and(...conds))
	// SUM() comes back as a string from postgres.js (bigint-safe); guard so a
	// NULL/garbage read can never turn into a NaN debit.
	return Math.max(0, Number(row?.total ?? 0) || 0)
}

/** The highest cumulative cost of this session that an earlier debit already billed (0 if none). */
export async function getSessionBilledCents(db: Queryable, sessionId: string): Promise<number> {
	const [row] = await db
		.select({
			maxCents: sql<string>`COALESCE(MAX(${workspaceCreditLedger.sessionUsageCents}), 0)`,
		})
		.from(workspaceCreditLedger)
		.where(
			and(eq(workspaceCreditLedger.sessionId, sessionId), eq(workspaceCreditLedger.type, 'debit')),
		)
	return Math.max(0, Number(row?.maxCents ?? 0) || 0)
}

/**
 * What a piece of usage will be charged to the credit balance: its own spend
 * since it was last billed, and never more than the period's overage that is
 * still unbilled (overage minus what the ledger already took or wrote off).
 * The debit and the mid-run stop check both use this, so they cannot disagree
 * about what a session costs. Overage nobody billed earlier is not part of it:
 * there is no catch-up charge for past usage.
 */
export function chargeableOverageCents(params: {
	usedCents: number
	capCents: number
	accountedCents: number
	ownSpendCents: number
}): number {
	const unbilled = Math.max(0, params.usedCents - params.capCents - params.accountedCents)
	return Math.min(unbilled, Math.max(0, params.ownSpendCents))
}

/**
 * Debits the workspace's prepaid credit balance for the dollar cost this
 * session incurred beyond the plan's included cap. Both `used` and `cap` are
 * already USD cents (see `getWorkspacePlanUsdCentsUsage`), so — unlike the
 * flat per-token rate this replaced — no token→dollar conversion happens
 * here: the overage is real cost, reflecting whichever model tier actually
 * ran.
 *
 * TWO distinct things have to be idempotent here, and they need different
 * mechanisms:
 *
 *  1. The SAME segment of a session being billed twice (crash/retry).
 *     Handled by the partial unique index on
 *     (`session_id`, `session_usage_cents`) — the retry carries the same
 *     cumulative session cost, so the second insert conflicts, returns no
 *     row, and this is a no-op. The key is segmented rather than keyed on
 *     `session_id` alone because this runs on PAUSE as well as completion:
 *     one row per session meant a paused-then-resumed session never got
 *     billed for anything it spent after the resume (migration 0064).
 *
 *  2. DIFFERENT sessions in the same period each seeing an overlapping
 *     overage. `getWorkspacePlanUsdCentsUsage` returns usage for the WHOLE
 *     period, so `used - cap` is the period's total overage, not this
 *     session's slice. Billing that directly re-charged the running total on
 *     every session past the cap: two $20 sessions against a $10 cap took $10
 *     then $30 = $40, for $30 of real overage. Fixed by subtracting what
 *     prior debits already accounted for (`accounted_overage_cents` summed
 *     over the period) so each session pays only its increment.
 *
 *  3. A session paying for usage that earlier sessions never paid for. The
 *     slice is also capped at what THIS session spent since it was last billed
 *     (its cumulative cost minus the highest `session_usage_cents` already on
 *     its debit rows). Without that cap, the first session debited after a
 *     stretch of missed debits would be charged for all of them. There is no
 *     catch-up: overage that was never billed stays unbilled (decision from
 *     Sebastian, 28 Dec 2026, after sessions closed by the idle chat close and
 *     the helper finish were found to skip the debit).
 *
 * `accounted_overage_cents` is tracked separately from `amountCents` because
 * a session that outspends the balance has the excess written off (see the
 * clamp below); summing the clamped `amountCents` instead would re-bill those
 * written-off cents the next time the workspace tops up.
 *
 * Everything that feeds the arithmetic — the usage read, the prior-debit sum,
 * and the balance — is read inside the `FOR UPDATE` transaction, so two
 * sessions completing concurrently serialize instead of both billing off the
 * same pre-state.
 *
 * Unlike the old block-based overage reporter this replaces, this never
 * calls Stripe: the balance was already paid for at top-up time
 * (`routes/stripe-webhook.ts`'s credit-topup branch), so the only failure
 * mode here is a local DB write — logged by the caller (session-manager.ts
 * fires this fire-and-forget), not retried by a background reconciler, since
 * there's nothing external left to reconcile.
 */
export async function debitCreditForSession(params: {
	db: Database
	workspaceId: string
	sessionId: string
	actorId: string
	wsSettings: WorkspaceSettings
}): Promise<void> {
	const { db, workspaceId, sessionId, actorId, wsSettings } = params
	await debitFromBalance({
		db,
		workspaceId,
		actorId,
		wsSettings,
		ownSpend: async (tx) => {
			// This session's own cumulative cost, and what earlier segments of it were
			// already billed for (a session is billed on pause and again on completion).
			const [sessionRow] = await tx
				.select({
					totalCostUsd: sessions.totalCostUsd,
					inputTokens: sessions.inputTokens,
					outputTokens: sessions.outputTokens,
				})
				.from(sessions)
				.where(eq(sessions.id, sessionId))
				.limit(1)
			const sessionOwnCents = Math.max(0, Math.round(sessionRow ? rowUsageCents(sessionRow) : 0))
			const priorSegmentCents = await getSessionBilledCents(tx, sessionId)
			return {
				ownSpendCents: sessionOwnCents - priorSegmentCents,
				// This session's OWN cumulative cost segments the idempotency key of the
				// ledger row. `sessionId` alone can't be the key: this runs on pause as
				// well as on completion, so a session that paused at $30 of overage,
				// resumed, and burned another $200 saw its completion insert conflict and
				// return before debiting. Pausing between turns is the norm for
				// interactive sessions.
				ledgerKey: {
					sessionId,
					sessionUsageCents: Math.max(0, Math.round(Number(sessionRow?.totalCostUsd ?? 0) * 100)),
				},
				eventEntity: {
					entityType: 'session',
					entityId: sessionId,
					action: 'session_credit_debited',
				},
			}
		},
	})
}

/**
 * Takes the overage that one file transcription caused out of the credit
 * balance. Transcription spend belongs to no session, so it is recorded in
 * `workspace_ai_usage` and billed here, from now on only: the slice is that
 * call's own cost, capped at the overage still unbilled, like a session's.
 *
 * `recordUsage` inserts the usage row. It runs inside the same row-locked
 * transaction, ahead of the usage read, so the row and its charge commit
 * together and a call is billed exactly once. The ledger row has no session,
 * which the session idempotency index does not cover and does not need.
 */
export async function debitCreditForAiUsage(params: {
	db: Database
	workspaceId: string
	actorId: string
	costCents: number
	recordUsage: (tx: Transaction) => Promise<void>
}): Promise<void> {
	const { db, workspaceId, actorId, costCents, recordUsage } = params
	// Current billing settings (they may have changed since the call started).
	const [ws] = await db
		.select({ settings: workspaces.settings })
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.limit(1)
	const wsSettings = (ws?.settings as WorkspaceSettings) ?? {}
	await debitFromBalance({
		db,
		workspaceId,
		actorId,
		wsSettings,
		recordUsage,
		ownSpend: async () => ({
			ownSpendCents: Math.ceil(costCents),
			ledgerKey: null,
			eventEntity: {
				entityType: 'workspace',
				entityId: workspaceId,
				action: 'credit_debited_for_usage',
			},
		}),
	})
}

/**
 * The shared debit: gates, row lock, period overage, slice, ledger row,
 * balance, event, auto top-up. What differs between a session and other usage
 * is only where the "own spend" comes from, so the caller supplies that.
 */
async function debitFromBalance(params: {
	db: Database
	workspaceId: string
	actorId: string
	wsSettings: WorkspaceSettings
	/** Runs under the lock before anything is read: records the usage this debit is for. */
	recordUsage?: (tx: Transaction) => Promise<void>
	ownSpend: (tx: Transaction) => Promise<{
		ownSpendCents: number
		ledgerKey: { sessionId: string; sessionUsageCents: number } | null
		eventEntity: { entityType: string; entityId: string; action: string }
	}>
}): Promise<void> {
	const { db, workspaceId, actorId, wsSettings } = params
	const billing = wsSettings.billing
	// Free (stored as trial) spends a top-up too; without this a Free workspace that
	// bought credits would run past its budget and never have the balance drawn down.
	const capCents = billing ? getWorkspacePlanCap(wsSettings) : null
	const skipCharge =
		!billing ||
		!(billing.plan === 'trial' || isPaidPlan(billing.plan)) ||
		!canUseCreditBalance(billing.plan, billing) ||
		(await isEnterpriseWorkspace(db, workspaceId)) ||
		capCents === null
	if (skipCharge || !billing || capCents === null) {
		// Nothing to charge, but the usage row the caller asked for is still written.
		const { recordUsage } = params
		if (recordUsage) await db.transaction((tx) => recordUsage(tx))
		return
	}

	const periodStartMs = usageWindowStartMs(
		billing.plan,
		typeof billing.period_start === 'number' ? billing.period_start * 1000 : undefined,
	)

	await db.transaction(async (tx) => {
		// Row-locked read (mirrors routes/stripe-webhook.ts's applyEvent) so a
		// concurrent top-up or another session's debit on the same workspace
		// can't race this read-modify-write. Taken FIRST so every read below —
		// cumulative usage, prior accounted overage, balance — sees one
		// consistent, serialized view of the workspace.
		const [workspace] = await tx
			.select({ id: workspaces.id, settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.for('update')
			.limit(1)
		if (!workspace) return

		await params.recordUsage?.(tx)

		const usedCents = await getWorkspacePlanUsdCentsUsage(tx, workspaceId, periodStartMs)
		if (usedCents <= capCents) return

		// What earlier debits in this period already billed or wrote off. Scoped by
		// the same period boundary as the usage read above so the two sides of the
		// subtraction always describe the same window — an unscoped sum would
		// carry last period's debits into this period and under-bill.
		const accountedCents = await getAccountedOverageCents(tx, workspaceId, periodStartMs)

		const own = await params.ownSpend(tx)
		// This usage's own slice of the period's overage: what it spent since it was
		// last billed, and never more than what is still unbilled. Taking the whole
		// unbilled amount here would bill every earlier session that was never
		// debited (a fault, or a path that skipped the debit) to whichever session
		// completes next. Overage that nobody billed stays unbilled.
		const costCents = chargeableOverageCents({
			usedCents,
			capCents,
			accountedCents,
			ownSpendCents: own.ownSpendCents,
		})
		if (costCents <= 0) return

		// The parse is a READ of `billing` only — never the write base. Zod
		// strips unknown keys and `workspaceSettingsSchema` is not a
		// passthrough, so carrying the parsed object into the UPDATE below
		// silently dropped every settings key the schema doesn't model, and a
		// parse failure (`?? {}`) replaced the whole object — wiping
		// claude_oauth, custom_extensions, statuses, pinned_files. The raw row
		// is the carrier; this matches routes/stripe-webhook.ts and
		// routes/test-grants.ts.
		const rawSettings = (workspace.settings ?? {}) as Record<string, unknown>
		const parsed = workspaceSettingsSchema.partial().safeParse(rawSettings)
		if (!parsed.success) {
			logger.warn('debitFromBalance: settings failed schema parse — reading billing raw', {
				workspaceId,
				entityId: own.eventEntity.entityId,
			})
		}
		const currentBilling = parsed.data?.billing ?? { plan: billing.plan }
		const currentBalance =
			typeof currentBilling.credit_balance_cents === 'number' &&
			currentBilling.credit_balance_cents > 0
				? Math.floor(currentBilling.credit_balance_cents)
				: 0

		// A session that outspends the remaining balance writes off the excess
		// rather than going negative — the *next* session is what gets
		// hard-blocked by checkPlanCap. The write-off is why the ledger records
		// `accountedOverageCents` (the full slice, below) separately from
		// `amountCents` (the clamped money): the excess is forgiven, so it must
		// not come back as a charge after the next top-up.
		const actualDebitCents = Math.min(costCents, currentBalance)
		const balanceAfter = currentBalance - actualDebitCents

		const values = {
			workspaceId,
			sessionId: own.ledgerKey?.sessionId ?? null,
			sessionUsageCents: own.ledgerKey?.sessionUsageCents ?? null,
			type: 'debit',
			amountCents: -actualDebitCents,
			balanceAfterCents: balanceAfter,
			accountedOverageCents: costCents,
		}
		let claimedId: string | undefined
		if (own.ledgerKey) {
			const claimed = await tx
				.insert(workspaceCreditLedger)
				.values(values)
				.onConflictDoNothing({
					target: [workspaceCreditLedger.sessionId, workspaceCreditLedger.sessionUsageCents],
					where: sql`${workspaceCreditLedger.type} = 'debit' AND ${workspaceCreditLedger.sessionId} IS NOT NULL`,
				})
				.returning({ id: workspaceCreditLedger.id })
			claimedId = claimed[0]?.id
		} else {
			const [inserted] = await tx
				.insert(workspaceCreditLedger)
				.values(values)
				.returning({ id: workspaceCreditLedger.id })
			claimedId = inserted?.id
		}

		// 0 rows back means this exact segment was already claimed (and
		// debited) — a retry at the same cumulative cost. Leave the balance
		// untouched. A later segment that actually spent more carries a higher
		// `sessionUsageCents`, so it does not conflict and bills its increment.
		if (!claimedId) return

		await tx
			.update(workspaces)
			.set({
				settings: {
					...rawSettings,
					billing: { ...currentBilling, credit_balance_cents: balanceAfter },
				},
				updatedAt: new Date(),
			})
			.where(eq(workspaces.id, workspaceId))

		await recordEvent(tx, {
			workspaceId,
			actorId,
			action: own.eventEntity.action,
			entityType: own.eventEntity.entityType,
			entityId: own.eventEntity.entityId,
			data: {
				usd_cents_over_cap: costCents,
				debited_cents: actualDebitCents,
				balance_after_cents: balanceAfter,
			},
		})
	})

	// The eviction inside `recordEvent` runs before this transaction commits, so a
	// usage read landing in between could re-cache the pre-debit balance. Evict
	// again now that the debit is visible to every connection.
	evictBillingUsage(workspaceId)

	// Auto top-up runs only now, after the debit has committed and its row lock
	// is gone: the card call must never sit inside that lock. It claims,
	// charges and credits on its own and never throws.
	await maybeAutoTopUp({ db, workspaceId, actorId })
}
