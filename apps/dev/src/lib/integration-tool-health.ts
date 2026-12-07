import type { Database } from '@maskin/db'
import { integrations } from '@maskin/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { type McpServerOutcome, mcpFailureReason } from './mcp-health'

/**
 * Where the latest runtime result for an integration's tool server lives:
 * integrations.metadata[TOOL_SERVER_HEALTH_KEY], an object of
 * { state, reason, at }. The column is jsonb and already nullable, so no
 * migration. The row's sign-in state (status, missing scopes) says nothing
 * about whether a session could start the server, which is what this is for.
 */
export const TOOL_SERVER_HEALTH_KEY = 'tool_server_health'

export type ToolServerHealthState = 'failed' | 'needs-auth' | 'absent'

export interface ToolServerHealth {
	state: ToolServerHealthState
	reason: string
	/** ISO time of the session that reported it. */
	at: string
}

/**
 * Reads the stored result back out of integrations.metadata. Anything that is
 * not the shape written below reads as no result, so a hand-edited row cannot
 * break the integrations list.
 */
export function readToolServerHealth(metadata: unknown): ToolServerHealth | null {
	if (!metadata || typeof metadata !== 'object') return null
	const value = (metadata as Record<string, unknown>)[TOOL_SERVER_HEALTH_KEY]
	if (!value || typeof value !== 'object') return null
	const { state, reason, at } = value as Record<string, unknown>
	if (state !== 'failed' && state !== 'needs-auth' && state !== 'absent') return null
	if (typeof reason !== 'string' || typeof at !== 'string') return null
	return { state, reason, at }
}

/**
 * Store what a session found for one integration's tool server. Failed,
 * needs-auth and absent replace the stored result; connected clears it. The
 * clear only touches rows that carry a result, so the common case (healthy
 * server, nothing stored) writes nothing.
 */
export async function recordToolServerOutcome(
	db: Database,
	target: { integrationId: string; workspaceId: string },
	outcome: McpServerOutcome,
	now: Date = new Date(),
): Promise<void> {
	const where = and(
		eq(integrations.id, target.integrationId),
		eq(integrations.workspaceId, target.workspaceId),
	)
	if (outcome.state === 'connected') {
		await db
			.update(integrations)
			.set({ metadata: sql`${integrations.metadata} - ${TOOL_SERVER_HEALTH_KEY}::text` })
			.where(
				and(where, sql`${integrations.metadata} -> ${TOOL_SERVER_HEALTH_KEY}::text IS NOT NULL`),
			)
		return
	}
	const health: ToolServerHealth = {
		state: outcome.state,
		reason: mcpFailureReason(outcome.state),
		at: now.toISOString(),
	}
	await db
		.update(integrations)
		.set({
			metadata: sql`coalesce(${integrations.metadata}, '{}'::jsonb) || jsonb_build_object(${TOOL_SERVER_HEALTH_KEY}::text, ${JSON.stringify(health)}::jsonb)`,
		})
		.where(where)
}
