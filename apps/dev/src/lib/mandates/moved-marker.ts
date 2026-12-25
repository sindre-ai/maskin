import type { Database, Transaction } from '@maskin/db'
import { workspaces } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'

/**
 * Whether a workspace has moved its access levels and rules into grants. A leaf on purpose: the
 * writers of the old tables import it, so it must not import any of them.
 */

/** The marker in workspaces.settings that says this workspace has moved. */
export const GRANTS_MOVED_KEY = 'grants_moved_at'

export class OldTablesReadOnly extends Error {
	/** Read by the routes that map a service error to a response, and by the app's error handler. */
	readonly code = 'CONFLICT' as const
	readonly status = 409 as const
	constructor() {
		super(
			'This workspace has moved to grants, so the old access levels and rules are read-only. Change the grant instead.',
		)
		this.name = 'OldTablesReadOnly'
	}
}

export async function isWorkspaceMoved(
	db: Database | Transaction,
	workspaceId: string,
): Promise<boolean> {
	const [row] = await db
		.select({ settings: workspaces.settings })
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.limit(1)
	const settings = (row?.settings ?? {}) as Record<string, unknown>
	return typeof settings[GRANTS_MOVED_KEY] === 'string'
}

/** Call before any write to agent_grants, agent_chat_grants, the integration defaults or mandates. */
export async function assertOldTablesWritable(
	db: Database | Transaction,
	workspaceId: string,
): Promise<void> {
	if (await isWorkspaceMoved(db, workspaceId)) throw new OldTablesReadOnly()
}
