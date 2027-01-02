import type { Database, Transaction } from '@maskin/db'
import {
	type AgentGrantAccess,
	type GroupLevels,
	agentGrants,
	integrations,
} from '@maskin/db/schema'
import { and, eq, notInArray, sql } from 'drizzle-orm'
import { allowCredentialForAgents } from '../mandates/credential-grants'
import { assertOldTablesWritable, isWorkspaceMoved } from '../mandates/moved-marker'
import { assertIcloudSendRule } from './providers/icloud/send-rule'

/**
 * Writers for agent_grants. Reads and the access decision live in agent-access.ts.
 * Every function takes a transaction so the caller can bundle the audit row and the
 * events row with the change.
 */

/** Keychain credentials have no read/write split: a grant is on, stored as read_write. */
export const KEYCHAIN_ACCESS: AgentGrantAccess = 'read_write'

/** Inserts on-grants for the given agents; existing rows are left as they are. */
export async function insertKeychainGrants(
	tx: Database | Transaction,
	input: { workspaceId: string; integrationId: string; actorIds: string[]; createdBy: string },
): Promise<void> {
	const ids = [...new Set(input.actorIds)]
	if (ids.length === 0) return
	// A moved workspace keeps its levels in grants, so a new key gets a grant and no old-table row.
	if (await isWorkspaceMoved(tx, input.workspaceId)) {
		await allowCredentialForAgents(tx, {
			workspaceId: input.workspaceId,
			integrationId: input.integrationId,
			agentIds: ids,
			setBy: input.createdBy,
			cause: 'A saved key or login was added for this agent',
		})
		return
	}
	await tx
		.insert(agentGrants)
		.values(
			ids.map((actorId) => ({
				workspaceId: input.workspaceId,
				integrationId: input.integrationId,
				actorId,
				access: KEYCHAIN_ACCESS,
				createdBy: input.createdBy,
			})),
		)
		.onConflictDoNothing({ target: [agentGrants.integrationId, agentGrants.actorId] })
	// A saved key is a way to send, so an agent that holds iCloud Read cannot be given one.
	await assertIcloudSendRule(tx, input.workspaceId, ids)
}

/**
 * What agents without an entry of their own get for action groups. An agent that takes an entry of
 * its own and sends no groups starts from these, so adding an exception for its level does not
 * silently drop the per-action levels it already had.
 */
async function defaultGroupLevels(
	tx: Database | Transaction,
	integrationId: string,
): Promise<GroupLevels | null> {
	const [row] = await tx
		.select({ levels: integrations.defaultGroupLevels })
		.from(integrations)
		.where(eq(integrations.id, integrationId))
		.limit(1)
	return row?.levels ?? null
}

/**
 * Makes the explicit grants on an integration equal `grants`: removes the rest, adds or
 * updates the listed. Returns the grants before and after, for the audit trail.
 */
export async function replaceAgentGrants(
	tx: Transaction,
	input: {
		workspaceId: string
		integrationId: string
		/** groupLevels left out keeps what the agent has saved; null clears it. */
		grants: { actorId: string; access: AgentGrantAccess; groupLevels?: GroupLevels | null }[]
		createdBy: string
	},
): Promise<{
	before: { actorId: string; access: AgentGrantAccess; groupLevels: GroupLevels | null }[]
	after: { actorId: string; access: AgentGrantAccess; groupLevels: GroupLevels | null }[]
}> {
	const before = await tx
		.select({
			actorId: agentGrants.actorId,
			access: agentGrants.access,
			groupLevels: agentGrants.groupLevels,
		})
		.from(agentGrants)
		.where(eq(agentGrants.integrationId, input.integrationId))
	const saved = new Map(before.map((g) => [g.actorId, g.groupLevels]))
	const fromDefault = await defaultGroupLevels(tx, input.integrationId)
	// Last write wins for a repeated agent.
	const byActor = new Map(input.grants.map((g) => [g.actorId, g]))
	const after = [...byActor].map(([actorId, g]) => ({
		actorId,
		access: g.access,
		// Left out: what the agent has saved, and for an agent with no entry yet, the default's.
		groupLevels:
			g.groupLevels === undefined
				? saved.has(actorId)
					? (saved.get(actorId) ?? null)
					: fromDefault
				: g.groupLevels,
	}))
	if (after.length === 0) {
		await tx.delete(agentGrants).where(eq(agentGrants.integrationId, input.integrationId))
		// Agents fall back to the default, which may be a way to send.
		await assertIcloudSendRule(
			tx,
			input.workspaceId,
			before.map((g) => g.actorId),
		)
		return { before, after }
	}
	await tx.delete(agentGrants).where(
		and(
			eq(agentGrants.integrationId, input.integrationId),
			notInArray(
				agentGrants.actorId,
				after.map((g) => g.actorId),
			),
		),
	)
	await tx
		.insert(agentGrants)
		.values(
			after.map((g) => ({
				workspaceId: input.workspaceId,
				integrationId: input.integrationId,
				actorId: g.actorId,
				access: g.access,
				groupLevels: g.groupLevels,
				createdBy: input.createdBy,
			})),
		)
		.onConflictDoUpdate({
			target: [agentGrants.integrationId, agentGrants.actorId],
			set: {
				access: sql`excluded.access`,
				groupLevels: sql`excluded.group_levels`,
				updatedAt: new Date(),
			},
		})
	// Throws, and so rolls the caller's transaction back, when an agent now holds iCloud Read and can send.
	await assertIcloudSendRule(tx, input.workspaceId, [
		...before.map((g) => g.actorId),
		...after.map((g) => g.actorId),
	])
	return { before, after }
}

/**
 * Sets one agent's grant. groupLevels left out keeps the groups already saved; null clears them.
 * Returns the previous access (null if it had no row).
 */
export async function upsertAgentGrant(
	tx: Transaction,
	input: {
		workspaceId: string
		integrationId: string
		actorId: string
		access: AgentGrantAccess
		groupLevels?: GroupLevels | null
		createdBy: string
	},
): Promise<AgentGrantAccess | null> {
	await assertOldTablesWritable(tx, input.workspaceId)
	const [existing] = await tx
		.select({ access: agentGrants.access, groupLevels: agentGrants.groupLevels })
		.from(agentGrants)
		.where(
			and(
				eq(agentGrants.integrationId, input.integrationId),
				eq(agentGrants.actorId, input.actorId),
			),
		)
		.for('update')
		.limit(1)
	// Left out: what the agent has saved, and for an agent with no entry yet, the default's.
	const groupLevels =
		input.groupLevels === undefined
			? existing
				? (existing.groupLevels ?? null)
				: await defaultGroupLevels(tx, input.integrationId)
			: input.groupLevels
	await tx
		.insert(agentGrants)
		.values({
			workspaceId: input.workspaceId,
			integrationId: input.integrationId,
			actorId: input.actorId,
			access: input.access,
			groupLevels,
			createdBy: input.createdBy,
		})
		.onConflictDoUpdate({
			target: [agentGrants.integrationId, agentGrants.actorId],
			set: { access: input.access, groupLevels, updatedAt: new Date() },
		})
	// Throws, and so rolls the caller's transaction back, when the agent now holds iCloud Read and can send.
	await assertIcloudSendRule(tx, input.workspaceId, [input.actorId])
	return existing?.access ?? null
}

/** Removes one agent's grant. Returns the access it had, or null if there was none. */
export async function removeAgentGrant(
	tx: Transaction,
	input: { integrationId: string; actorId: string },
): Promise<AgentGrantAccess | null> {
	const [removed] = await tx
		.delete(agentGrants)
		.where(
			and(
				eq(agentGrants.integrationId, input.integrationId),
				eq(agentGrants.actorId, input.actorId),
			),
		)
		.returning({ access: agentGrants.access })
	return removed?.access ?? null
}
