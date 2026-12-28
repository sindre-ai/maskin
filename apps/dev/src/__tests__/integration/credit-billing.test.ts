import {
	events,
	sessions,
	workspaceAiUsage,
	workspaceCreditLedger,
	workspaces,
} from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { debitCreditForAiUsage, debitCreditForSession } from '../../lib/credit-billing'
import { isEnterpriseWorkspace } from '../../lib/enterprise'
import { PlanCapExceededError, canUseCreditBalance, checkPlanCap } from '../../lib/llm-routing'
import type { WorkspaceSettings } from '../../lib/types'
import { insertSession, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

const PERIOD_START_SEC = 1_700_000_000
// $10.00 included per period — usage and cap are tracked in USD cents (not
// token counts) since different agents can run different model tiers with
// different $/token ratios; see lib/llm-routing.ts.
const CAP_CENTS = 1_000

function billingSettings(
	overrides: Partial<NonNullable<WorkspaceSettings['billing']>>,
): WorkspaceSettings {
	return {
		billing: {
			plan: 'pro',
			status: 'active',
			hard_cap_usd_cents: CAP_CENTS,
			period_start: PERIOD_START_SEC,
			stripe_customer_id: 'cus_test',
			...overrides,
		},
	} as WorkspaceSettings
}

describe('checkPlanCap / canUseCreditBalance — soft cap matrix (Integration)', () => {
	let workspaceId: string
	let actorId: string

	beforeEach(async () => {
		actorId = getTestActorId()
		// The factory defaults `enterpriseGranted` to true (see factories.ts);
		// enterprise is exempt from the cap entirely, so every case below would
		// pass vacuously. These tests are about the cap matrix for an ordinary
		// metered workspace, so opt out of the grant explicitly.
		const ws = await insertWorkspace(db, actorId, { enterpriseGranted: false })
		workspaceId = ws.id
	})

	async function seedOverCapUsage() {
		// The cap is $10.00 (CAP_CENTS); a session that reported $20.00 of its
		// own cost is already well past cap regardless of plan.
		await insertSession(db, workspaceId, actorId, actorId, {
			status: 'completed',
			config: { llm_route: 'maskin_plan' },
			totalCostUsd: '20.00',
			inputTokens: 0,
			outputTokens: 0,
			createdAt: new Date(PERIOD_START_SEC * 1000 + 1000),
		})
	}

	it('lets trial through when it has a balance — it was allowed to buy one', async () => {
		// Inverted deliberately. Trial used to be hard-blocked from spending,
		// while `routes/stripe-webhook.ts` credits a completed top-up
		// unconditionally — so a trial that paid held a balance it could never
		// draw down. The buy gate in `routes/billing.ts` now lets any
		// maskin-plan tier top up, and this is the matching spend side.
		await seedOverCapUsage()
		const wsSettings = billingSettings({ plan: 'trial', credit_balance_cents: 5_000 })
		expect(canUseCreditBalance('trial', wsSettings.billing)).toBe(true)
		await expect(
			checkPlanCap({ db, workspaceId, wsSettings, enterprise: false }),
		).resolves.toBeUndefined()
	})

	it('hard-blocks trial when it has no balance', async () => {
		await seedOverCapUsage()
		const wsSettings = billingSettings({ plan: 'trial', credit_balance_cents: 0 })
		expect(canUseCreditBalance('trial', wsSettings.billing)).toBe(false)
		await expect(checkPlanCap({ db, workspaceId, wsSettings, enterprise: false })).rejects.toThrow(
			PlanCapExceededError,
		)
	})

	it('blocks agent sessions once the Free budget is used up, with a plain message', async () => {
		await seedOverCapUsage()
		const wsSettings = billingSettings({ plan: 'trial', credit_balance_cents: 0 })
		const err = await checkPlanCap({ db, workspaceId, wsSettings, enterprise: false }).catch(
			(e) => e,
		)
		expect(err).toBeInstanceOf(PlanCapExceededError)
		expect(err.message).toBe(
			'Your free usage is used up. Upgrade your plan or buy a top-up to keep going.',
		)
	})

	it('never resets the Free budget when a new period starts', async () => {
		// The session is older than the stored period start, as it would be after the 1st.
		await seedOverCapUsage()
		const later = PERIOD_START_SEC + 40 * 24 * 3600
		const free = billingSettings({ plan: 'trial', credit_balance_cents: 0, period_start: later })
		await expect(
			checkPlanCap({ db, workspaceId, wsSettings: free, enterprise: false }),
		).rejects.toThrow(PlanCapExceededError)

		// Same history on a paid plan: the new period starts clean.
		const pro = billingSettings({ plan: 'pro', credit_balance_cents: 0, period_start: later })
		await expect(
			checkPlanCap({ db, workspaceId, wsSettings: pro, enterprise: false }),
		).resolves.toBeUndefined()
	})

	it('lets a first-time buyer spend before any stripe_customer_id is on file', async () => {
		// The top-up webhook never wrote `stripe_customer_id`, so requiring it
		// excluded exactly the workspaces that had just paid.
		await seedOverCapUsage()
		const wsSettings = billingSettings({
			plan: 'trial',
			credit_balance_cents: 5_000,
			stripe_customer_id: undefined,
		})
		expect(canUseCreditBalance('trial', wsSettings.billing)).toBe(true)
	})

	it('hard-blocks pro when the balance is zero (unchanged behavior)', async () => {
		await seedOverCapUsage()
		const wsSettings = billingSettings({ plan: 'pro', credit_balance_cents: 0 })
		expect(canUseCreditBalance('pro', wsSettings.billing)).toBe(false)
		await expect(checkPlanCap({ db, workspaceId, wsSettings, enterprise: false })).rejects.toThrow(
			PlanCapExceededError,
		)
	})

	it('lets pro through when a positive balance is present and status is active', async () => {
		await seedOverCapUsage()
		const wsSettings = billingSettings({
			plan: 'pro',
			credit_balance_cents: 5_000,
			status: 'active',
		})
		expect(canUseCreditBalance('pro', wsSettings.billing)).toBe(true)
		await expect(
			checkPlanCap({ db, workspaceId, wsSettings, enterprise: false }),
		).resolves.toBeUndefined()
	})

	it('hard-blocks pro when a positive balance is present but status is past_due', async () => {
		await seedOverCapUsage()
		const wsSettings = billingSettings({
			plan: 'pro',
			credit_balance_cents: 5_000,
			status: 'past_due',
		})
		expect(canUseCreditBalance('pro', wsSettings.billing)).toBe(false)
		await expect(checkPlanCap({ db, workspaceId, wsSettings, enterprise: false })).rejects.toThrow(
			PlanCapExceededError,
		)
	})

	it('does not block when usage is under cap regardless of balance', async () => {
		// No sessions seeded — usage is $0, well under the $10.00 cap.
		const wsSettings = billingSettings({ plan: 'pro', credit_balance_cents: 0 })
		await expect(
			checkPlanCap({ db, workspaceId, wsSettings, enterprise: false }),
		).resolves.toBeUndefined()
	})

	// The six plans in kroner: no stored hard_cap_usd_cents, so the cap is the
	// plan's own included amount (Starter 37 kr = 529 cents, Standard 73 kr =
	// 1,043 cents, Ultra 1,036 kr = 14,800 cents at 7 kr per dollar). Over that
	// limit a workspace keeps starting sessions only while it holds credit;
	// nothing new can be bought, but a balance that exists is still spent.
	describe.each([
		{ plan: 'starter', capCents: 529, overCost: '6.00', underCost: '4.00' },
		{ plan: 'standard', capCents: 1_043, overCost: '12.00', underCost: '10.00' },
		{ plan: 'ultra', capCents: 14_800, overCost: '150.00', underCost: '140.00' },
	] as const)('$plan plan over its kroner limit', ({ plan, capCents, overCost, underCost }) => {
		async function seedUsage(totalCostUsd: string) {
			await insertSession(db, workspaceId, actorId, actorId, {
				status: 'completed',
				config: { llm_route: 'maskin_plan' },
				totalCostUsd,
				inputTokens: 0,
				outputTokens: 0,
				createdAt: new Date(PERIOD_START_SEC * 1000 + 1000),
			})
		}

		function planSettings(overrides: Partial<NonNullable<WorkspaceSettings['billing']>>) {
			// No stored cap: checkPlanCap must fall back to the plan's kroner cap.
			return billingSettings({ plan, hard_cap_usd_cents: undefined, ...overrides })
		}

		it('hard-blocks once usage reaches the plan cap and there is no credit', async () => {
			await seedUsage(overCost)
			const wsSettings = planSettings({ credit_balance_cents: 0 })
			expect(canUseCreditBalance(plan, wsSettings.billing)).toBe(false)
			await expect(
				checkPlanCap({ db, workspaceId, wsSettings, enterprise: false }),
			).rejects.toMatchObject({ name: 'PlanCapExceededError', plan, cap: capCents })
		})

		it('keeps letting sessions start while it holds credit, then blocks when the credit is gone', async () => {
			await seedUsage(overCost)
			const withCredit = planSettings({ credit_balance_cents: 500 })
			expect(canUseCreditBalance(plan, withCredit.billing)).toBe(true)
			await expect(
				checkPlanCap({ db, workspaceId, wsSettings: withCredit, enterprise: false }),
			).resolves.toBeUndefined()

			const spent = planSettings({ credit_balance_cents: 0 })
			await expect(
				checkPlanCap({ db, workspaceId, wsSettings: spent, enterprise: false }),
			).rejects.toThrow(PlanCapExceededError)
		})

		it('hard-blocks past_due even with credit on file', async () => {
			await seedUsage(overCost)
			const wsSettings = planSettings({ credit_balance_cents: 500, status: 'past_due' })
			expect(canUseCreditBalance(plan, wsSettings.billing)).toBe(false)
			await expect(
				checkPlanCap({ db, workspaceId, wsSettings, enterprise: false }),
			).rejects.toThrow(PlanCapExceededError)
		})

		it('does not block under the plan cap, with or without credit', async () => {
			await seedUsage(underCost)
			const wsSettings = planSettings({ credit_balance_cents: 0 })
			await expect(
				checkPlanCap({ db, workspaceId, wsSettings, enterprise: false }),
			).resolves.toBeUndefined()
		})
	})

	describe('ops allowlist is not an enterprise grant', () => {
		const ORIGINAL_ENV = process.env.MASKIN_ENTERPRISE_ACTOR_IDS

		afterEach(() => {
			if (ORIGINAL_ENV === undefined) {
				// biome-ignore lint/performance/noDelete: assigning undefined coerces to the string "undefined" in Node.js
				delete process.env.MASKIN_ENTERPRISE_ACTOR_IDS
			} else {
				process.env.MASKIN_ENTERPRISE_ACTOR_IDS = ORIGINAL_ENV
			}
		})

		it('does not exempt a workspace bill-owned by an allowlisted actor when its flag is off', async () => {
			await seedOverCapUsage()
			process.env.MASKIN_ENTERPRISE_ACTOR_IDS = actorId
			const wsSettings = billingSettings({ plan: 'trial', credit_balance_cents: 0 })
			// `checkPlanCap` takes the enterprise answer from the caller (PR #1489).
			// Derive it the way `resolveLlmRoute` and the session pre-flight do.
			const enterprise = await isEnterpriseWorkspace(db, workspaceId)
			expect(enterprise).toBe(false)
			await expect(checkPlanCap({ db, workspaceId, wsSettings, enterprise })).rejects.toThrow(
				PlanCapExceededError,
			)
		})
	})
})

describe('debitCreditForSession (Integration)', () => {
	let workspaceId: string
	let actorId: string

	beforeEach(async () => {
		actorId = getTestActorId()
	})

	async function seedWorkspace(creditBalanceCents: number) {
		const ws = await insertWorkspace(db, actorId, {
			// `debitCreditForSession` exempts enterprise workspaces outright, and
			// the factory grants enterprise by default (see factories.ts) — leave it
			// on and nothing here is ever debited. These tests are about the metered
			// pro path, so the grant is off.
			enterpriseGranted: false,
			settings: {
				billing: {
					plan: 'pro',
					status: 'active',
					hard_cap_usd_cents: CAP_CENTS,
					period_start: PERIOD_START_SEC,
					stripe_customer_id: 'cus_test',
					credit_balance_cents: creditBalanceCents,
				},
			},
		})
		if (!ws) throw new Error('workspace insert failed')
		workspaceId = ws.id
		return ws
	}

	/** `totalCostUsdDollars` is the session's own reported cost, e.g. "10.01" for $10.01. */
	async function seedSessionWithCost(totalCostUsdDollars: string) {
		const session = await insertSession(db, workspaceId, actorId, actorId, {
			status: 'completed',
			config: { llm_route: 'maskin_plan' },
			totalCostUsd: totalCostUsdDollars,
			inputTokens: 0,
			outputTokens: 0,
			createdAt: new Date(PERIOD_START_SEC * 1000 + 1000),
		})
		if (!session) throw new Error('session insert failed')
		return session
	}

	function wsSettingsFor(creditBalanceCents: number): WorkspaceSettings {
		return billingSettings({ plan: 'pro', credit_balance_cents: creditBalanceCents })
	}

	it('debits the balance for cost over cap and writes a ledger row + audit event', async () => {
		await seedWorkspace(10_000)
		// $10.01 reported cost against a $10.00 cap = 1 cent over.
		const session = await seedSessionWithCost('10.01')

		await debitCreditForSession({
			db,
			workspaceId,
			sessionId: session.id,
			actorId,
			wsSettings: wsSettingsFor(10_000),
		})

		const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		if (!ws) throw new Error('workspace not found')
		const settings = ws.settings as WorkspaceSettings
		expect(settings.billing?.credit_balance_cents).toBe(9_999)

		const ledgerRows = await db
			.select()
			.from(workspaceCreditLedger)
			.where(eq(workspaceCreditLedger.sessionId, session.id))
		expect(ledgerRows).toHaveLength(1)
		const [ledgerRow] = ledgerRows
		if (!ledgerRow) throw new Error('ledger row not found')
		expect(ledgerRow.type).toBe('debit')
		expect(ledgerRow.amountCents).toBe(-1)
		expect(ledgerRow.balanceAfterCents).toBe(9_999)

		const eventRows = await db.select().from(events).where(eq(events.entityId, session.id))
		expect(eventRows.some((e) => e.action === 'session_credit_debited')).toBe(true)
	})

	it('draws a Free workspace top-up down once its one-time budget is gone', async () => {
		const ws = await insertWorkspace(db, actorId, {
			enterpriseGranted: false,
			settings: {
				billing: {
					plan: 'trial',
					status: 'active',
					hard_cap_usd_cents: CAP_CENTS,
					credit_balance_cents: 5_000,
				},
			},
		})
		if (!ws) throw new Error('workspace insert failed')
		workspaceId = ws.id
		const session = await seedSessionWithCost('12.00')

		await debitCreditForSession({
			db,
			workspaceId,
			sessionId: session.id,
			actorId,
			wsSettings: billingSettings({ plan: 'trial', credit_balance_cents: 5_000 }),
		})

		const [row] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		// $12.00 against a $10.00 budget: 200 cents over come out of the balance.
		expect((row?.settings as WorkspaceSettings).billing?.credit_balance_cents).toBe(4_800)
	})

	it('preserves settings keys the schema does not model when debiting', async () => {
		// Regression: the debit used the Zod-parsed copy of `settings` as the
		// write base. Zod strips unknown keys and workspaceSettingsSchema is not
		// a passthrough, so every debit silently dropped keys the schema doesn't
		// model — and a parse failure replaced the whole object. Only `billing`
		// may change here; everything else must survive byte-for-byte.
		const ws = await insertWorkspace(db, actorId, {
			enterpriseGranted: false,
			settings: {
				billing: {
					plan: 'pro',
					status: 'active',
					hard_cap_usd_cents: CAP_CENTS,
					period_start: PERIOD_START_SEC,
					stripe_customer_id: 'cus_test',
					credit_balance_cents: 10_000,
				},
				// Modelled by the schema.
				max_concurrent_sessions: 7,
				// NOT modelled by workspaceSettingsSchema — the exact class of key
				// that used to be dropped.
				an_unmodelled_future_key: { nested: ['keep', 'me'] },
			},
		})
		if (!ws) throw new Error('workspace insert failed')
		workspaceId = ws.id

		const session = await seedSessionWithCost('10.01')

		await debitCreditForSession({
			db,
			workspaceId,
			sessionId: session.id,
			actorId,
			wsSettings: wsSettingsFor(10_000),
		})

		const [after] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		if (!after) throw new Error('workspace not found')
		const settings = after.settings as Record<string, unknown>

		// The debit landed...
		expect((settings.billing as { credit_balance_cents: number }).credit_balance_cents).toBe(9_999)
		// ...and nothing else was lost.
		expect(settings.an_unmodelled_future_key).toEqual({ nested: ['keep', 'me'] })
		expect(settings.max_concurrent_sessions).toBe(7)
	})

	it('is idempotent per session — a re-fired completion does not double-debit', async () => {
		await seedWorkspace(10_000)
		const session = await seedSessionWithCost('10.01')

		const debit = () =>
			debitCreditForSession({
				db,
				workspaceId,
				sessionId: session.id,
				actorId,
				wsSettings: wsSettingsFor(10_000),
			})

		await debit()
		await debit()

		const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		if (!ws) throw new Error('workspace not found')
		const settings = ws.settings as WorkspaceSettings
		// Only the first call's debit should have applied.
		expect(settings.billing?.credit_balance_cents).toBe(9_999)

		const ledgerRows = await db
			.select()
			.from(workspaceCreditLedger)
			.where(eq(workspaceCreditLedger.sessionId, session.id))
		expect(ledgerRows).toHaveLength(1)
	})

	it('clamps the debit at the available balance instead of going negative', async () => {
		// A tiny positive balance so canUseCreditBalance's gate still lets the
		// session through (a $0 balance is blocked earlier, by checkPlanCap) —
		// but the balance is smaller than what this session actually owes.
		await seedWorkspace(1)
		// $10.02 reported cost against a $10.00 cap = 2 cents owed, but balance is 1.
		const session = await seedSessionWithCost('10.02')

		await debitCreditForSession({
			db,
			workspaceId,
			sessionId: session.id,
			actorId,
			wsSettings: wsSettingsFor(1),
		})

		const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		if (!ws) throw new Error('workspace not found')
		const settings = ws.settings as WorkspaceSettings
		expect(settings.billing?.credit_balance_cents).toBe(0)

		const ledgerRows = await db
			.select()
			.from(workspaceCreditLedger)
			.where(eq(workspaceCreditLedger.sessionId, session.id))
		const [ledgerRow] = ledgerRows
		if (!ledgerRow) throw new Error('ledger row not found')
		expect(ledgerRow.amountCents).toBe(-1)
		expect(ledgerRow.balanceAfterCents).toBe(0)
	})

	it('bills each of two sequential sessions only its own slice of the overage', async () => {
		// Regression test for the cumulative-overage double-charge.
		// `getWorkspacePlanUsdCentsUsage` returns usage for the whole period, so
		// naively debiting (used - cap) per session re-charges the running total
		// every time: session A took $10, then session B took the full $30
		// instead of its own $20 — $40 billed for $30 of real overage.
		await seedWorkspace(10_000)

		const sessionA = await seedSessionWithCost('20.00')
		await debitCreditForSession({
			db,
			workspaceId,
			sessionId: sessionA.id,
			actorId,
			wsSettings: wsSettingsFor(10_000),
		})

		// $20 used against a $10 cap = $10 over.
		const [afterA] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		if (!afterA) throw new Error('workspace not found')
		expect((afterA.settings as WorkspaceSettings).billing?.credit_balance_cents).toBe(9_000)

		const sessionB = await seedSessionWithCost('20.00')
		await debitCreditForSession({
			db,
			workspaceId,
			sessionId: sessionB.id,
			actorId,
			// Balance as it now stands after A's debit.
			wsSettings: wsSettingsFor(9_000),
		})

		const [afterB] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		if (!afterB) throw new Error('workspace not found')
		// $40 used, $10 cap => $30 total overage. A already accounted for $10,
		// so B owes its own $20 — NOT the full $30. Balance: 10000 - 3000.
		expect((afterB.settings as WorkspaceSettings).billing?.credit_balance_cents).toBe(7_000)

		const ledgerRows = await db
			.select()
			.from(workspaceCreditLedger)
			.where(eq(workspaceCreditLedger.workspaceId, workspaceId))
		expect(ledgerRows).toHaveLength(2)
		const totalDebited = ledgerRows.reduce((sum, row) => sum + -row.amountCents, 0)
		expect(totalDebited).toBe(3_000)
		const bySession = new Map(ledgerRows.map((r) => [r.sessionId, r]))
		expect(bySession.get(sessionA.id)?.amountCents).toBe(-1_000)
		expect(bySession.get(sessionB.id)?.amountCents).toBe(-2_000)
		// Each row records the slice it accounted for, so the sum equals the
		// period's real overage rather than the re-charged running total.
		expect(ledgerRows.reduce((sum, row) => sum + row.accountedOverageCents, 0)).toBe(3_000)
	})

	it('never bills more than the real overage when two sessions complete concurrently', async () => {
		await seedWorkspace(10_000)
		const sessionA = await seedSessionWithCost('20.00')
		const sessionB = await seedSessionWithCost('20.00')

		await Promise.all([
			debitCreditForSession({
				db,
				workspaceId,
				sessionId: sessionA.id,
				actorId,
				wsSettings: wsSettingsFor(10_000),
			}),
			debitCreditForSession({
				db,
				workspaceId,
				sessionId: sessionB.id,
				actorId,
				wsSettings: wsSettingsFor(10_000),
			}),
		])

		const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		if (!ws) throw new Error('workspace not found')
		const settings = ws.settings as WorkspaceSettings

		// Both sessions' costs are already on the sessions table before either
		// debit runs, so cumulative usage is $40 either way — $30 over the $10
		// cap. The row lock serializes the two calls: each takes its own cost,
		// capped at what is still unbilled ($10 for whichever runs first, then the
		// remaining $20). Exactly $30 is taken regardless of interleaving — the
		// old code billed $40 here.
		const ledgerRows = await db
			.select()
			.from(workspaceCreditLedger)
			.where(eq(workspaceCreditLedger.workspaceId, workspaceId))
		const totalDebited = ledgerRows.reduce((sum, row) => sum + -row.amountCents, 0)
		expect(totalDebited).toBe(3_000)
		expect(settings.billing?.credit_balance_cents).toBe(7_000)
	})

	it('does not bill overage from earlier sessions that were never debited', async () => {
		// Sessions that ended without a debit (the idle chat close and the helper
		// finish used to skip it) left the period over cap with nothing billed.
		// The next session to be debited pays for its own cost only: past usage is
		// not charged back to it, and there is no catch-up charge.
		await seedWorkspace(10_000)
		await seedSessionWithCost('20.00')
		const fresh = await seedSessionWithCost('2.00')

		await debitCreditForSession({
			db,
			workspaceId,
			sessionId: fresh.id,
			actorId,
			wsSettings: wsSettingsFor(10_000),
		})

		const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		if (!ws) throw new Error('workspace not found')
		// $22 used, $12 over the cap, none of it billed yet. The fresh session
		// owes its own $2, not the $12.
		expect((ws.settings as WorkspaceSettings).billing?.credit_balance_cents).toBe(9_800)

		const ledgerRows = await db
			.select()
			.from(workspaceCreditLedger)
			.where(eq(workspaceCreditLedger.workspaceId, workspaceId))
		expect(ledgerRows).toHaveLength(1)
		expect(ledgerRows[0]?.amountCents).toBe(-200)
		expect(ledgerRows[0]?.accountedOverageCents).toBe(200)
	})

	it('does not re-bill written-off overage after a later top-up', async () => {
		// A session that outspends the balance has the excess forgiven. Because
		// the ledger records the accounted slice separately from the clamped
		// money taken, topping up must not resurrect those written-off cents.
		await seedWorkspace(500)
		const sessionA = await seedSessionWithCost('20.00')
		await debitCreditForSession({
			db,
			workspaceId,
			sessionId: sessionA.id,
			actorId,
			wsSettings: wsSettingsFor(500),
		})
		// Owed $10, only $5 available — $5 taken, $5 written off.
		const [afterA] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		if (!afterA) throw new Error('workspace not found')
		expect((afterA.settings as WorkspaceSettings).billing?.credit_balance_cents).toBe(0)

		// Simulate a top-up, then run one more session.
		await db
			.update(workspaces)
			.set({
				settings: {
					...(afterA.settings as WorkspaceSettings),
					billing: {
						...(afterA.settings as WorkspaceSettings).billing,
						credit_balance_cents: 10_000,
					},
				},
			})
			.where(eq(workspaces.id, workspaceId))

		const sessionB = await seedSessionWithCost('5.00')
		await debitCreditForSession({
			db,
			workspaceId,
			sessionId: sessionB.id,
			actorId,
			wsSettings: wsSettingsFor(10_000),
		})

		const [afterB] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		if (!afterB) throw new Error('workspace not found')
		// $25 used, $10 cap => $15 total overage; A accounted for $10, so B owes
		// its own $5 only. The $5 written off during A stays forgiven.
		expect((afterB.settings as WorkspaceSettings).billing?.credit_balance_cents).toBe(9_500)
	})
	it.each([
		['starter', 529, '6.00', 71],
		['standard', 1_043, '12.00', 157],
		['ultra', 14_800, '150.00', 200],
	])('debits a %s workspace for cost over its cap', async (plan, capCents, cost, over) => {
		const ws = await insertWorkspace(db, actorId, {
			enterpriseGranted: false,
			settings: {
				billing: {
					plan,
					status: 'active',
					hard_cap_usd_cents: capCents,
					period_start: PERIOD_START_SEC,
					stripe_customer_id: 'cus_test',
					credit_balance_cents: 10_000,
				},
			},
		})
		if (!ws) throw new Error('workspace insert failed')
		workspaceId = ws.id
		const session = await seedSessionWithCost(cost)

		await debitCreditForSession({
			db,
			workspaceId,
			sessionId: session.id,
			actorId,
			wsSettings: billingSettings({
				plan: plan as 'starter' | 'standard' | 'ultra',
				hard_cap_usd_cents: capCents,
				credit_balance_cents: 10_000,
			}),
		})

		const [after] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		if (!after) throw new Error('workspace not found')
		expect((after.settings as WorkspaceSettings).billing?.credit_balance_cents).toBe(10_000 - over)
	})

	it('bills each segment of a paused-then-resumed session, not just the first', async () => {
		// Regression (migration 0064): `debitCreditIfApplicable` runs on PAUSE as
		// well as on completion, but the ledger's idempotency key was
		// `session_id` alone — one row per session, ever. So a session that
		// paused over cap wrote its debit, and the completion after the resume
		// conflicted, returned no row, and exited before touching the balance:
		// everything spent after the resume was silently never charged.
		// Interactive sessions pause between turns, so this was the common path.
		await seedWorkspace(10_000)

		// Segment 1: $10.05 reported against the $10.00 cap = 5 cents over.
		const session = await seedSessionWithCost('10.05')
		await debitCreditForSession({
			db,
			workspaceId,
			sessionId: session.id,
			actorId,
			wsSettings: wsSettingsFor(10_000),
		})

		const [afterPause] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		if (!afterPause) throw new Error('workspace not found')
		expect((afterPause.settings as WorkspaceSettings).billing?.credit_balance_cents).toBe(9_995)

		// The session resumes and spends more; its cumulative cost grows.
		await db.update(sessions).set({ totalCostUsd: '10.30' }).where(eq(sessions.id, session.id))

		await debitCreditForSession({
			db,
			workspaceId,
			sessionId: session.id,
			actorId,
			wsSettings: wsSettingsFor(9_995),
		})

		// 30 cents over cap in total, 5 already billed => 25 more, not 0.
		const [afterResume] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		if (!afterResume) throw new Error('workspace not found')
		expect((afterResume.settings as WorkspaceSettings).billing?.credit_balance_cents).toBe(9_970)

		const ledgerRows = await db
			.select()
			.from(workspaceCreditLedger)
			.where(eq(workspaceCreditLedger.sessionId, session.id))
		expect(ledgerRows).toHaveLength(2)
	})

	it('still collapses a retry of the SAME segment after a resume', async () => {
		// The segmented key must not reopen the double-charge that the
		// per-session index originally closed: a completion re-firing at an
		// unchanged cumulative cost carries the same key and must be a no-op.
		await seedWorkspace(10_000)
		const session = await seedSessionWithCost('10.05')

		const debit = (balance: number) =>
			debitCreditForSession({
				db,
				workspaceId,
				sessionId: session.id,
				actorId,
				wsSettings: wsSettingsFor(balance),
			})

		await debit(10_000)
		await db.update(sessions).set({ totalCostUsd: '10.30' }).where(eq(sessions.id, session.id))
		await debit(9_995)
		// Same cumulative cost as the segment just billed — a pure retry.
		await debit(9_970)

		const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		if (!ws) throw new Error('workspace not found')
		expect((ws.settings as WorkspaceSettings).billing?.credit_balance_cents).toBe(9_970)

		const ledgerRows = await db
			.select()
			.from(workspaceCreditLedger)
			.where(eq(workspaceCreditLedger.sessionId, session.id))
		expect(ledgerRows).toHaveLength(2)
	})

	// Spend that belongs to no session (file transcription) is billed from now on, and only for
	// the call itself, like a session.
	describe('transcription spend', () => {
		async function transcribe(costUsd: string) {
			await debitCreditForAiUsage({
				db,
				workspaceId,
				actorId,
				costCents: Number(costUsd) * 100,
				recordUsage: async (tx) => {
					await tx.insert(workspaceAiUsage).values({
						workspaceId,
						actorId,
						kind: 'transcription',
						model: 'test/model',
						costUsd,
						audioSeconds: '60.00',
					})
				},
			})
		}

		async function balance() {
			const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
			if (!ws) throw new Error('workspace not found')
			return (ws.settings as WorkspaceSettings).billing?.credit_balance_cents
		}

		it('writes the usage row and takes the call from the balance once past the cap', async () => {
			await seedWorkspace(10_000)
			await seedSessionWithCost('10.30') // 30 cents over the cap already, never debited

			await transcribe('0.500000')

			// The call's own 50 cents, not the 30 that were already over before it.
			expect(await balance()).toBe(9_950)
			expect(
				await db
					.select()
					.from(workspaceAiUsage)
					.where(eq(workspaceAiUsage.workspaceId, workspaceId)),
			).toHaveLength(1)
			const ledger = await db
				.select()
				.from(workspaceCreditLedger)
				.where(eq(workspaceCreditLedger.workspaceId, workspaceId))
			expect(ledger).toHaveLength(1)
			expect(ledger[0]).toMatchObject({
				type: 'debit',
				sessionId: null,
				amountCents: -50,
				accountedOverageCents: 50,
			})
		})

		it('takes nothing while the period is under the cap, but still writes the usage row', async () => {
			await seedWorkspace(10_000)

			await transcribe('0.500000')

			expect(await balance()).toBe(10_000)
			expect(
				await db
					.select()
					.from(workspaceAiUsage)
					.where(eq(workspaceAiUsage.workspaceId, workspaceId)),
			).toHaveLength(1)
			expect(
				await db
					.select()
					.from(workspaceCreditLedger)
					.where(eq(workspaceCreditLedger.workspaceId, workspaceId)),
			).toHaveLength(0)
		})

		it('bills each call once and does not catch up on earlier usage', async () => {
			await seedWorkspace(10_000)
			await seedSessionWithCost('20.00') // 1000 cents over the cap, never debited

			await transcribe('0.500000')
			await transcribe('0.250000')

			// 50 + 25. The 1000 cents from before stay unbilled.
			expect(await balance()).toBe(9_925)
		})
	})
})
