import type { Database } from '@maskin/db'
import { perCallWorkspaceDb, withWorkspaceScope } from '@maskin/db'
import { sql } from 'drizzle-orm'
import type { Context, MiddlewareHandler } from 'hono'
import { createApiError } from '../lib/errors'
import { logger } from '../lib/logger'
import {
	type AfterCommit,
	rememberOwnerDb,
	rememberRollbackWork,
	runDetached,
	runRollbackWork,
} from '../lib/request-scope'
import { isWorkspaceMember } from '../lib/workspace-auth'
import { PER_CALL_ROUTES, matchResourceRoute, pathStartsWith } from './workspace-scope-routes'

/**
 * Paths whose response outlives the handler (a stream, a socket) or that answer to something
 * other than a workspace member. They keep the system connection, except streams (isStreamPath),
 * which are scoped per database call when the workspace is known; each is listed with the reason
 * in docs/runbooks/tenant-isolation.md. A transaction cannot stay open for a stream: it would
 * commit before the first byte is read, or hold one of the pool's connections for as long as the
 * client stays connected.
 */
export function isSystemPath(path: string) {
	return (
		path === '/api/health' ||
		path === '/api/ready' ||
		path === '/api/health/db' ||
		path.startsWith('/api/webhooks/') ||
		path.startsWith('/api/internal/') ||
		path === '/api/events' ||
		path.endsWith('/stream') ||
		path.startsWith('/api/voice')
	)
}

/**
 * A response that outlives the handler. A transaction cannot stay open for it, so when the workspace
 * is known it is scoped per database call (perCallWorkspaceDb); with none it stays on the system
 * connection.
 */
export function isStreamPath(path: string) {
	return path === '/api/events' || path.endsWith('/stream')
}

/** Routes that wait on something between queries: scoped per database call, not per request. */
export function isPerCallPath(path: string) {
	return isStreamPath(path) || PER_CALL_ROUTES.some((r) => pathStartsWith(path, r.prefix))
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
		// The table names come from RESOURCE_ROUTES, never from the request.
		for (const table of [match.rule.table, match.rule.alsoTable]) {
			if (!table) continue
			const rows = await systemDb.execute<{ workspace_id: string }>(
				sql`select workspace_id from ${sql.identifier(table)} where id = ${match.id} limit 1`,
			)
			workspaceId = rows[0]?.workspace_id
			if (workspaceId) break
		}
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
		const path = c.req.path
		if (systemPath(path) && !isStreamPath(path)) return next()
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
		// The owner connection, for a narrow lookup the scoped login cannot make on purpose (a
		// resource of a workspace the caller is not in, a name of someone who has left, whether an id
		// matches any actor) and for work that outlives the request (afterCommit). Never for a query
		// that returns another workspace's data to the caller.
		c.set('systemDb', systemDb)
		if (isPerCallPath(path)) {
			// Every call commits on its own: no queue, work starts at once (runAfterCommit).
			c.set('db', perCallWorkspaceDb(runtimeDb, workspaceId))
			try {
				return await next()
			} finally {
				c.set('db', systemDb)
			}
		}
		// Background work a route queues (a responder, a title) starts once the transaction has
		// committed: before that the owner connection cannot see the request's rows, and after the
		// request the transaction is closed, so it must not touch `db`.
		const queue: Array<{ fn: () => unknown; wait: boolean }> = []
		const hook: AfterCommit = (fn, options) => {
			queue.push({ fn, wait: options?.wait === true })
		}
		c.set('afterCommit', hook)
		// Undo work a route registered for something outside the database (onRequestRollback), run
		// when the request rolls back or the commit fails.
		const rollbackWork: Array<() => unknown> = []
		let committed = false
		let commitFailure: unknown
		try {
			await withWorkspaceScope(runtimeDb, workspaceId, async (tx) => {
				const requestDb = tx as unknown as Database
				rememberOwnerDb(requestDb, systemDb)
				rememberRollbackWork(requestDb, rollbackWork)
				c.set('db', requestDb)
				await next()
				if (c.error) throw new RollbackRequest()
			})
			committed = true
		} catch (err) {
			await runRollbackWork(rollbackWork)
			if (!(err instanceof RollbackRequest)) {
				// The commit itself failed (a deferred constraint, a lost connection): the handler has
				// already answered success, so the answer is replaced.
				logger.error('Request transaction failed', { path, error: String(err) })
				commitFailure = err
			}
		} finally {
			// Anything that runs after this middleware (a late callback) must not hold a closed transaction.
			c.set('db', systemDb)
			c.set('afterCommit', undefined)
		}
		if (commitFailure) {
			// The handler already answered, so the response is finalized: Hono ignores a Response
			// returned from here and only an assignment to c.res replaces it.
			c.res = c.json(createApiError('INTERNAL_ERROR', 'Internal server error'), 500)
			return
		}
		if (!committed) return
		// Committed. A job with wait finishes before the response goes out; the rest start and run on.
		for (const { fn, wait } of queue) {
			if (!wait) {
				runDetached(fn)
				continue
			}
			try {
				await fn()
			} catch (err) {
				logger.warn('After-commit work failed', { path, error: String(err) })
			}
		}
	}
}
