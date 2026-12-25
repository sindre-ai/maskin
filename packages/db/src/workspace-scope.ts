import { sql } from 'drizzle-orm'
import type { Database, Transaction } from './connection'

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
