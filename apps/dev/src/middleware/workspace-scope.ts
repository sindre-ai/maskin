import type { Database } from '@maskin/db'
import { withWorkspaceScope } from '@maskin/db'
import { sql } from 'drizzle-orm'
import type { Context, MiddlewareHandler } from 'hono'
import { isWorkspaceMember } from '../lib/workspace-auth'
import { matchResourceRoute } from './workspace-scope-routes'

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
 * The workspace a request with no X-Workspace-Id belongs to, or undefined when there is none to
 * find: the route is not in RESOURCE_ROUTES, the resource does not exist, or nobody is signed in.
 * `null` means the resource exists in a workspace the caller is not a member of: that request
 * runs scoped to no workspace, so the database shows it nothing. The one lookup runs on the
 * system connection, because no workspace is known yet.
 */
async function workspaceOfResource(
	c: Context,
	systemDb: Database,
): Promise<string | null | undefined> {
	const actorId = c.get('actorId') as string | undefined
	if (!actorId) return undefined
	const match = matchResourceRoute(c.req.path)
	if (!match) return undefined
	let workspaceId: string | undefined
	if (match.rule.table === 'workspaces') {
		workspaceId = match.id
	} else {
		// The table name comes from RESOURCE_ROUTES, never from the request.
		const rows = await systemDb.execute<{ workspace_id: string }>(
			sql`select workspace_id from ${sql.identifier(match.rule.table)} where id = ${match.id} limit 1`,
		)
		workspaceId = rows[0]?.workspace_id
	}
	if (!workspaceId) return undefined
	return (await isWorkspaceMember(systemDb, actorId, workspaceId)) ? workspaceId : null
}

/**
 * Runs each workspace request in one transaction on the runtime login, with the workspace set for
 * that transaction only, and hands the transaction to the route as `db`. Needs to run after
 * auth. The workspace comes from one of two places:
 *  - X-Workspace-Id, once auth has proven the caller is a member (that is what sets
 *    `workspaceRole`), so a header auth did not check is never trusted;
 *  - with no header, the resource named in the path (RESOURCE_ROUTES): its workspace is looked up
 *    on the system connection and the caller's membership is checked before the transaction opens.
 * Everything else keeps the system connection, and is named with its reason in OWNER_ROUTES and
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
		const systemDb = c.get('db')
		let workspaceId: string | null
		if (c.req.header('X-Workspace-Id')) {
			if (!c.get('workspaceRole')) return next()
			workspaceId = c.req.header('X-Workspace-Id') as string
		} else {
			const resolved = await workspaceOfResource(c, systemDb)
			if (resolved === undefined) return next()
			workspaceId = resolved
		}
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
