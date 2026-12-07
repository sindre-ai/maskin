import type { SessionActiveRow } from '@maskin/shared'
import { insertActor, insertSession, insertWorkspace } from '../factories'
import { jsonGet } from '../helpers'
import { createIntegrationApp, db, getTestActorId } from './global-setup'

const { default: sessionsRoutes } = await import('../../routes/sessions')

describe('GET /api/sessions/active (Integration)', () => {
	let workspaceId: string
	let ownerId: string
	let agent: string

	beforeEach(async () => {
		ownerId = getTestActorId()
		workspaceId = (await insertWorkspace(db, ownerId)).id
		agent = (await insertActor(db, { type: 'agent' })).id
	})

	async function getActive(ws: string) {
		const app = createIntegrationApp({ path: '/api/sessions', module: sessionsRoutes })
		const res = await app.request(jsonGet('/api/sessions/active', { 'x-workspace-id': ws }))
		expect(res.status).toBe(200)
		return (await res.json()) as SessionActiveRow[]
	}

	it('returns only sessions that are still doing work, newest first', async () => {
		const now = Date.now()
		const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000)
		const queued = await insertSession(db, workspaceId, agent, ownerId, {
			status: 'queued',
			createdAt: at(5),
		})
		const running = await insertSession(db, workspaceId, agent, ownerId, {
			status: 'running',
			createdAt: at(1),
			currentActivity: 'Reading the spec',
		})
		await insertSession(db, workspaceId, agent, ownerId, { status: 'completed', createdAt: at(2) })
		await insertSession(db, workspaceId, agent, ownerId, { status: 'failed', createdAt: at(3) })
		await insertSession(db, workspaceId, agent, ownerId, { status: 'paused', createdAt: at(4) })

		const rows = await getActive(workspaceId)

		expect(rows.map((r) => r.id)).toEqual([running.id, queued.id])
		expect(rows[0]).toMatchObject({
			actorId: agent,
			status: 'running',
			currentActivity: 'Reading the spec',
		})
		expect(rows[1].currentActivity).toBeNull()
	})

	it('counts every state of the active set and nothing else', async () => {
		for (const status of ['pending', 'queued', 'starting', 'running', 'snapshotting']) {
			await insertSession(db, workspaceId, agent, ownerId, { status })
		}
		for (const status of ['completed', 'failed', 'timeout', 'paused', 'waiting_for_input']) {
			await insertSession(db, workspaceId, agent, ownerId, { status })
		}

		const rows = await getActive(workspaceId)

		expect(rows.map((r) => r.status).sort()).toEqual([
			'pending',
			'queued',
			'running',
			'snapshotting',
			'starting',
		])
	})

	it('is scoped to the workspace in the header', async () => {
		const other = (await insertWorkspace(db, ownerId)).id
		await insertSession(db, other, agent, ownerId, { status: 'running' })
		const mine = await insertSession(db, workspaceId, agent, ownerId, { status: 'running' })

		const rows = await getActive(workspaceId)

		expect(rows.map((r) => r.id)).toEqual([mine.id])
	})

	it('returns an empty list, not an error, when nothing is active', async () => {
		await insertSession(db, workspaceId, agent, ownerId, { status: 'completed' })

		expect(await getActive(workspaceId)).toEqual([])
	})
})
