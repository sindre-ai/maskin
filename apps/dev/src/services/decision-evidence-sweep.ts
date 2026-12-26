/**
 * decision-evidence-sweep.ts — marks what a person did as evidence on the decision record (bet
 * "Protokol decision record", task "Count edits, ignores and reverts as evidence"). No model call.
 *
 * Every 10 minutes, for each workspace that has the decisions module: looks back over events the
 * server already wrote and adds the marks in lib/decision-evidence.ts. A mark is added once per
 * event, so overlapping look-backs and several server instances change nothing twice. Reading
 * events, not hooking each route, means a slow or failed pass can never hold up a person's click.
 */
import type { Database } from '@maskin/db'
import { workspaces } from '@maskin/db/schema'
import { sql } from 'drizzle-orm'
import {
	DAY_MS,
	markEditedApprovals,
	markIgnoredDrafts,
	markIgnoredProposals,
	markRevertedMoves,
} from '../lib/decision-evidence'
import { logger } from '../lib/logger'

export const EVIDENCE_SCAN_INTERVAL_MS = 10 * 60_000
/** Edits and moves are looked for this far back, so a missed pass is caught by the next one. */
const LOOKBACK_MS = DAY_MS

export interface DecisionEvidenceSweepOptions {
	intervalMs?: number
	now?: () => Date
}

export interface SweepCounts {
	edited: number
	reverted: number
	ignored: number
}

export class DecisionEvidenceSweep {
	private timer: NodeJS.Timeout | null = null
	private running = false
	private now: () => Date
	private intervalMs: number

	constructor(
		private db: Database,
		opts: DecisionEvidenceSweepOptions = {},
	) {
		this.intervalMs = opts.intervalMs ?? EVIDENCE_SCAN_INTERVAL_MS
		this.now = opts.now ?? (() => new Date())
	}

	start(): void {
		if (this.timer) return
		this.timer = setInterval(() => {
			this.tick().catch((err) =>
				logger.error('Decision evidence sweep failed', { error: String(err) }),
			)
		}, this.intervalMs)
		this.timer.unref?.()
		logger.info('Decision evidence sweep started')
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer)
		this.timer = null
	}

	/** One pass. A pass that is still running is not started twice. */
	async tick(): Promise<SweepCounts> {
		const counts: SweepCounts = { edited: 0, reverted: 0, ignored: 0 }
		if (this.running) return counts
		this.running = true
		try {
			const now = this.now()
			const since = new Date(now.getTime() - LOOKBACK_MS)
			const rows = await this.db
				.select({ id: workspaces.id })
				.from(workspaces)
				.where(sql`${workspaces.settings}->'enabled_modules' ? 'decisions'`)
			for (const { id: workspaceId } of rows) {
				try {
					counts.edited += await markEditedApprovals(this.db, { workspaceId, since })
					counts.reverted += await markRevertedMoves(this.db, { workspaceId, since })
					counts.ignored += await markIgnoredDrafts(this.db, { workspaceId, now })
					counts.ignored += await markIgnoredProposals(this.db, { workspaceId, now })
				} catch (err) {
					logger.warn('Decision evidence pass failed for a workspace', {
						workspaceId,
						error: String(err),
					})
				}
			}
			return counts
		} finally {
			this.running = false
		}
	}
}
