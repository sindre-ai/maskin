import type { Database, Transaction } from '@maskin/db'
import { workspaces } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'

/**
 * Whether a workspace has moved its access levels and rules into grants. A leaf on purpose: the
 * writers of the old tables import it, so it must not import any of them.
 */

/**
 * The one switch for reading grants. Every door that answers an access question (hosted tools, the
 * gateway, the GitHub proxy, sends, object writes) reads the grants table for a workspace that has
 * moved, and the old levels and rows for one that has not (readsGrants below). The move is refused
 * while this is off (applyWorkspaceMove), because a moved workspace must be answered from the
 * grants it was moved into. It turns on only together with the change that makes every door read
 * grants.
 */
export const GATE_READS_GRANTS = true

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

/** Whether the gate answers this workspace from the grants table: the switch is on and it has moved. */
export async function readsGrants(
	db: Database | Transaction,
	workspaceId: string,
	gateOn: boolean = GATE_READS_GRANTS,
): Promise<boolean> {
	return gateOn && (await isWorkspaceMoved(db, workspaceId))
}
