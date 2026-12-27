import type { Database } from '@maskin/db'
import { logger } from '../lib/logger'
import { dispatchWaitingWorkFollowUps } from './session-lifecycle'
import {
	SELF_HEAL_DEFAULT_LIMIT,
	SELF_HEAL_GRACE_MS,
	SELF_HEAL_LOOKBACK_MS,
	SELF_HEAL_RECENT_LOOKBACK_MS,
	SessionReconciler,
} from './session-reconciler'
import { reconcileWorkItems } from './work-service'

const TICK_MS = 60 * 1000 // 1m, matches SELF_HEAL_GRACE_MS
/** How often the wide sweep over the full lookback window repeats. */
const FULL_SWEEP_INTERVAL_MS = 60 * 60 * 1000

/**
 * Periodic caller for the §9.4 self-heal check. Every tick back-fills the
 * `session_*` events row for terminal-status sessions that never got one
 * (see SessionReconciler.selfHealTerminalWithoutEvents). Ticks never overlap:
 * a slow pass makes the next tick a no-op instead of stacking queries.
 *
 * Most ticks only look at the last few minutes. The wide sweep over the full
 * lookback window (which re-probes `events` for every terminal session in it)
 * runs on the first tick after boot, then once an hour — enough to repair
 * whatever a long outage left behind without paying for it every minute.
 */
export class SessionSelfHealJob {
	private timer: NodeJS.Timeout | null = null
	private running = false
	private lastFullSweepAt = 0
	private reconciler: SessionReconciler

	constructor(
		private db: Database,
		private tickMs: number = TICK_MS,
		recoverStalledPause?: (sessionId: string) => Promise<boolean>,
	) {
		this.reconciler = new SessionReconciler(db, undefined, recoverStalledPause)
	}

	start(): void {
		if (this.timer) return
		this.timer = setInterval(() => this.tick(), this.tickMs)
		setTimeout(() => this.tick(), 60_000).unref()
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer)
			this.timer = null
		}
	}

	async tick(): Promise<void> {
		if (this.running) return
		this.running = true
		try {
			const now = Date.now()
			const fullSweep = now - this.lastFullSweepAt >= FULL_SWEEP_INTERVAL_MS
			const result = await this.reconciler.selfHealTerminalWithoutEvents(
				now,
				SELF_HEAL_GRACE_MS,
				SELF_HEAL_DEFAULT_LIMIT,
				fullSweep ? SELF_HEAL_LOOKBACK_MS : SELF_HEAL_RECENT_LOOKBACK_MS,
			)
			// Only a pass that finished counts: a failed sweep is retried next tick. A full
			// batch means more rows are waiting beyond the limit, so keep sweeping the wide
			// window every tick until it comes back short (drains a post-outage backlog at
			// the old 500-per-minute pace instead of 500 per hour).
			if (fullSweep && result.staleConsidered < SELF_HEAL_DEFAULT_LIMIT) this.lastFullSweepAt = now
		} catch (err) {
			logger.error('Session self-heal tick failed', {
				error: err instanceof Error ? err.message : String(err),
			})
		}
		try {
			await this.reconciler.recoverStalledPauses()
		} catch (err) {
			logger.error('Stalled remote pause sweep failed', {
				error: err instanceof Error ? err.message : String(err),
			})
		}
		// The backstop for work items whose close was missed (a hard-deleted session row skips
		// settleSession). A no-op while work_items_mode is off everywhere: no live items exist.
		try {
			await reconcileWorkItems(this.db)
			// Follow-ups for starts kept while a run went on (enforce): start any that is still
			// waiting, because its settle could not start it or its start was refused.
			await dispatchWaitingWorkFollowUps(this.db)
		} catch (err) {
			logger.error('Work item reconcile failed', {
				error: err instanceof Error ? err.message : String(err),
			})
		} finally {
			this.running = false
		}
	}
}
