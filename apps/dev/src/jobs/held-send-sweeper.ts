import type { Database } from '@maskin/db'
import { Cron } from 'croner'
import { type ReleaseCounts, releaseDueSends } from '../lib/held-sends/release'
import { logger } from '../lib/logger'

/**
 * Held-send sweeper: the undo window's release (spec section 5).
 *
 * Every minute it takes the held sends whose release time has passed (the database clock decides,
 * the same clock the cancel reads) and releases or asks each, see lib/held-sends/release.ts. No
 * trigger sessions and no model in the path. Idempotent: a tick with nothing due changes nothing,
 * and a row is claimed by one conditional update, so two servers or a repeated tick never release
 * the same send twice. A deploy during the window loses nothing, because the hold is a database
 * row: the first tick after the server is back takes whatever came due.
 *
 * Scheduler: croner, five fields, second 0 of every minute, like the keychain undo sweeper.
 */
const CRON_EXPRESSION = '* * * * *'

export class HeldSendSweeperJob {
	private job: Cron | null = null
	private running = false

	constructor(
		private db: Database,
		private cronExpression: string = CRON_EXPRESSION,
	) {}

	start(): void {
		if (this.job) return
		this.job = new Cron(this.cronExpression, { timezone: 'UTC' }, async () => {
			await this.tick()
		})
	}

	stop(): void {
		if (this.job) {
			this.job.stop()
			this.job = null
		}
	}

	/** Never throws. */
	async tick(): Promise<ReleaseCounts> {
		const none: ReleaseCounts = { released: 0, asked: 0, failed: 0, staleAsked: 0 }
		if (this.running) return none
		this.running = true
		try {
			const counts = await releaseDueSends(this.db)
			if (counts.released + counts.asked + counts.failed + counts.staleAsked > 0) {
				logger.info('Held send sweeper tick', { ...counts })
			}
			return counts
		} catch (err) {
			logger.error('Held send sweeper tick failed', {
				error: err instanceof Error ? err.message : String(err),
			})
			return none
		} finally {
			this.running = false
		}
	}
}
