import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import type { Database, Transaction } from './connection'
import * as schema from './schema'

/**
 * The transaction-local setting the row security policies on the core tables read (migration
 * 0206). Never set it for the session: the pool hands the same connection to the next request.
 */
export const WORKSPACE_SETTING = 'app.workspace_id'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Runs `fn` in one transaction with the workspace set for that transaction only
 * (`set_config(..., true)`). When the transaction ends, commit or rollback, the setting is gone,
 * so the next request on the same pooled connection sees no workspace and, on a table with a
 * workspace policy, no rows.
 *
 * A null workspace is a transaction that sees nothing: it is for a caller who is not a member of
 * the workspace they asked for.
 *
 * Use it on a connection that logs in as the runtime role. On the owner login the policies do
 * not apply and this is only a transaction.
 */
export async function withWorkspaceScope<T>(
	db: Database,
	workspaceId: string | null,
	fn: (tx: Transaction) => Promise<T>,
): Promise<T> {
	if (workspaceId !== null && !UUID_RE.test(workspaceId)) {
		throw new Error('withWorkspaceScope needs a workspace id that is a UUID')
	}
	return db.transaction(async (tx) => {
		// null sets an empty value: the policies match nothing, so the transaction sees no rows.
		await tx.execute(sql`select set_config(${WORKSPACE_SETTING}, ${workspaceId ?? ''}, true)`)
		return fn(tx)
	})
}

const SET_WORKSPACE_SQL = 'select set_config($1, $2, true)'

type PendingLike = {
	then: PromiseLike<unknown>['then']
	values: () => PendingLike
	cancel: () => void
}

/**
 * A database handle that sets the workspace for each database call, not for a whole request.
 * Every query (and every transaction a route opens itself with db.transaction) runs in its own
 * short transaction that starts with the workspace setting, so nothing is held between calls.
 *
 * It is for the requests that wait on something else between queries: a stream that stays open, a
 * route that calls an outside service or an agent. With `withWorkspaceScope` such a request would
 * hold one pooled connection, idle in a transaction, for as long as it waits. The policies read the
 * same setting either way, so the isolation is the same; the cost is two more round trips per
 * query, which is why ordinary requests use `withWorkspaceScope`.
 *
 * Built on the same client as `base`, so the query timeout and the in-flight count still apply.
 * A null workspace sees nothing, as in `withWorkspaceScope`.
 */
export function perCallWorkspaceDb(base: Database, workspaceId: string | null): Database {
	if (workspaceId !== null && !UUID_RE.test(workspaceId)) {
		throw new Error('perCallWorkspaceDb needs a workspace id that is a UUID')
	}
	const value = workspaceId ?? ''
	const client = base.$client as unknown as {
		unsafe: (query: string, params?: unknown[], options?: unknown) => PendingLike
		begin: (...args: unknown[]) => Promise<unknown>
	}
	const wrapped = new Proxy(client, {
		get(target, prop) {
			const member = Reflect.get(target, prop, target)
			if (prop === 'unsafe') {
				return (query: string, params?: unknown[], options?: unknown): PendingLike => {
					// postgres.js queries are lazy: nothing is sent until the query is awaited.
					const run = (asValues: boolean) =>
						target.begin(async (tx: unknown) => {
							const t = tx as { unsafe: typeof target.unsafe }
							await t.unsafe(SET_WORKSPACE_SQL, [WORKSPACE_SETTING, value])
							const q = t.unsafe(query, params, options)
							return asValues ? q.values() : q
						})
					let started: Promise<unknown> | undefined
					let valuesMode = false
					const pending: PendingLike = {
						// biome-ignore lint/suspicious/noThenProperty: mirrors the lazy thenable postgres.js returns
						then: (onFulfilled, onRejected) => {
							started ??= run(valuesMode) as Promise<unknown>
							return started.then(onFulfilled, onRejected)
						},
						values: () => {
							valuesMode = true
							return pending
						},
						cancel: () => {},
					}
					return pending
				}
			}
			if (prop === 'begin') {
				return (...args: unknown[]) => {
					const last = args.length - 1
					const scope = args[last] as (tx: { unsafe: typeof client.unsafe }) => unknown
					args[last] = async (tx: { unsafe: typeof client.unsafe }) => {
						await tx.unsafe(SET_WORKSPACE_SQL, [WORKSPACE_SETTING, value])
						return scope(tx)
					}
					return target.begin(...args)
				}
			}
			return typeof member === 'function' ? member.bind(target) : member
		},
	})
	return drizzle(wrapped as never, { schema }) as unknown as Database
}
