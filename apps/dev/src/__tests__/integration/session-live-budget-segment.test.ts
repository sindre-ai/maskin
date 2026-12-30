import { sessions, workspaceCreditLedger } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { eq } from 'drizzle-orm'
import type { MockInstance } from 'vitest'
import { resetPlanLimitEventsForTest } from '../../lib/analytics/plan-limit-events'
import * as posthog from '../../lib/analytics/posthog'
import { PlanCapExceededError, checkPlanCap } from '../../lib/llm-routing'
import type { WorkspaceSettings } from '../../lib/types'
import { SessionManager } from '../../services/session-manager'
import { SESSION_RESUMED_LOG } from '../../services/usage-parser'
import { insertSession, insertSessionLog, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

// global-setup already imports llm-routing, so the real PostHog module is cached before a
// vi.mock in this file registers. A spy on the export is seen by every caller regardless.
let capturePosthogEventMock: MockInstance<typeof posthog.capturePosthogEvent>

function stubStorage(): StorageProvider {
	return {
		put: async () => {},
		get: async () => Buffer.from(''),
		list: async () => [],
		delete: async () => {},
		exists: async () => false,
		ensureBucket: async () => {},
	}
}

// 200,000 tokens bill as one cent on the legacy rate, so 40M tokens are 200 cents.
const TURN_TOKENS = 40_000_000

// One turn's result line. The CLI reports tokens for the turn alone and
// total_cost_usd as the running total of the process.
function turn(costSoFar: number) {
	return `${JSON.stringify({
		type: 'result',
		subtype: 'success',
		is_error: false,
		result: 'ok',
		duration_ms: 1000,
		total_cost_usd: costSoFar,
		usage: { input_tokens: TURN_TOKENS, output_tokens: 0 },
	})}\n`
}

// The live budget check runs every minute on a running plan session. It must
// count the tokens of the current CLI process once: the segment before a pause
// is already saved on the row, and the check adds the row's saved usage itself.
describe('SessionManager.enforceRunningSessionBudget — live usage (Integration)', () => {
	let workspaceId: string
	let actorId: string

	beforeEach(async () => {
		capturePosthogEventMock = vi.spyOn(posthog, 'capturePosthogEvent').mockResolvedValue(undefined)
		resetPlanLimitEventsForTest()
		actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId, {
			settings: { billing: { plan: 'pro', hard_cap_usd_cents: 500 } },
		})
		workspaceId = ws.id
	})

	afterEach(() => {
		capturePosthogEventMock.mockRestore()
	})

	async function runningSession(overrides: Record<string, unknown> = {}) {
		const session = await insertSession(db, workspaceId, actorId, actorId, {
			status: 'running',
			config: { llm_route: 'maskin_plan' },
			containerId: 'sandbox-live-budget',
			...overrides,
		})
		const [row] = await db.select().from(sessions).where(eq(sessions.id, session.id))
		if (!row) throw new Error('no session')
		return row
	}

	async function check(row: typeof sessions.$inferSelect) {
		const manager = new SessionManager(db, stubStorage())
		const stop = vi.spyOn(manager, 'stopSession').mockResolvedValue()
		try {
			await (
				manager as unknown as {
					enforceRunningSessionBudget(s: typeof sessions.$inferSelect): Promise<void>
				}
			).enforceRunningSessionBudget(row)
			return stop
		} finally {
			await manager.stop()
		}
	}

	it('does not count a segment that was saved at pause a second time', async () => {
		// Segment one (200 cents) was saved at pause. Segment two has run 200 cents so far.
		const row = await runningSession({ inputTokens: TURN_TOKENS, totalCostUsd: '2' })
		await insertSessionLog(db, row.id, { content: turn(2) })
		await insertSessionLog(db, row.id, { stream: 'system', content: SESSION_RESUMED_LOG })
		await insertSessionLog(db, row.id, { content: turn(2) })

		// 200 saved + 200 live = 400 cents, under the 500 cent cap.
		expect(await check(row)).not.toHaveBeenCalled()
	})

	it('still stops a session whose current segment goes over the cap', async () => {
		const row = await runningSession({ inputTokens: TURN_TOKENS, totalCostUsd: '2' })
		await insertSessionLog(db, row.id, { stream: 'system', content: SESSION_RESUMED_LOG })
		await insertSessionLog(db, row.id, { content: turn(2) })
		await insertSessionLog(db, row.id, { content: turn(4) })

		// 200 saved + 400 over two turns of the live segment = 600 cents, over the cap.
		expect(await check(row)).toHaveBeenCalledWith(row.id)
	})

	// The mid-run stop used to cover only Pro and Team. Every plan the Maskin-funded route
	// serves has the same 100% rule as the start check.
	it.each(['trial', 'starter', 'ultra'])(
		'stops a %s workspace that goes over its cap',
		async (plan) => {
			const ws = await insertWorkspace(db, actorId, {
				settings: { billing: { plan, hard_cap_usd_cents: 300 } },
			})
			workspaceId = ws.id
			const row = await runningSession()
			// Two turns of 200 cents each: 400, over the 300 cent cap.
			await insertSessionLog(db, row.id, { content: turn(2) })
			await insertSessionLog(db, row.id, { content: turn(4) })

			expect(await check(row)).toHaveBeenCalledWith(row.id)
		},
	)

	it('stops a workspace with no billing block (a trial) at the trial cap', async () => {
		const ws = await insertWorkspace(db, actorId, { settings: {} })
		workspaceId = ws.id
		const row = await runningSession()
		// 40M tokens are 200 cents on the legacy rate, 4 turns are 800: over the 714 cent trial cap (50 kr).
		await insertSessionLog(db, row.id, { content: turn(2) })
		await insertSessionLog(db, row.id, { content: turn(4) })
		await insertSessionLog(db, row.id, { content: turn(6) })
		await insertSessionLog(db, row.id, { content: turn(8) })

		expect(await check(row)).toHaveBeenCalledWith(row.id)
	})

	it('keeps a session running while a credit balance covers the overage', async () => {
		const ws = await insertWorkspace(db, actorId, {
			settings: { billing: { plan: 'trial', hard_cap_usd_cents: 300, credit_balance_cents: 5000 } },
		})
		workspaceId = ws.id
		const row = await runningSession()
		// Two turns of 200 cents each: 400, over the 300 cent cap.
		await insertSessionLog(db, row.id, { content: turn(2) })
		await insertSessionLog(db, row.id, { content: turn(4) })

		expect(await check(row)).not.toHaveBeenCalled()
	})

	// A refused start and a mid-run stop in the same period are one event, also when the
	// workspace has a period start but no period end (both derive the same end).
	it('sends plan_limit_reached once for a refused start and a stop in one period', async () => {
		const settings: WorkspaceSettings = {
			billing: {
				plan: 'starter',
				hard_cap_usd_cents: 300,
				period_start: Math.floor(Date.now() / 1000) - 3600,
			},
		}
		const ws = await insertWorkspace(db, actorId, { settings })
		workspaceId = ws.id
		// The start check reads only what is saved on session rows, so the 400 cents sit on
		// the row (over the 300 cent cap). The mid-run stop counts the same saved usage.
		const row = await runningSession({ inputTokens: TURN_TOKENS * 2, totalCostUsd: '4' })

		expect(await check(row)).toHaveBeenCalledWith(row.id)
		await expect(
			checkPlanCap({ db, workspaceId, wsSettings: settings, enterprise: false }),
		).rejects.toBeInstanceOf(PlanCapExceededError)

		// The event goes out after a token read that neither caller waits for, so wait for it.
		// The second call is dropped by the once-per-period key before any await.
		await vi.waitFor(() => expect(capturePosthogEventMock).toHaveBeenCalled())
		expect(capturePosthogEventMock).toHaveBeenCalledTimes(1)
	})

	// The stop check asks what this session will be charged, not what the whole period owes.
	// Mesh Firm, 28 Dec 2026: standard plan, cap 1043 cents, 2576 cents used this period, no debit
	// ever written, so 1533 cents of overage that nobody will charge (no backfill). Comparing that
	// whole overage with the balance stopped the running sessions after about 5.6 dollars more.
	describe('what a running session is charged, not the period overage', () => {
		const PERIOD_START_SEC = Math.floor(Date.now() / 1000) - 3600

		async function meshFirm(balanceCents: number) {
			const ws = await insertWorkspace(db, actorId, {
				settings: {
					billing: {
						plan: 'standard',
						status: 'active',
						hard_cap_usd_cents: 1043,
						period_start: PERIOD_START_SEC,
						credit_balance_cents: balanceCents,
					},
				},
			})
			workspaceId = ws.id
			// 2576 cents already used by sessions that ended without a debit.
			await insertSession(db, workspaceId, actorId, actorId, {
				status: 'completed',
				config: { llm_route: 'maskin_plan' },
				totalCostUsd: '25.76',
				inputTokens: 0,
				outputTokens: 0,
			})
		}

		it('keeps a session running when its own spend is covered, though the whole overage is not', async () => {
			await meshFirm(2091)
			const row = await runningSession()
			// 600 cents of its own: 3176 used, 2133 over the cap. The whole overage is more than
			// the 2091 balance, but this session will be charged 600.
			await insertSessionLog(db, row.id, { content: turn(2) })
			await insertSessionLog(db, row.id, { content: turn(4) })
			await insertSessionLog(db, row.id, { content: turn(6) })

			expect(await check(row)).not.toHaveBeenCalled()
		})

		it('stops a session whose own spend is more than the balance', async () => {
			await meshFirm(500)
			const row = await runningSession()
			await insertSessionLog(db, row.id, { content: turn(2) })
			await insertSessionLog(db, row.id, { content: turn(4) })
			await insertSessionLog(db, row.id, { content: turn(6) })

			// Charged 600 (its own spend, under the 2133 unbilled), balance 500.
			expect(await check(row)).toHaveBeenCalledWith(row.id)
		})

		it('does not count overage the ledger already debited or wrote off', async () => {
			await meshFirm(600)
			// Earlier debits accounted for 4000 cents of overage, taken or written off.
			await db.insert(workspaceCreditLedger).values({
				workspaceId,
				type: 'debit',
				amountCents: -600,
				balanceAfterCents: 600,
				accountedOverageCents: 4000,
			})
			// This session's own 3000 cents are saved on its row: 5576 used, 4533 over the cap,
			// 533 of it not yet accounted for.
			const row = await runningSession({ inputTokens: 0, totalCostUsd: '30' })

			// Charged 533, balance 600. Without the subtraction it would be charged 3000 and stop.
			expect(await check(row)).not.toHaveBeenCalled()
		})
	})
})
