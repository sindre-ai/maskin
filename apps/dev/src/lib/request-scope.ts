import type { Database } from '@maskin/db'
import { logger } from './logger'

/**
 * What workspaceScope (middleware/workspace-scope.ts) puts on the request context so a route can
 * reach past its request transaction. Both are undefined when the request ran on the owner login
 * with no transaction (no runtime connection configured), and then `db` is already the owner db.
 */
export type RequestScopeVariables = {
	/** The owner connection, for a narrow lookup that must see across workspaces (existence only). */
	systemDb?: Database
	/** Queues work to start once the request transaction has committed. */
	afterCommit?: AfterCommit
}

/**
 * `wait: true` makes the middleware finish the work before it returns the response (a push that a
 * client reads right after the call). Without it the work starts and is not waited for.
 */
export type AfterCommit = (fn: () => unknown, options?: { wait?: boolean }) => void

type Reader = { get: (key: string) => unknown }

/**
 * The owner connection for a lookup that has to see rows of every workspace (a check that a name is
 * not taken elsewhere, whether an id matches any actor). Never hand it a query without its own
 * workspace condition. Falls back to `db`, which is the owner connection when no runtime login is
 * set.
 */
export function systemDbOf(c: object, db: Database): Database {
	return ((c as Reader).get('systemDb') as Database | undefined) ?? db
}

// The request transaction workspaceScope opens, mapped to the owner connection it replaced, for a
// service that is handed only `db` (no context). WeakMap: a finished request's entry goes with it.
const ownerOf = new WeakMap<object, Database>()

/** Called by workspaceScope when it hands a request transaction to a route as `db`. */
export function rememberOwnerDb(requestDb: Database, ownerDb: Database) {
	ownerOf.set(requestDb, ownerDb)
}

/**
 * The owner connection behind a request `db`, for a narrow, deliberate write or read that has to
 * reach another workspace (a support chat copy into the other side of the pair). With no runtime
 * login, or a `db` that is not a request transaction, `db` is returned unchanged. What runs on the
 * result is a system path: it must name its workspace in its own queries, and it cannot see rows
 * the request wrote and has not committed yet.
 */
export function ownerDbFor<T extends object>(db: T): T | Database {
	return ownerOf.get(db) ?? db
}

// Work to run if the request transaction ends without committing, kept per request transaction.
const rollbackWorkOf = new WeakMap<object, Array<() => unknown>>()

/** Called by workspaceScope with the queue it runs when the request rolls back or fails to commit. */
export function rememberRollbackWork(requestDb: Database, queue: Array<() => unknown>) {
	rollbackWorkOf.set(requestDb, queue)
}

/**
 * Registers work that undoes something outside the database (a file put back in storage) if the
 * request transaction does not commit. A route that opens its own transaction cannot see that
 * failure: on the runtime login its transaction is a savepoint, and the real commit, where a
 * deferred constraint can still fail, happens after the route has returned.
 *
 * Returns false when `db` is not a request transaction (no runtime login, or a handle of the
 * route's own): the route's own transaction is then the real one and its own error handling sees
 * a failed commit, so there is nothing to register.
 */
export function onRequestRollback(db: object, fn: () => unknown): boolean {
	const queue = rollbackWorkOf.get(db)
	if (!queue) return false
	queue.push(fn)
	return true
}

/** Runs registered rollback work in order. One that fails is logged and does not stop the rest. */
export async function runRollbackWork(queue: Array<() => unknown>): Promise<void> {
	for (const fn of queue.splice(0)) {
		try {
			await fn()
		} catch (err) {
			logger.error('Undo after a failed request commit failed', { error: String(err) })
		}
	}
}

/**
 * Starts background work (a responder, a title, a link preview) for a request. It must not use the
 * request's `db`, which is a transaction that is closed by the time the work runs, and it must not
 * start before the request's own rows are committed, or the work cannot see them.
 *
 * With a request transaction, `fn` starts right after the commit (never when the request rolled
 * back); without one it starts now. Either way `fn` is not awaited and a failure never reaches the
 * request: fire-and-forget work has always been like that.
 */
export function runAfterCommit(
	hook: AfterCommit | undefined,
	fn: () => unknown,
	options?: { wait?: boolean },
): Promise<unknown> | undefined {
	if (hook) {
		hook(fn, options)
		return undefined
	}
	// No request transaction: each statement has already committed, so there is nothing to wait for.
	if (options?.wait) return Promise.resolve(fn())
	runDetached(fn)
	return undefined
}

/** Starts `fn` without waiting for it. A thrown or rejected error is logged, never rethrown. */
export function runDetached(fn: () => unknown): void {
	try {
		const result = fn() as PromiseLike<unknown> | undefined
		if (result && typeof result.then === 'function') {
			result.then(undefined, (err: unknown) =>
				logger.error('Background work after a request failed', { error: String(err) }),
			)
		}
	} catch (err) {
		logger.error('Background work after a request failed', { error: String(err) })
	}
}
