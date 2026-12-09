import type { Database, Transaction } from '@maskin/db'
import { integrations } from '@maskin/db/schema'
import { eq, sql } from 'drizzle-orm'
import { encrypt } from '../crypto'
import { recordEvent } from '../events/record-event'
import { logger } from '../logger'
import {
	CUSTOM_MCP_PROVIDER,
	readCustomServer,
	summarizeServer,
	toolLevelsFromAllowedList,
} from './custom-mcp'

/**
 * Moves a custom server's old list of allowed tools to tool levels, so a server has one place
 * that says what an agent may do. Run at startup; idempotent, because a row loses its list in the
 * same transaction that places its tools.
 *
 * For a server that has a list:
 * - each listed tool is placed by the sorter: a read is Read, any other listed tool is Draft;
 * - every tool off the list stays unplaced, which is Full, so it is still closed to every agent
 *   that is not Full;
 * - grants and the default for agents with no row that were Read and write become Draft. They
 *   could call exactly the listed tools before and can call exactly the same ones now. A Read
 *   grant is left alone, as is a No access one.
 * A server with no list is not touched. A row whose definition cannot be read is skipped.
 */

const ADVISORY_LOCK_KEY = 'maskin:migrate-custom-server-tool-lists'

/** Moves one row's list inside the caller's transaction. False when the row has none to move. */
export async function moveAllowedToolsToLevels(
	tx: Transaction,
	row: {
		id: string
		workspaceId: string
		credentials: string | null
		config: unknown
		createdBy: string | null
	},
): Promise<boolean> {
	const server = readCustomServer(row)
	if (!server?.allowed_tools) return false
	const { allowed_tools: allowed, ...rest } = server
	const levels = toolLevelsFromAllowedList(allowed)
	const moved = { ...rest, tool_levels: levels }
	await tx
		.update(integrations)
		.set({
			credentials: encrypt(JSON.stringify({ server: moved })),
			// The summary says whether Draft means anything for this server (a tool is placed at Draft).
			config: {
				...((row.config as Record<string, unknown> | null) ?? {}),
				custom_mcp: summarizeServer(moved),
			},
			updatedAt: new Date(),
		})
		.where(eq(integrations.id, row.id))
	// Raw SQL on purpose: only these two values are touched, whatever else the column may hold.
	await tx.execute(
		sql`UPDATE agent_grants SET access = 'draft' WHERE integration_id = ${row.id} AND access = 'read_write'`,
	)
	await tx.execute(
		sql`UPDATE integrations SET default_agent_access = 'draft' WHERE id = ${row.id} AND default_agent_access = 'read_write'`,
	)
	if (row.createdBy) {
		await recordEvent(tx, {
			workspaceId: row.workspaceId,
			actorId: row.createdBy,
			action: 'updated',
			entityType: 'integration',
			entityId: row.id,
			data: {
				provider: CUSTOM_MCP_PROVIDER,
				change: 'tool_list_to_levels',
				placed: Object.keys(levels).length,
			},
		})
	}
	return true
}

export async function migrateCustomServerToolLists(db: Database): Promise<{ servers: number }> {
	const rows = await db
		.select({ id: integrations.id })
		.from(integrations)
		.where(eq(integrations.provider, CUSTOM_MCP_PROVIDER))
	let servers = 0
	for (const { id } of rows) {
		try {
			const moved = await db.transaction(async (tx) => {
				const [lock] = await tx.execute<{ locked: boolean }>(
					sql`SELECT pg_try_advisory_xact_lock(hashtext(${ADVISORY_LOCK_KEY}), hashtext(${id})) AS locked`,
				)
				if (!lock?.locked) return false
				// Read again under the row lock: a second instance may have moved it already.
				const [row] = await tx
					.select({
						id: integrations.id,
						workspaceId: integrations.workspaceId,
						credentials: integrations.credentials,
						config: integrations.config,
						createdBy: integrations.createdBy,
					})
					.from(integrations)
					.where(eq(integrations.id, id))
					.for('update')
				return row ? await moveAllowedToolsToLevels(tx, row) : false
			})
			if (moved) servers++
		} catch (err) {
			// One server failing must not stop the rest, or block startup.
			logger.error('Could not move a tool server list to tool levels', {
				integrationId: id,
				error: String(err),
			})
		}
	}
	return { servers }
}
