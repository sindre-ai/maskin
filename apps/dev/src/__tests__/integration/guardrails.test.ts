import { agentGrants, integrations, workspaceMembers, workspaces } from '@maskin/db/schema'
import { DEFAULT_DAILY_BUDGET_PERCENT, type Guardrails } from '@maskin/shared'
import { eq } from 'drizzle-orm'
import { encrypt } from '../../lib/crypto'
import { insertActor, insertWorkspace } from '../factories'
import { jsonGet } from '../helpers'
import { createIntegrationApp, db, getTestActorId } from './global-setup'

const { default: guardrailsRoutes } = await import('../../routes/guardrails')

const app = () =>
	createIntegrationApp({ path: '/api/guardrails', module: guardrailsRoutes as never })

async function read(workspaceId: string) {
	const res = await app().request(jsonGet('/api/guardrails', { 'X-Workspace-Id': workspaceId }))
	expect(res.status).toBe(200)
	return (await res.json()) as Guardrails
}

async function addAgent(workspaceId: string, name: string) {
	const agent = await insertActor(db, { type: 'agent', name })
	await db.insert(workspaceMembers).values({ workspaceId, actorId: agent.id, role: 'member' })
	return agent
}

async function addIntegration(workspaceId: string, provider: string) {
	const [row] = await db
		.insert(integrations)
		.values({
			workspaceId,
			provider,
			status: 'active',
			credentials: encrypt(JSON.stringify({ accessToken: 'fake-token-0123456789' })),
			createdBy: getTestActorId(),
		})
		.returning()
	if (!row) throw new Error('failed to seed integration')
	return row
}

describe('GET /api/guardrails — real Postgres', () => {
	it('reads no daily target and an agent with no access', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		await addAgent(ws.id, 'Quiet agent')

		const body = await read(ws.id)
		expect(body.workspace.daily_budget).toBeNull()
		expect(body.workspace.daily_budget_enforced).toBe(false)
		expect(body.agents).toHaveLength(1)
		expect(body.agents[0]).toMatchObject({
			name: 'Quiet agent',
			access: { read_write: 0, draft: 0, read: 0, none: 0, credentials: 0 },
		})
	})

	it('carries no send settings: the level is the only thing that decides sending', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		await addAgent(ws.id, 'Sender')

		const body = await read(ws.id)
		expect(body.workspace).not.toHaveProperty('send_defaults')
		expect(body.agents[0]).not.toHaveProperty('send')
	})

	it('counts integrations per access level and says the daily target is not enforced', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await addAgent(ws.id, 'Worker')
		await db
			.update(workspaces)
			.set({
				settings: {
					daily_budget: {
						unit: 'percent',
						amount: 12.5,
						stop_share: 90,
						timezone: 'Europe/Copenhagen',
					},
				},
			})
			.where(eq(workspaces.id, ws.id))
		const writes = await addIntegration(ws.id, 'linear')
		const reads = await addIntegration(ws.id, 'notion')
		const blocked = await addIntegration(ws.id, 'attio')
		const drafts = await addIntegration(ws.id, 'gmail')
		await db.insert(agentGrants).values([
			{ workspaceId: ws.id, integrationId: writes.id, actorId: agent.id, access: 'read_write' },
			{ workspaceId: ws.id, integrationId: reads.id, actorId: agent.id, access: 'read' },
			{ workspaceId: ws.id, integrationId: blocked.id, actorId: agent.id, access: 'none' },
			{ workspaceId: ws.id, integrationId: drafts.id, actorId: agent.id, access: 'draft' },
		])

		const body = await read(ws.id)
		expect(body.workspace.daily_budget).toEqual({
			unit: 'percent',
			amount: 12.5,
			stop_share: 90,
			timezone: 'Europe/Copenhagen',
		})
		expect(body.workspace.daily_budget_enforced).toBe(false)
		expect(body.agents[0]?.access).toEqual({
			read_write: 1,
			draft: 1,
			read: 1,
			none: 1,
			credentials: 0,
		})
	})

	it('shows a target saved in tokens as a percent instead of dropping it', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		await db
			.update(workspaces)
			.set({
				settings: {
					daily_budget: {
						unit: 'tokens',
						amount: 5_000_000,
						stop_share: 90,
						timezone: 'Europe/Copenhagen',
					},
				},
			})
			.where(eq(workspaces.id, ws.id))

		const body = await read(ws.id)
		expect(body.workspace.daily_budget).toEqual({
			unit: 'percent',
			amount: DEFAULT_DAILY_BUDGET_PERCENT,
			stop_share: 90,
			timezone: 'Europe/Copenhagen',
		})
	})

	it('lists only the agents of the workspace asked about', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const otherWs = await insertWorkspace(db, getTestActorId())
		await addAgent(ws.id, 'Here')
		await addAgent(otherWs.id, 'Elsewhere')

		const body = await read(ws.id)
		expect(body.agents.map((a) => a.name)).toEqual(['Here'])
	})
})
