import type { Database } from '@maskin/db'
import { checkEvalCases } from '@maskin/db/schema'
import { findCheckers } from '../lib/check/checker-role'
import { judgePendingCases } from '../lib/check/judge'
import { unjudgedCase } from '../lib/check/shadow'
import { logger } from '../lib/logger'
import { type OutcomeChecker, callCheckerModel } from '../lib/outcome-checker'

const TICK_MS = 10 * 60 * 1000 // 10 min
/** The whole tick is bounded, so one hung call cannot pin the single-flight flag. */
const TICK_TIMEOUT_MS = 5 * 60 * 1000
/** Cases judged per workspace per tick. The daily cap per kind bounds the day. */
const BATCH_PER_WORKSPACE = 20

/**
 * Background loop that fills the shadow verdict on answered Asks (lib/check/shadow.ts).
 *
 * The answer path only stores the case, so a person's tap never waits on a model. This loop
 * judges them afterwards, for workspaces that have an agent with the checker role. It reads the
 * proposed text only and writes only to check_eval_cases, which the send gate never reads, so
 * nothing here can release or hold a send. Cases over the daily cap end as unknown with reason
 * daily_cap; cases stored as no_checker are judged once a checker exists.
 */
export class ShadowJudgeScheduler {
	private timer: NodeJS.Timeout | null = null
	private running = false

	constructor(
		private db: Database,
		private checkerFor: (db: Database) => OutcomeChecker = callCheckerModel,
		private tickTimeoutMs: number = TICK_TIMEOUT_MS,
	) {}

	start(): void {
		if (this.timer) return
		this.timer = setInterval(() => this.tick(), TICK_MS)
		setTimeout(() => this.tick(), 90_000).unref()
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer)
			this.timer = null
		}
	}

	async tick(): Promise<{ judged: number; capped: number }> {
		const totals = { judged: 0, capped: 0 }
		if (this.running) return totals
		this.running = true
		let timer: NodeJS.Timeout | undefined
		const timedOut = new Promise<'timeout'>((resolve) => {
			timer = setTimeout(() => resolve('timeout'), this.tickTimeoutMs)
		})
		try {
			const outcome = await Promise.race([this.judgeAll(totals), timedOut])
			if (outcome === 'timeout') {
				logger.warn('Shadow judge tick timed out; the next tick carries on', {
					timeoutMs: this.tickTimeoutMs,
				})
			}
		} catch (err) {
			logger.error('Shadow judge tick failed', {
				error: err instanceof Error ? err.message : String(err),
			})
		} finally {
			clearTimeout(timer)
			this.running = false
		}
		return totals
	}

	private async judgeAll(totals: { judged: number; capped: number }): Promise<'done'> {
		const rows = await this.db
			.selectDistinct({ workspaceId: checkEvalCases.workspaceId })
			.from(checkEvalCases)
			.where(unjudgedCase)
		const checker = this.checkerFor(this.db)
		for (const { workspaceId } of rows) {
			try {
				// No checker in the workspace: leave the cases as they are until an admin appoints one.
				if ((await findCheckers(this.db, workspaceId)).length === 0) continue
				const { judged, skippedForCap } = await judgePendingCases(this.db, {
					workspaceId,
					checker,
					limit: BATCH_PER_WORKSPACE,
				})
				totals.judged += judged
				totals.capped += skippedForCap
			} catch (err) {
				logger.error('Shadow judge failed for a workspace', {
					workspaceId,
					error: err instanceof Error ? err.message : String(err),
				})
			}
		}
		if (totals.judged > 0 || totals.capped > 0) {
			logger.info('Shadow judge tick', totals)
		}
		return 'done'
	}
}
