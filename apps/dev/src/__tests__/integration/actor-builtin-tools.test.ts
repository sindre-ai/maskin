import { actors, integrations, workspaceMembers } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { insertActor, insertAgentGrant, insertWorkspace } from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
import { createIntegrationApp, db, getTestActorId } from './global-setup'

const { default: actorsRoutes } = await import('../../routes/actors')

const ws = (workspaceId: string) => ({ 'X-Workspace-Id': workspaceId })

async function addMember(workspaceId: string, name: string, type: 'agent' | 'human' = 'agent') {
	const actor = await insertActor(db, { type, name })
	await db.insert(workspaceMembers).values({ workspaceId, actorId: actor.id, role: 'member' })
	return actor
}

const app = () => createIntegrationApp({ path: '/api/actors', module: actorsRoutes })

async function storedMetadata(actorId: string) {
	const [row] = await db
		.select({ metadata: actors.metadata })
		.from(actors)
		.where(eq(actors.id, actorId))
	return row.metadata ?? {}
}

const patch = (id: string, workspaceId: string, body: Record<string, unknown>) =>
	jsonRequest('PATCH', `/api/actors/${id}`, body, ws(workspaceId))

describe('Per-agent switches for web fetch, web search and the computer', () => {
	it('an agent with nothing saved has all three on, so the list is empty', async () => {
		const workspace = await insertWorkspace(db, getTestActorId())
		const agent = await addMember(workspace.id, 'Untouched')
		const res = await app().request(jsonGet(`/api/actors/${agent.id}`, ws(workspace.id)))
		expect(((await res.json()) as { builtin_tools_off: string[] }).builtin_tools_off).toEqual([])
	})

	it('saves the tools switched off, reads them on the detail and the list, and keeps other metadata', async () => {
		const workspace = await insertWorkspace(db, getTestActorId())
		const agent = await addMember(workspace.id, 'Switchable')
		await db
			.update(actors)
			.set({ metadata: { voice_enabled: true, tags: ['Eng'] } })
			.where(eq(actors.id, agent.id))

		const res = await app().request(
			patch(agent.id, workspace.id, { builtin_tools_off: ['computer', 'web_fetch', 'computer'] }),
		)
		expect(res.status).toBe(200)
		// Cleaned: no repeats, fixed order.
		expect(((await res.json()) as { builtin_tools_off: string[] }).builtin_tools_off).toEqual([
			'web_fetch',
			'computer',
		])
		expect(await storedMetadata(agent.id)).toEqual({
			voice_enabled: true,
			tags: ['Eng'],
			builtin_tools_off: ['web_fetch', 'computer'],
		})
		const list = await app().request(jsonGet('/api/actors', ws(workspace.id)))
		const rows = (await list.json()) as Array<{ id: string; builtin_tools_off: string[] }>
		expect(rows.find((r) => r.id === agent.id)?.builtin_tools_off).toEqual([
			'web_fetch',
			'computer',
		])
	})

	it('an empty list puts all three back on', async () => {
		const workspace = await insertWorkspace(db, getTestActorId())
		const agent = await addMember(workspace.id, 'Reversible')
		await app().request(patch(agent.id, workspace.id, { builtin_tools_off: ['web_search'] }))
		const res = await app().request(patch(agent.id, workspace.id, { builtin_tools_off: [] }))
		expect(res.status).toBe(200)
		expect(((await res.json()) as { builtin_tools_off: string[] }).builtin_tools_off).toEqual([])
	})

	it('refuses a name that is not one of the three, and a human target, writing nothing', async () => {
		const workspace = await insertWorkspace(db, getTestActorId())
		const agent = await addMember(workspace.id, 'Strict')
		const human = await addMember(workspace.id, 'Person', 'human')
		const bad = await app().request(patch(agent.id, workspace.id, { builtin_tools_off: ['bash'] }))
		expect(bad.status).toBe(400)
		const humanRes = await app().request(
			patch(human.id, workspace.id, { builtin_tools_off: ['computer'] }),
		)
		expect(humanRes.status).toBe(400)
		expect(await storedMetadata(agent.id)).not.toHaveProperty('builtin_tools_off')
		expect(await storedMetadata(human.id)).not.toHaveProperty('builtin_tools_off')
	})

	describe('with iCloud Read', () => {
		async function agentWithIcloudRead(name: string) {
			const owner = getTestActorId()
			const workspace = await insertWorkspace(db, owner)
			const agent = await addMember(workspace.id, name)
			const [icloud] = await db
				.insert(integrations)
				.values({
					workspaceId: workspace.id,
					provider: 'icloud',
					status: 'active',
					credentials: 'x',
					createdBy: owner,
				})
				.returning()
			await insertAgentGrant(db, {
				workspaceId: workspace.id,
				integrationId: icloud.id,
				actorId: agent.id,
				access: 'read',
				createdBy: owner,
			})
			return { workspace, agent }
		}

		it('refuses switching a tool on for an agent that holds Read, naming the switch', async () => {
			const { workspace, agent } = await agentWithIcloudRead('Reader')
			// Switching all three off is allowed.
			const off = await app().request(
				patch(agent.id, workspace.id, {
					builtin_tools_off: ['web_fetch', 'web_search', 'computer'],
				}),
			)
			expect(off.status).toBe(200)
			// Turning the computer back on is not.
			const on = await app().request(
				patch(agent.id, workspace.id, { builtin_tools_off: ['web_fetch', 'web_search'] }),
			)
			expect(on.status).toBe(400)
			expect(((await on.json()) as { error: { message: string } }).error.message).toMatch(
				/its computer \(switch it off on the agent\)/,
			)
			expect(await storedMetadata(agent.id)).toEqual({
				builtin_tools_off: ['web_fetch', 'web_search', 'computer'],
			})
		})

		it('the rule refuses Read for an agent that has a tool on, and allows it once all three are off', async () => {
			const owner = getTestActorId()
			const workspace = await insertWorkspace(db, owner)
			const agent = await addMember(workspace.id, 'Unready')
			const [icloud] = await db
				.insert(integrations)
				.values({
					workspaceId: workspace.id,
					provider: 'icloud',
					status: 'active',
					credentials: 'x',
					createdBy: owner,
				})
				.returning()
			const grant = {
				workspaceId: workspace.id,
				integrationId: icloud.id,
				actorId: agent.id,
				access: 'read' as const,
				createdBy: owner,
			}
			// The factory writes the grant row directly; the rule is what the grant routes call after it.
			await insertAgentGrant(db, grant)
			await expect(assertRule(workspace.id, agent.id)).rejects.toThrow(
				/web fetch \(switch it off on the agent\)/,
			)
			await db
				.update(actors)
				.set({ metadata: { builtin_tools_off: ['web_fetch', 'web_search', 'computer'] } })
				.where(eq(actors.id, agent.id))
			await expect(assertRule(workspace.id, agent.id)).resolves.toBeUndefined()
		})
	})
})

async function assertRule(workspaceId: string, agentId: string) {
	const { assertIcloudSendRule } = await import('../../lib/integrations/providers/icloud/send-rule')
	return assertIcloudSendRule(db, workspaceId, [agentId])
}
