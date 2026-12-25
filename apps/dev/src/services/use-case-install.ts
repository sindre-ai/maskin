import {
	type InstalledUseCase,
	type PreviousGrant,
	type UseCase,
	grantNarrows,
	readInstalledUseCases,
	useCaseCause,
} from '@mandat/api'
import type { Transaction } from '@maskin/db'
import { actors, agentSkills, capabilityGrants, workspaceSkills } from '@maskin/db/schema'
import { and, eq, isNull } from 'drizzle-orm'

/**
 * Installs a use case on one agent, and takes it off again, inside the caller's transaction. The
 * four parts go together or not at all: the playbook skill is attached (linked, never copied), the
 * grants are written with their caps, and the checklist and done-when lines are kept on the agent
 * for the start of its next session. What each grant replaced is kept too, so removing the use
 * case puts the earlier rungs back.
 *
 * It writes grant rows only. A floor lives in the host's decision and is not a row, so installing
 * can neither raise nor lift one. A person starts it (the route refuses an agent), so an agent can
 * never widen itself with a use case.
 */

export class UseCaseError extends Error {
	constructor(
		readonly code: 'skill_missing' | 'agent_missing' | 'not_installed',
		message: string,
	) {
		super(message)
		this.name = 'UseCaseError'
	}
}

/** The row a grant occupies: one per agent, capability, scope and kind (own or exception). */
function slotWhere(
	workspaceId: string,
	agentId: string,
	g: {
		capability: string
		narrows: boolean
		audience?: string | null
		initiator?: string | null
	},
) {
	return and(
		eq(capabilityGrants.workspaceId, workspaceId),
		eq(capabilityGrants.agentId, agentId),
		eq(capabilityGrants.capability, g.capability),
		eq(capabilityGrants.narrows, g.narrows),
		g.audience
			? eq(capabilityGrants.audience, g.audience as never)
			: isNull(capabilityGrants.audience),
		g.initiator
			? eq(capabilityGrants.initiator, g.initiator as never)
			: isNull(capabilityGrants.initiator),
	)
}

export async function installUseCaseOnAgent(
	tx: Transaction,
	params: { workspaceId: string; agentId: string; useCase: UseCase; installedBy: string | null },
): Promise<InstalledUseCase> {
	const { workspaceId, agentId, useCase, installedBy } = params

	const [agent] = await tx
		.select({ id: actors.id, metadata: actors.metadata })
		.from(actors)
		.where(eq(actors.id, agentId))
		.for('update')
	if (!agent) throw new UseCaseError('agent_missing', 'The agent was not found.')

	const [skill] = await tx
		.select({ id: workspaceSkills.id })
		.from(workspaceSkills)
		.where(
			and(
				eq(workspaceSkills.workspaceId, workspaceId),
				eq(workspaceSkills.name, useCase.skillName),
			),
		)
		.limit(1)
	if (!skill) {
		throw new UseCaseError(
			'skill_missing',
			`The playbook skill "${useCase.skillName}" is not in this workspace.`,
		)
	}

	// Installing again replaces: take the old install off first so "previous" always means what the
	// agent had before this use case, never what an earlier copy of it wrote.
	const earlier = readInstalledUseCases(agent.metadata).find((u) => u.key === useCase.key)
	if (earlier) await removeUseCaseFromAgent(tx, { workspaceId, agentId, key: useCase.key })

	const attached = await tx
		.insert(agentSkills)
		.values({ actorId: agentId, workspaceSkillId: skill.id })
		.onConflictDoNothing()
		.returning({ id: agentSkills.workspaceSkillId })
	const skillAttached = attached.length > 0

	const cause = useCaseCause(useCase.key)
	const installedGrants: InstalledUseCase['grants'] = []
	for (const g of useCase.grants) {
		const narrows = grantNarrows(g)
		const [existing] = await tx
			.select()
			.from(capabilityGrants)
			.where(slotWhere(workspaceId, agentId, { ...g, narrows }))
			.for('update')
		const previous: PreviousGrant | null = existing
			? {
					rung: existing.rung,
					maxAmount: existing.maxAmount === null ? null : Number(existing.maxAmount),
					maxPerDay: existing.maxPerDay,
					source: existing.source,
					cause: existing.cause,
				}
			: null
		const values = {
			rung: g.rung,
			maxAmount: g.maxAmount == null ? null : String(g.maxAmount),
			maxPerDay: g.maxPerDay ?? null,
			source: 'starting' as const,
			setBy: installedBy,
			cause,
			setAt: new Date(),
		}
		if (existing) {
			await tx.update(capabilityGrants).set(values).where(eq(capabilityGrants.id, existing.id))
		} else {
			await tx.insert(capabilityGrants).values({
				workspaceId,
				agentId,
				capability: g.capability,
				narrows,
				audience: g.audience ?? null,
				initiator: g.initiator ?? null,
				...values,
			})
		}
		installedGrants.push({
			capability: g.capability,
			audience: g.audience ?? null,
			initiator: g.initiator ?? null,
			narrows,
			previous,
		})
	}

	const installed: InstalledUseCase = {
		key: useCase.key,
		name: useCase.name,
		installedAt: new Date().toISOString(),
		installedBy,
		skillId: skill.id,
		skillAttached,
		checklist: useCase.checklist,
		doneWhen: useCase.doneWhen,
		grants: installedGrants,
	}
	await writeInstalled(tx, agentId, agent.metadata, (all) => ({ ...all, [useCase.key]: installed }))
	return installed
}

/** What taking a use case off an agent did to each of its grants. */
export interface RemoveResult {
	restored: number
	removed: number
	/** Grants a person changed after the install: left as they are. */
	kept: number
	skillDetached: boolean
}

export async function removeUseCaseFromAgent(
	tx: Transaction,
	params: { workspaceId: string; agentId: string; key: string },
): Promise<RemoveResult> {
	const { workspaceId, agentId, key } = params
	const [agent] = await tx
		.select({ id: actors.id, metadata: actors.metadata })
		.from(actors)
		.where(eq(actors.id, agentId))
		.for('update')
	if (!agent) throw new UseCaseError('agent_missing', 'The agent was not found.')
	const installed = readInstalledUseCases(agent.metadata).find((u) => u.key === key)
	if (!installed) throw new UseCaseError('not_installed', 'That use case is not installed.')

	const cause = useCaseCause(key)
	const result: RemoveResult = { restored: 0, removed: 0, kept: 0, skillDetached: false }
	for (const g of installed.grants) {
		const [row] = await tx
			.select()
			.from(capabilityGrants)
			.where(slotWhere(workspaceId, agentId, g))
			.for('update')
		// A person changed it since: their answer stands, the use case does not undo it.
		if (!row || row.cause !== cause) {
			result.kept++
			continue
		}
		if (g.previous) {
			await tx
				.update(capabilityGrants)
				.set({
					rung: g.previous.rung,
					maxAmount: g.previous.maxAmount === null ? null : String(g.previous.maxAmount),
					maxPerDay: g.previous.maxPerDay,
					source: g.previous.source as 'starting' | 'person' | 'earned' | 'system',
					cause: g.previous.cause,
					setAt: new Date(),
				})
				.where(eq(capabilityGrants.id, row.id))
			result.restored++
		} else {
			await tx.delete(capabilityGrants).where(eq(capabilityGrants.id, row.id))
			result.removed++
		}
	}

	if (installed.skillAttached && installed.skillId) {
		await tx
			.delete(agentSkills)
			.where(
				and(eq(agentSkills.actorId, agentId), eq(agentSkills.workspaceSkillId, installed.skillId)),
			)
		result.skillDetached = true
	}

	await writeInstalled(tx, agentId, agent.metadata, (all) => {
		const { [key]: _gone, ...rest } = all
		return rest
	})
	return result
}

async function writeInstalled(
	tx: Transaction,
	agentId: string,
	metadata: unknown,
	change: (all: Record<string, unknown>) => Record<string, unknown>,
) {
	const meta =
		metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)
			? (metadata as Record<string, unknown>)
			: {}
	const current =
		meta.use_cases !== null && typeof meta.use_cases === 'object' && !Array.isArray(meta.use_cases)
			? (meta.use_cases as Record<string, unknown>)
			: {}
	const next = change(current)
	const { use_cases: _old, ...rest } = meta
	await tx
		.update(actors)
		.set({ metadata: Object.keys(next).length > 0 ? { ...rest, use_cases: next } : rest })
		.where(eq(actors.id, agentId))
}
