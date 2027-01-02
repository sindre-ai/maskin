import { actors, workspaceMembers } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { eq } from 'drizzle-orm'
import { insertActor, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { createIntegrationApp, db, getTestActorId, setTestAgentStorage } from './global-setup'

const { default: actorsRoutes } = await import('../../routes/actors')
const { AgentStorageManager } = await import('../../services/agent-storage')

/**
 * Bet: Database-level tenant isolation. An agent can be a member of several workspaces. On the
 * runtime login (INTEGRATION_RUNTIME_LOGIN=1, which CI sets) the request transaction sees only the
 * current workspace's membership rows, so a delete that ran there left the other memberships in
 * place and the foreign key from workspace_members to actors rejected the actor delete. The route
 * now runs its delete transaction on the owner connection. Against real Postgres because the
 * failure is a constraint plus row security, which a mocked DB cannot show.
 */

const emptyStorage: StorageProvider = {
	async put() {},
	async get() {
		throw new Error('not found')
	},
	async list() {
		return []
	},
	async listWithMetadata() {
		return []
	},
	async delete() {},
	async exists() {
		return false
	},
	async ensureBucket() {},
}

describe('Agent delete — agent in two workspaces', () => {
	let workspaceA: string
	let workspaceB: string
	let agentId: string

	beforeEach(async () => {
		setTestAgentStorage(new AgentStorageManager(emptyStorage, db))
		const humanId = getTestActorId()
		workspaceA = (await insertWorkspace(db, humanId)).id
		workspaceB = (await insertWorkspace(db, humanId)).id
		agentId = (await insertActor(db, { type: 'agent', name: 'Two Workspaces' })).id
		await db.insert(workspaceMembers).values([
			{ workspaceId: workspaceA, actorId: agentId, role: 'member' },
			{ workspaceId: workspaceB, actorId: agentId, role: 'member' },
		])
	})

	afterAll(() => {
		setTestAgentStorage(undefined)
	})

	it('deletes the agent and its memberships in both workspaces', async () => {
		const app = createIntegrationApp({ path: '/api/actors', module: actorsRoutes })

		const res = await app.request(
			jsonRequest('DELETE', `/api/actors/${agentId}`, undefined, { 'x-workspace-id': workspaceA }),
		)

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ deleted: true })
		expect(await db.select().from(actors).where(eq(actors.id, agentId))).toHaveLength(0)
		expect(
			await db.select().from(workspaceMembers).where(eq(workspaceMembers.actorId, agentId)),
		).toHaveLength(0)
	})
})
