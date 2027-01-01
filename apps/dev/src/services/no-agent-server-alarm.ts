import type { Database } from '@maskin/db'
import { sessionDispatchAttempts } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { logger } from '../lib/logger'
import type { NoEligibleServerInfo } from './session-dispatcher'

/** A start that has waited longer than this with no eligible server raises the alert. */
export const NO_SERVER_WAIT_MS = 10 * 60_000
/** At most one alert per process in this window, so a long outage is one issue, not thousands. */
export const NO_SERVER_ALERT_INTERVAL_MS = 15 * 60_000

export interface NoAgentServerAlarmOptions {
	/** How long the start has waited in the queue, in ms; null when the queue row is gone. */
	getWaitMs: (sessionId: string, idempotencyKey: string) => Promise<number | null>
	now?: () => number
	waitThresholdMs?: number
	alertIntervalMs?: number
}

/**
 * Turns "every agent server with free capacity answered red" into one error.
 *
 * The dispatcher skips a red server without saying so, which on 31 Dec 2026 left every
 * session queued for about 21.5 hours with no Sentry issue. The error goes out through
 * logger.error, which files the Sentry issue. It needs a start that has already waited
 * past the threshold, so a server that flaps red for one tick stays quiet.
 */
export class NoAgentServerAlarm {
	private lastAlertAt: number | null = null
	private readonly now: () => number
	private readonly waitThresholdMs: number
	private readonly alertIntervalMs: number

	constructor(private readonly opts: NoAgentServerAlarmOptions) {
		this.now = opts.now ?? Date.now
		this.waitThresholdMs = opts.waitThresholdMs ?? NO_SERVER_WAIT_MS
		this.alertIntervalMs = opts.alertIntervalMs ?? NO_SERVER_ALERT_INTERVAL_MS
	}

	/** Returns true when an error was raised. */
	check = async (info: NoEligibleServerInfo): Promise<boolean> => {
		const now = this.now()
		if (this.lastAlertAt !== null && now - this.lastAlertAt < this.alertIntervalMs) return false

		const waitedMs = await this.opts.getWaitMs(info.sessionId, info.idempotencyKey)
		if (waitedMs === null || waitedMs <= this.waitThresholdMs) return false

		this.lastAlertAt = now
		const reasons = info.red.map((s) => s.reason).join('; ')
		logger.error(`No agent server can start sessions: ${reasons}`, {
			sessionId: info.sessionId,
			waitedMinutes: Math.round(waitedMs / 60_000),
			servers: info.red.map((s) => ({ id: s.id, url: s.url, reason: s.reason })),
		})
		return true
	}
}

/** Wait time of a queued start, read from its dispatch-queue row. */
export function queueWaitReader(db: Database, now: () => number = Date.now) {
	return async (sessionId: string, idempotencyKey: string): Promise<number | null> => {
		const [row] = await db
			.select({ createdAt: sessionDispatchAttempts.createdAt })
			.from(sessionDispatchAttempts)
			.where(
				and(
					eq(sessionDispatchAttempts.sessionId, sessionId),
					eq(sessionDispatchAttempts.idempotencyKey, idempotencyKey),
				),
			)
			.limit(1)
		return row ? now() - row.createdAt.getTime() : null
	}
}
