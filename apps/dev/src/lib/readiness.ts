import { hostname } from 'node:os'
import type { Database } from '@maskin/db'
import { sql } from 'drizzle-orm'
import type { Context } from 'hono'
import { logger } from './logger'

/** How long one SELECT 1 may take before it counts as a miss. */
export const READY_DB_TIMEOUT_MS = 2_000
/** Once the app has been ready, this many database misses in a row are needed to answer 503. */
export const READY_DB_MISS_LIMIT = 3

export type NotReadyReason =
	| 'starting'
	| 'shutting_down'
	| 'db'
	| 'notify_bridge'
	| 'trigger_runner'

/**
 * The commit this copy runs, or 'unknown'. Read at run time: MASKIN_COMMIT_SHA (baked in by the
 * Dockerfile when the build gets the commit), else SOURCE_COMMIT (Coolify sets it on the running
 * container even when the build does not get it).
 */
export function commitSha(env: NodeJS.ProcessEnv = process.env): string {
	return env.MASKIN_COMMIT_SHA?.trim() || env.SOURCE_COMMIT?.trim() || 'unknown'
}

/** Who this copy is: host name plus commit. Claim guards use it to tell two copies apart. */
export function buildInstanceId(host: string, commit: string): string {
	return `${host}@${commit}`
}

export const instanceId = buildInstanceId(hostname(), commitSha())

/**
 * What GET /api/ready needs to know. index.ts sets the flags as each part comes up; the handler
 * reads them. One object per app, so tests can make their own.
 */
export class Readiness {
	notifyBridgeStarted = false
	triggerRunnerStarted = false
	shuttingDown = false
	everReady = false
	dbConsecutiveMisses = 0
	private readonly startedAt = Date.now()

	uptimeSeconds(): number {
		return Math.floor((Date.now() - this.startedAt) / 1000)
	}
}

/** The one shared by the running app. */
export const readiness = new Readiness()

async function dbAnswers(db: Database, timeoutMs: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		await Promise.race([
			db.execute(sql`SELECT 1`),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs)
			}),
		])
		return true
	} catch (err) {
		logger.warn('Ready check: database did not answer', { error: String(err) })
		return false
	} finally {
		clearTimeout(timer)
	}
}

/**
 * GET /api/ready. Says "ready" only when this copy can really answer, so the proxy does not send
 * traffic to a copy that is still starting or already stopping. Rules, in order:
 * 1. Shutting down: 503 at once, whatever else is true.
 * 2. Before it has ever been ready: strict. The notify bridge and trigger runner must be up and
 *    one SELECT 1 must answer.
 * 3. After that: a database miss only counts; 503 comes after 3 misses in a row, so one slow query
 *    does not pull the only copy out of the route.
 * 4. It never checks a third party (file storage, Stripe, Gmail), so a provider blip cannot pull
 *    the route.
 * /api/health stays the plain liveness check.
 */
export function createReadyHandler(
	db: Database,
	state: Readiness = readiness,
	options: { timeoutMs?: number; commit?: () => string } = {},
) {
	const timeoutMs = options.timeoutMs ?? READY_DB_TIMEOUT_MS
	const commit = options.commit ?? (() => commitSha())

	const notReady = (c: Context, reason: NotReadyReason) =>
		c.json(
			{
				status: 'not_ready',
				reason,
				db_consecutive_misses: state.dbConsecutiveMisses,
				commit: commit(),
			},
			503,
		)

	return async (c: Context) => {
		if (state.shuttingDown) return notReady(c, 'shutting_down')

		if (!state.everReady) {
			if (!state.notifyBridgeStarted) return notReady(c, 'notify_bridge')
			if (!state.triggerRunnerStarted) return notReady(c, 'trigger_runner')
			if (!(await dbAnswers(db, timeoutMs))) return notReady(c, 'db')
			// Stopped while the check ran: shutting down still wins.
			if (state.shuttingDown) return notReady(c, 'shutting_down')
			state.everReady = true
			state.dbConsecutiveMisses = 0
		} else {
			const ok = await dbAnswers(db, timeoutMs)
			state.dbConsecutiveMisses = ok ? 0 : state.dbConsecutiveMisses + 1
			if (state.shuttingDown) return notReady(c, 'shutting_down')
			if (state.dbConsecutiveMisses >= READY_DB_MISS_LIMIT) return notReady(c, 'db')
		}

		return c.json({
			status: 'ready',
			commit: commit(),
			checks: {
				db: state.dbConsecutiveMisses > 0 ? 'degraded' : 'ok',
				notify_bridge: 'ok',
				trigger_runner: 'ok',
			},
			db_consecutive_misses: state.dbConsecutiveMisses,
			uptime_s: state.uptimeSeconds(),
		})
	}
}
