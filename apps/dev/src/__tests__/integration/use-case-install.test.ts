import { randomUUID } from 'node:crypto'
import { EXAMPLE_USE_CASE, type UseCase, readInstalledUseCases } from '@mandat/api'
import {
	actors,
	agentSkills,
	capabilityGrants,
	workspaceMembers,
	workspaceSkills,
} from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import {
	UseCaseError,
	installUseCaseOnAgent,
	removeUseCaseFromAgent,
} from '../../services/use-case-install'
import { insertActor, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

async function setup() {
	const ws = await insertWorkspace(db, getTestActorId())
	const agent = await insertActor(db, { type: 'agent' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: ws.id, actorId: agent.id, role: 'member' })
	const skillId = randomUUID()
	await db.insert(workspaceSkills).values({
		id: skillId,
		workspaceId: ws.id,
		name: EXAMPLE_USE_CASE.skillName,
		description: 'playbook',
		content: 'playbook',
		storageKey: `skills/${skillId}`,
		sizeBytes: 1,
		createdBy: getTestActorId(),
	})
	return { ws, agent, skillId }
}

const grantsOf = (workspaceId: string, agentId: string) =>
	db
		.select()
		.from(capabilityGrants)
		.where(
			and(eq(capabilityGrants.workspaceId, workspaceId), eq(capabilityGrants.agentId, agentId)),
		)

const metadataOf = async (agentId: string) =>
	(await db.select({ m: actors.metadata }).from(actors).where(eq(actors.id, agentId)))[0]?.m

const capped: UseCase = {
	...EXAMPLE_USE_CASE,
	key: 'capped',
	grants: [
		{ capability: 'status_change', rung: 'ask' },
		{ capability: 'email', rung: 'check_then_do', audience: 'existing_thread', maxPerDay: 4 },
	],
}

describe('installing a use case', () => {
	it('installs all four parts together: skill link, grants with caps, checklist, done-when lines', async () => {
		const { ws, agent, skillId } = await setup()
		await db.transaction((tx) =>
			installUseCaseOnAgent(tx, {
				workspaceId: ws.id,
				agentId: agent.id,
				useCase: capped,
				installedBy: getTestActorId(),
			}),
		)

		const grants = await grantsOf(ws.id, agent.id)
		expect(grants).toHaveLength(2)
		expect(grants.find((g) => !g.narrows)).toMatchObject({
			capability: 'status_change',
			rung: 'ask',
			cause: 'use_case:capped',
			setBy: getTestActorId(),
		})
		expect(grants.find((g) => g.narrows)).toMatchObject({
			capability: 'email',
			rung: 'check_then_do',
			audience: 'existing_thread',
			maxPerDay: 4,
		})

		const attached = await db.select().from(agentSkills).where(eq(agentSkills.actorId, agent.id))
		expect(attached.map((a) => a.workspaceSkillId)).toEqual([skillId])

		const [installed] = readInstalledUseCases(await metadataOf(agent.id))
		expect(installed?.checklist).toEqual(EXAMPLE_USE_CASE.checklist)
		expect(installed?.doneWhen).toEqual(EXAMPLE_USE_CASE.doneWhen)
	})

	it('installs nothing when the playbook skill is not in the workspace', async () => {
		const { ws, agent } = await setup()
		await expect(
			db.transaction((tx) =>
				installUseCaseOnAgent(tx, {
					workspaceId: ws.id,
					agentId: agent.id,
					useCase: { ...capped, skillName: 'no-such-skill' },
					installedBy: null,
				}),
			),
		).rejects.toBeInstanceOf(UseCaseError)
		expect(await grantsOf(ws.id, agent.id)).toHaveLength(0)
		expect(readInstalledUseCases(await metadataOf(agent.id))).toEqual([])
	})

	it('removing it puts the earlier rung back and deletes the grants it added', async () => {
		const { ws, agent } = await setup()
		await db.insert(capabilityGrants).values({
			workspaceId: ws.id,
			agentId: agent.id,
			capability: 'status_change',
			rung: 'do',
			source: 'person',
			cause: 'by hand',
		})
		await db.transaction(async (tx) => {
			await installUseCaseOnAgent(tx, {
				workspaceId: ws.id,
				agentId: agent.id,
				useCase: capped,
				installedBy: null,
			})
		})
		expect((await grantsOf(ws.id, agent.id)).find((g) => !g.narrows)?.rung).toBe('ask')

		const result = await db.transaction((tx) =>
			removeUseCaseFromAgent(tx, { workspaceId: ws.id, agentId: agent.id, key: 'capped' }),
		)
		expect(result).toMatchObject({ restored: 1, removed: 1, kept: 0, skillDetached: true })
		const after = await grantsOf(ws.id, agent.id)
		expect(after).toHaveLength(1)
		expect(after[0]).toMatchObject({ rung: 'do', source: 'person', cause: 'by hand' })
		expect(readInstalledUseCases(await metadataOf(agent.id))).toEqual([])
		expect(
			await db.select().from(agentSkills).where(eq(agentSkills.actorId, agent.id)),
		).toHaveLength(0)
	})

	it('leaves a grant a person changed after the install, and a skill the agent already had', async () => {
		const { ws, agent, skillId } = await setup()
		await db.insert(agentSkills).values({ actorId: agent.id, workspaceSkillId: skillId })
		await db.transaction((tx) =>
			installUseCaseOnAgent(tx, {
				workspaceId: ws.id,
				agentId: agent.id,
				useCase: EXAMPLE_USE_CASE,
				installedBy: null,
			}),
		)
		await db
			.update(capabilityGrants)
			.set({ rung: 'read', source: 'person', cause: null })
			.where(eq(capabilityGrants.agentId, agent.id))

		const result = await db.transaction((tx) =>
			removeUseCaseFromAgent(tx, {
				workspaceId: ws.id,
				agentId: agent.id,
				key: EXAMPLE_USE_CASE.key,
			}),
		)
		expect(result).toMatchObject({ kept: 1, restored: 0, removed: 0, skillDetached: false })
		expect((await grantsOf(ws.id, agent.id))[0]?.rung).toBe('read')
		expect(
			await db.select().from(agentSkills).where(eq(agentSkills.actorId, agent.id)),
		).toHaveLength(1)
	})

	it('installing twice replaces, and remembers what the agent had before the first install', async () => {
		const { ws, agent } = await setup()
		await db.insert(capabilityGrants).values({
			workspaceId: ws.id,
			agentId: agent.id,
			capability: 'status_change',
			rung: 'do',
			source: 'person',
		})
		for (let i = 0; i < 2; i++) {
			await db.transaction((tx) =>
				installUseCaseOnAgent(tx, {
					workspaceId: ws.id,
					agentId: agent.id,
					useCase: EXAMPLE_USE_CASE,
					installedBy: null,
				}),
			)
		}
		await db.transaction((tx) =>
			removeUseCaseFromAgent(tx, {
				workspaceId: ws.id,
				agentId: agent.id,
				key: EXAMPLE_USE_CASE.key,
			}),
		)
		expect((await grantsOf(ws.id, agent.id))[0]?.rung).toBe('do')
	})

	it('refuses to remove a use case that is not installed', async () => {
		const { ws, agent } = await setup()
		await expect(
			db.transaction((tx) =>
				removeUseCaseFromAgent(tx, { workspaceId: ws.id, agentId: agent.id, key: 'nope' }),
			),
		).rejects.toMatchObject({ code: 'not_installed' })
	})
})
