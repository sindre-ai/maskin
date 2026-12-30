import type { Database } from '@maskin/db'
import { integrations } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { encrypt } from '../crypto'
import { recordEvent } from '../events/record-event'
import {
	CUSTOM_MCP_PROVIDER,
	type CustomMcpServer,
	customMcpServerSchema,
	readCustomServer,
} from './custom-mcp'
import { captureToolBaseline } from './tool-baseline'

/**
 * The "changed since you approved it" mark of a custom tool server, kept in the server's stored
 * config (one optional field, no table). The gateway sets it when a tool's definition no longer
 * matches the baseline; only a person's approval clears it. Nothing here ever raises a rung.
 */

async function loadServerRow(db: Database, workspaceId: string, integrationId: string) {
	const [row] = await db
		.select()
		.from(integrations)
		.where(
			and(
				eq(integrations.id, integrationId),
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, CUSTOM_MCP_PROVIDER),
				eq(integrations.status, 'active'),
			),
		)
		.limit(1)
	return row ?? null
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((n) => b.includes(n))
}

/**
 * Adds the tools the gateway just saw changed to the stored mark. A tool already marked stays
 * marked, so the mark does not flicker when a later list happens to match again. Writes only when
 * the set grows. Returns the marked names after the call.
 */
export async function markChangedTools(
	db: Database,
	input: { workspaceId: string; integrationId: string; actorId: string; names: readonly string[] },
): Promise<string[]> {
	if (input.names.length === 0) return []
	return db.transaction(async (tx) => {
		const [row] = await tx
			.select()
			.from(integrations)
			.where(
				and(
					eq(integrations.id, input.integrationId),
					eq(integrations.workspaceId, input.workspaceId),
					eq(integrations.provider, CUSTOM_MCP_PROVIDER),
				),
			)
			.limit(1)
			.for('update')
		const server = row ? readCustomServer(row) : null
		if (!row || !server) return []
		const before = server.changed_tools ?? []
		const after = [...new Set([...before, ...input.names])].sort()
		if (sameSet(before, after)) return before
		const next: CustomMcpServer = customMcpServerSchema.parse({ ...server, changed_tools: after })
		await tx
			.update(integrations)
			.set({ credentials: encrypt(JSON.stringify({ server: next })), updatedAt: new Date() })
			.where(eq(integrations.id, row.id))
		await recordEvent(tx, {
			workspaceId: input.workspaceId,
			actorId: input.actorId,
			action: 'updated',
			entityType: 'integration',
			entityId: row.id,
			data: { provider: CUSTOM_MCP_PROVIDER, change: 'tools_changed', count: after.length },
		})
		return after
	})
}

export type ApproveResult = { ok: true; cleared: string[] } | { ok: false; reason: string }

/** Where a server points and how it signs in: if either moves, a baseline taken earlier is stale. */
function connectionKey(server: CustomMcpServer): string {
	return JSON.stringify([
		server.type ?? null,
		server.command ?? null,
		server.url ?? null,
		server.args ?? [],
		server.headers ?? {},
	])
}

/**
 * A person approves the changed definitions: the server is probed again with its own saved
 * headers, the result becomes the new baseline and the mark is cleared. If the server cannot be
 * probed now, nothing is changed and the mark stays, so a change is never approved unseen.
 *
 * The probe can take a while and is done outside any lock. The write then locks the row, reads
 * it again and changes only the baseline and the mark on that fresh config, so a save made during
 * the probe is never overwritten. If the server was pointed elsewhere (or given new headers) in
 * the meantime, the baseline no longer fits it: nothing is written and the person is told.
 */
export async function approveToolChanges(
	db: Database,
	input: { workspaceId: string; integrationId: string; callerId: string },
): Promise<ApproveResult> {
	const row = await loadServerRow(db, input.workspaceId, input.integrationId)
	const server = row ? readCustomServer(row) : null
	if (!row || !server) return { ok: false, reason: 'Tool server not found' }
	if ((server.changed_tools ?? []).length === 0) return { ok: true, cleared: [] }
	const baseline = await captureToolBaseline(db, {
		workspaceId: input.workspaceId,
		callerId: input.callerId,
		label: row.displayName ?? 'Tool server',
		server,
	})
	if (!baseline) {
		return { ok: false, reason: 'The tool server could not be reached, so nothing was approved' }
	}
	return db.transaction(async (tx): Promise<ApproveResult> => {
		const [fresh] = await tx
			.select()
			.from(integrations)
			.where(
				and(
					eq(integrations.id, input.integrationId),
					eq(integrations.workspaceId, input.workspaceId),
					eq(integrations.provider, CUSTOM_MCP_PROVIDER),
					eq(integrations.status, 'active'),
				),
			)
			.limit(1)
			.for('update')
		const current = fresh ? readCustomServer(fresh) : null
		if (!fresh || !current) return { ok: false, reason: 'Tool server not found' }
		if (connectionKey(current) !== connectionKey(server)) {
			return {
				ok: false,
				reason: 'The tool server was changed while it was being checked, so nothing was approved',
			}
		}
		const marked = current.changed_tools ?? []
		const { changed_tools: _cleared, ...rest } = current
		const next: CustomMcpServer = customMcpServerSchema.parse({
			...rest,
			tool_fingerprints: baseline,
		})
		await tx
			.update(integrations)
			.set({ credentials: encrypt(JSON.stringify({ server: next })), updatedAt: new Date() })
			.where(eq(integrations.id, fresh.id))
		await recordEvent(tx, {
			workspaceId: input.workspaceId,
			actorId: input.callerId,
			action: 'updated',
			entityType: 'integration',
			entityId: fresh.id,
			data: { provider: CUSTOM_MCP_PROVIDER, change: 'tools_approved', count: marked.length },
		})
		return { ok: true, cleared: marked }
	})
}

/** The marked tool names of every custom server of a workspace, by integration id. */
export async function loadChangedToolsByIntegration(
	db: Database,
	workspaceId: string,
): Promise<Map<string, string[]>> {
	const rows = await db
		.select()
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, CUSTOM_MCP_PROVIDER),
				eq(integrations.status, 'active'),
			),
		)
	const out = new Map<string, string[]>()
	for (const row of rows) {
		const names = readCustomServer(row)?.changed_tools
		if (names && names.length > 0) out.set(row.id, [...names].sort())
	}
	return out
}
