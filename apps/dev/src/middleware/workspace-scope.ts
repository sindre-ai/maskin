import type { Database } from '@maskin/db'
import { withWorkspaceScope } from '@maskin/db'
import type { Context, MiddlewareHandler } from 'hono'

/**
 * Paths whose response outlives the handler (a stream, a socket) or that answer to something
 * other than a workspace member. They keep the system connection; each is listed with the reason
 * in docs/runbooks/tenant-isolation.md. A transaction cannot stay open for a stream: it would
 * commit before the first byte is read, or hold one of the pool's connections for as long as the
 * client stays connected.
 */
export function isSystemPath(path: string) {
	return (
		path === '/api/health' ||
		path === '/api/health/db' ||
		path.startsWith('/api/webhooks/') ||
		path.startsWith('/api/internal/') ||
		path === '/api/events' ||
		path.endsWith('/stream') ||
		path.startsWith('/api/voice')
	)
}

/** Thrown inside the request transaction to roll it back; never leaves this file. */
class RollbackRequest extends Error {}

/**
 * Runs each workspace request in one transaction on the runtime login, with the workspace set for
 * that transaction only, and hands the transaction to the route as `db`. Needs to run after
 * auth: it scopes only when auth has proven the caller is a member of the workspace in
 * X-Workspace-Id (that is what sets `workspaceRole`), so a header auth did not check is never
 * trusted. A request with no workspace header (a route that derives the workspace from the
 * resource, a public route) keeps the system connection; these are the named gap in
 * docs/runbooks/tenant-isolation.md.
 *
 * Off unless a runtime connection was configured (RUNTIME_DATABASE_URL): without one this is not
 * mounted and every request behaves as before.
 *
 * A handler that throws gets its 500 from the app's error handler, which does not rethrow, so the
 * transaction is rolled back here when `c.error` is set, not left to commit half a request.
 */
export function workspaceScope(
	runtimeDb: Database,
	options: { isSystemPath?: (path: string) => boolean } = {},
): MiddlewareHandler {
	const systemPath = options.isSystemPath ?? isSystemPath
	return async (c: Context, next) => {
		if (systemPath(c.req.path)) return next()
		const workspaceId = c.req.header('X-Workspace-Id')
		if (!workspaceId || !c.get('workspaceRole')) return next()
		const systemDb = c.get('db')
		try {
			await withWorkspaceScope(runtimeDb, workspaceId, async (tx) => {
				c.set('db', tx as unknown as Database)
				await next()
				if (c.error) throw new RollbackRequest()
			})
		} catch (err) {
			if (!(err instanceof RollbackRequest)) throw err
		} finally {
			// Anything that runs after this middleware (a late callback) must not hold a closed transaction.
			c.set('db', systemDb)
		}
	}
}
