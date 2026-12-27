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

export type AfterCommit = (fn: () => unknown) => void

/**
 * Starts background work (a responder, a title, a link preview) for a request. It must not use the
 * request's `db`, which is a transaction that is closed by the time the work runs, and it must not
 * start before the request's own rows are committed, or the work cannot see them.
 *
 * With a request transaction, `fn` starts right after the commit (never when the request rolled
 * back); without one it starts now. Either way `fn` is not awaited and a failure never reaches the
 * request: fire-and-forget work has always been like that.
 */
export function runAfterCommit(hook: AfterCommit | undefined, fn: () => unknown): void {
	if (hook) hook(fn)
	else runDetached(fn)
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
