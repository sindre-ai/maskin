import type { Database } from '@maskin/db'
import type { StorageProvider } from '@maskin/storage'
import { sql } from 'drizzle-orm'
import type { Context } from 'hono'
import { logger } from './logger'

/**
 * How long GET /api/health/db waits for the database and file storage together before it
 * answers 503.
 */
export const HEALTH_DB_TIMEOUT_MS = 3_000

/**
 * GET /api/health/db. Answers 200 only when the app can run a query AND reach its file storage
 * bucket, so an uptime monitor or alert sees a stall on either dependency (pool used up,
 * connections hung, storage unreachable) and a deleted or renamed bucket. The database check
 * runs on the same pool the requests use, so a pool that is used up makes it wait and time out,
 * which is the point.
 *
 * The storage check is a HEAD on the bucket itself, not on an object in it: a missing bucket and
 * a missing object both answer 404, so only the bucket HEAD can tell a deleted bucket from a
 * working store.
 *
 * Do NOT point the Docker/Coolify container healthcheck at this. An unhealthy container is
 * dropped by the proxy ("Site not available") and Docker does not restart it, so a database
 * stall became a full outage, and each probe also queued another query on the saturated pool.
 * The container healthcheck uses GET /api/health, which never touches the database or storage.
 */
export function createHealthHandler(
	db: Database,
	storage?: StorageProvider,
	timeoutMs = HEALTH_DB_TIMEOUT_MS,
) {
	return async (c: Context) => {
		const startedAt = Date.now()
		let timer: ReturnType<typeof setTimeout> | undefined
		let failingCheck = 'database'
		try {
			await Promise.race([
				(async () => {
					await db.execute(sql`SELECT 1`)
					if (!storage) return
					failingCheck = 'storage'
					if (!(await storage.headBucket())) {
						throw new Error('storage bucket does not exist')
					}
				})(),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error(`health check did not answer within ${timeoutMs} ms`)),
						timeoutMs,
					)
				}),
			])
			return c.json({ status: 'ok', timestamp: new Date().toISOString() })
		} catch (err) {
			// A warn line (not an error), so a stall leaves a trace in the container logs
			// without spending Sentry quota. The failing check goes in the body so the
			// uptime probe's issue names the dependency that is down.
			logger.warn(`Health check failed: ${failingCheck} not answering`, {
				error: String(err),
				waitedMs: Date.now() - startedAt,
			})
			return c.json(
				{ status: 'unavailable', check: failingCheck, timestamp: new Date().toISOString() },
				503,
			)
		} finally {
			clearTimeout(timer)
		}
	}
}
