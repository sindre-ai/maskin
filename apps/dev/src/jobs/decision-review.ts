import type { Database } from '@maskin/db'
import { Cron } from 'croner'
import { type ReviewCounts, runDecisionReview } from '../lib/decision-review/review'
import { logger } from '../lib/logger'

/**
 * Decision review: once a day, asks the decider of every decision record whose review date has
 * come whether it worked (a card for a person, a comment for an agent). Records from Protokol are
 * skipped, see lib/decision-review/review.ts. No trigger sessions and no model in the path. A
 * record is claimed by one conditional status change in the same transaction as its ask, so a
 * repeated tick or a second server never asks twice, and a tick missed during a deploy is picked up
 * by the next one.
 *
 * Scheduler: croner, 07:00 UTC every day, like the other housekeeping jobs.
 */
const CRON_EXPRESSION = '0 7 * * *'

export class DecisionReviewJob {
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
	async tick(now: Date = new Date()): Promise<ReviewCounts> {
		const none: ReviewCounts = { asked: 0, skipped: 0, failed: 0 }
		if (this.running) return none
		this.running = true
		try {
			const counts = await runDecisionReview(this.db, now)
			if (counts.asked + counts.failed > 0) logger.info('Decision review tick', { ...counts })
			return counts
		} catch (err) {
			logger.error('Decision review tick failed', { error: String(err) })
			return none
		} finally {
			this.running = false
		}
	}
}
