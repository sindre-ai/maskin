import type { Database, Transaction } from '@maskin/db'
import {
	actors,
	agentChatGrants,
	capabilityGrants,
	integrations,
	workspaceMembers,
	workspaces,
} from '@maskin/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import {
	type AgentAccess,
	effectiveAccess,
	effectiveLevel,
	isKeychainMode,
	listAgentAccess,
} from '../integrations/agent-access'
import { effectiveGroupLevels, groupsOf } from '../integrations/tool-groups'
import { credentialCapability } from './credential-grants'
import {
	type GrantRung,
	type LegacyCapability,
	type LegacyLevelCell,
	type MigrationNames,
	type MigrationPlan,
	planGrantSeeds,
	rungForLevelAndRow,
} from './grant-migration'
import { type BuiltGrants, type LiftInput, buildGrantRows } from './grant-move-rows'
import { GATE_READS_GRANTS, GRANTS_MOVED_KEY } from './moved-marker'
import { groupTool, kindsForGroup } from './overview'
import { loadOldMandateRows } from './rows'
import type { MandateRowInput } from './types'

/**
 * The move of today's levels and rows into the grants table, one workspace at a time. Reading and
 * planning never write. The write (applyWorkspaceMove) runs only when a person starts it
 * (apps/dev/scripts/move-to-grants.ts); nothing runs it on deploy. Once a workspace has moved, its
 * old tables are read-only (assertOldTablesWritable) and the rows it moved stay as the record.
 *
 * The doors read the grants table for a workspace that has moved (readsGrants in moved-marker.ts),
 * so a cancel lowers a grant the next decision follows. The move is refused while GATE_READS_GRANTS
 * is off, so a workspace is never moved into grants nothing reads.
 */
export { GATE_READS_GRANTS }

export class MoveRefused extends Error {}

const RANK: Record<AgentAccess, number> = { none: 0, read: 1, draft: 2, read_write: 3 }

export interface MoveInput {
	cells: LegacyLevelCell[]
	rows: MandateRowInput[]
	lifts: LiftInput[]
	kinds: Map<string, readonly string[]>
	names: MigrationNames
}

const capKey = (c: { integrationId: string; groupKey: string }) =>
	`${c.integrationId}|${c.groupKey}`

/** Reads everything the move needs. Reads only. */
export async function loadMoveInput(
	db: Database | Transaction,
	workspaceId: string,
): Promise<MoveInput> {
	const agentRows = await db
		.select({ id: actors.id, name: actors.name })
		.from(actors)
		.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
		.where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(actors.type, 'agent')))
		.orderBy(actors.id)
	const integrationRows = (
		await db.select().from(integrations).where(eq(integrations.workspaceId, workspaceId))
	)
		// The same rows listAgentAccess lists: live, and not a saved sign-in app.
		.filter(
			(i) =>
				(i.status === 'active' || i.status === 'pending_undo') && i.providerMode !== 'oauth_app',
		)
		.sort((a, b) => a.id.localeCompare(b.id))
	const accessByAgent = new Map<string, Awaited<ReturnType<typeof listAgentAccess>>>()
	for (const a of agentRows) accessByAgent.set(a.id, await listAgentAccess(db, workspaceId, a.id))
	const mandateRows = await loadOldMandateRows(db, workspaceId)

	const cells: LegacyLevelCell[] = []
	const kinds = new Map<string, readonly string[]>()
	const capabilities = new Map<string, LegacyCapability[]>()
	const names: MigrationNames = {
		agents: Object.fromEntries(agentRows.map((a) => [a.id, a.name ?? a.id])),
		integrations: Object.fromEntries(
			integrationRows.map((i) => [i.id, i.displayName ?? i.provider]),
		),
	}

	for (const integ of integrationRows) {
		const groups = groupsOf(integ.provider)
		const keychain = isKeychainMode(integ.providerMode)
		const caps: LegacyCapability[] =
			groups.length === 0
				? [
						{
							integrationId: integ.id,
							provider: integ.provider,
							groupKey: '',
							// A saved key or login is its own capability: every key has the provider name
							// "custom", and one capability for all of them would join their access.
							kinds: keychain
								? [credentialCapability(integ.id)]
								: kindsForGroup(integ.provider, ''),
							draftPath: false,
						},
					]
				: groups.map((g) => ({
						integrationId: integ.id,
						provider: integ.provider,
						groupKey: g.key,
						kinds: kindsForGroup(integ.provider, g.key),
						draftPath: g.draft,
					}))
		capabilities.set(integ.id, caps)
		for (const cap of caps) kinds.set(capKey(cap), cap.kinds)

		// The integration default: what every agent without a row of its own follows.
		const savedDefault = effectiveAccess(integ, null)
		const defaultGroups =
			keychain || savedDefault === 'none'
				? {}
				: effectiveGroupLevels(integ.provider, integ.defaultGroupLevels)
		for (const cap of caps) {
			cells.push({
				agentId: null,
				capability: cap,
				level: effectiveLevel(
					{
						provider: integ.provider,
						keychain,
						saved: savedDefault,
						groups: defaultGroups,
						chatAllowed: false,
						inPilot: false,
					},
					cap.groupKey === '' ? null : groupTool(integ.provider, cap.groupKey),
				),
				sourceIds: [`integrations:${integ.id}`],
			})
		}
		for (const agent of agentRows) {
			const access = accessByAgent.get(agent.id)?.find((a) => a.integrationId === integ.id)
			for (const cap of caps) {
				const level: AgentAccess = access
					? effectiveLevel(
							{
								provider: access.provider,
								keychain: isKeychainMode(access.providerMode),
								saved: access.access,
								groups: access.groups,
								chatAllowed: false,
								inPilot: false,
							},
							cap.groupKey === '' ? null : groupTool(integ.provider, cap.groupKey),
						)
					: 'none'
				cells.push({
					agentId: agent.id,
					capability: cap,
					level,
					sourceIds:
						access?.source === 'grant'
							? [`agent_grants:${integ.id}:${agent.id}`]
							: [`integrations:${integ.id}`],
				})
			}
		}
	}

	// Allow for one chat. What each lifted, per capability, worked out with the same function the
	// gate uses, so the lift is exactly what the old Allow opened (and no more).
	const chatRows = await db
		.select()
		.from(agentChatGrants)
		.where(eq(agentChatGrants.workspaceId, workspaceId))
	const lifts: LiftInput[] = []
	for (const chat of chatRows) {
		const access = accessByAgent
			.get(chat.actorId)
			?.find((a) => a.integrationId === chat.integrationId)
		const caps = capabilities.get(chat.integrationId)
		if (!access || !caps) continue
		const keychain = isKeychainMode(access.providerMode)
		const targets: LiftInput['targets'] = []
		// What the old Allow lifted, per group, with the same function the gate uses.
		const lifted = new Map<string, GrantRung>()
		for (const cap of caps) {
			const tool = cap.groupKey === '' ? null : groupTool(access.provider, cap.groupKey)
			const base = {
				provider: access.provider,
				keychain,
				saved: access.access,
				groups: access.groups,
				inPilot: false,
			}
			const before = effectiveLevel({ ...base, chatAllowed: false }, tool)
			const after = effectiveLevel({ ...base, chatAllowed: true }, tool)
			if (RANK[after] <= RANK[before]) continue
			lifted.set(capKey(cap), rungForLevelAndRow(after, null, cap).rung)
		}
		for (const cap of caps) {
			const rung = lifted.get(capKey(cap))
			if (!rung) continue
			for (const kind of cap.kinds) {
				// A grant is per agent and kind, in every integration. If any group on this kind (in this
				// integration or another) was not lifted, a lift stored here would raise it too.
				const sharedWithUnlifted = [...capabilities.values()].some((list) =>
					list.some(
						(other) =>
							capKey(other) !== capKey(cap) &&
							other.kinds.includes(kind) &&
							!(other.integrationId === chat.integrationId && lifted.has(capKey(other))),
					),
				)
				targets.push({ capability: kind, rung, sharedWithUnlifted })
			}
		}
		lifts.push({
			sourceId: `agent_chat_grants:${chat.id}`,
			agentId: chat.actorId,
			conversationId: chat.conversationId,
			expiresAt: chat.expiresAt,
			targets,
		})
	}
	return { cells, rows: mandateRows, lifts, kinds, names }
}

export interface MovePlanned {
	input: MoveInput
	plan: MigrationPlan
	built: BuiltGrants
}

/** The plan for one workspace: what every old level and row becomes. Reads only. */
export async function planWorkspaceMove(
	db: Database | Transaction,
	workspaceId: string,
	now: Date = new Date(),
): Promise<MovePlanned> {
	const input = await loadMoveInput(db, workspaceId)
	const plan = planGrantSeeds({ cells: input.cells, rows: input.rows })
	const built = buildGrantRows({
		plan,
		rows: input.rows,
		lifts: input.lifts,
		kindsOf: (cap) => input.kinds.get(capKey(cap)) ?? [],
		now,
	})
	return { input, plan, built }
}

export interface MoveResult {
	status: 'moved' | 'already_moved'
	written: number
}

/**
 * Writes the plan and marks the workspace moved, all in one transaction. Refuses a workspace that
 * has moved or already has grants: the table must be empty, so the move never mixes with rows a
 * person wrote. The workspace row is locked while it runs, and the plan is read again inside the
 * lock, so a rule changed a moment before is in it.
 */
export async function applyWorkspaceMove(
	db: Database,
	p: {
		workspaceId: string
		now?: Date
		/** Tests only: stands in for GATE_READS_GRANTS, to show the move is refused while it is off. */
		gateReadsGrants?: boolean
	},
): Promise<MoveResult> {
	if (!(p.gateReadsGrants ?? GATE_READS_GRANTS)) {
		throw new MoveRefused(
			'The gate does not read grants, so a moved workspace would stop tightening after a cancel. Nothing was moved.',
		)
	}
	const now = p.now ?? new Date()
	return db.transaction(async (tx) => {
		const [ws] = await tx
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, p.workspaceId))
			.for('update')
		if (!ws) throw new MoveRefused('No such workspace')
		const settings = (ws.settings ?? {}) as Record<string, unknown>
		if (typeof settings[GRANTS_MOVED_KEY] === 'string')
			return { status: 'already_moved', written: 0 }
		const [existing] = await tx
			.select({ n: sql<number>`count(*)::int` })
			.from(capabilityGrants)
			.where(eq(capabilityGrants.workspaceId, p.workspaceId))
		if ((existing?.n ?? 0) > 0) {
			throw new MoveRefused(
				'The grants table already has rows for this workspace; nothing was moved',
			)
		}
		const { built } = await planWorkspaceMove(tx, p.workspaceId, now)
		if (built.grants.length > 0) {
			await tx.insert(capabilityGrants).values(
				built.grants.map((g) => ({
					...(g.id ? { id: g.id } : {}),
					workspaceId: p.workspaceId,
					agentId: g.agentId,
					capability: g.capability,
					rung: g.rung,
					narrows: g.narrows,
					audience: g.audience,
					initiator: g.initiator,
					maxAmount: g.maxAmount === null ? null : String(g.maxAmount),
					maxPerDay: g.maxPerDay,
					holdUntilDigest: g.holdUntilDigest,
					actionTypes: g.actionTypes,
					source: g.source,
					setBy: null,
					cause: `Moved from ${g.origin.join(', ')}`.slice(0, 500),
					setAt: now,
					conversationId: g.conversationId,
					expiresAt: g.expiresAt,
				})),
			)
		}
		await tx
			.update(workspaces)
			.set({ settings: { ...settings, [GRANTS_MOVED_KEY]: now.toISOString() } })
			.where(eq(workspaces.id, p.workspaceId))
		return { status: 'moved', written: built.grants.length }
	})
}
