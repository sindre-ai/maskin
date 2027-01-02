import { objects } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import {
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertSession,
	insertWorkspace,
} from '../factories'
import { jsonGet } from '../helpers'
import { createIntegrationApp, db, getTestActorId } from './global-setup'

const { default: objectsRoutes } = await import('../../routes/objects')

function createApp() {
	return createIntegrationApp({ path: '/api/objects', module: objectsRoutes })
}

async function listLastSessionStates(workspaceId: string) {
	const res = await createApp().request(
		jsonGet('/api/objects?type=task', { 'x-workspace-id': workspaceId }),
	)
	expect(res.status).toBe(200)
	const rows = (await res.json()) as Array<{ id: string; last_session_state: string | null }>
	return new Map(rows.map((row) => [row.id, row.last_session_state]))
}

describe('GET /api/objects last_session_state', () => {
	let workspaceId: string
	let agentId: string

	beforeEach(async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		workspaceId = ws.id
		agentId = (await insertActor(db, { type: 'agent' })).id
	})

	const insertTask = (status: string, ownerId = getTestActorId(), ws = workspaceId) =>
		insertObject(db, ws, ownerId, { type: 'task', status })

	it('carries the status of the newest session of a claimed task', async () => {
		const task = await insertTask('in_progress')
		await insertSession(db, workspaceId, agentId, getTestActorId(), {
			status: 'completed',
			initiatedFromObjectId: task.id,
			createdAt: new Date('2026-01-01T00:00:00Z'),
		})
		await insertSession(db, workspaceId, agentId, getTestActorId(), {
			status: 'failed',
			initiatedFromObjectId: task.id,
			createdAt: new Date('2026-02-01T00:00:00Z'),
		})

		expect((await listLastSessionStates(workspaceId)).get(task.id)).toBe('failed')
	})

	it('reads in review like in progress, and gives a claimed task with no session null', async () => {
		const reviewed = await insertTask('in_review')
		const silent = await insertTask('in_progress')
		await insertSession(db, workspaceId, agentId, getTestActorId(), {
			status: 'timeout',
			initiatedFromObjectId: reviewed.id,
		})

		const states = await listLastSessionStates(workspaceId)
		expect(states.get(reviewed.id)).toBe('timeout')
		expect(states.get(silent.id)).toBeNull()
	})

	it('gives a task that is not claimed null, even with a failed session', async () => {
		const todo = await insertTask('todo')
		await insertSession(db, workspaceId, agentId, getTestActorId(), {
			status: 'failed',
			initiatedFromObjectId: todo.id,
		})

		expect((await listLastSessionStates(workspaceId)).get(todo.id)).toBeNull()
	})

	it('gives a task with a live session null', async () => {
		const task = await insertTask('in_progress')
		await insertSession(db, workspaceId, agentId, getTestActorId(), {
			status: 'failed',
			initiatedFromObjectId: task.id,
			createdAt: new Date('2026-01-01T00:00:00Z'),
		})
		const live = await insertSession(db, workspaceId, agentId, getTestActorId(), {
			status: 'running',
			initiatedFromObjectId: task.id,
			createdAt: new Date('2026-02-01T00:00:00Z'),
		})
		await db.update(objects).set({ activeSessionId: live.id }).where(eq(objects.id, task.id))

		expect((await listLastSessionStates(workspaceId)).get(task.id)).toBeNull()
	})

	it('ignores a session from another workspace', async () => {
		const task = await insertTask('in_progress')
		const other = await insertWorkspace(db, getTestActorId())
		await insertSession(db, other.id, agentId, getTestActorId(), {
			status: 'failed',
			initiatedFromObjectId: task.id,
		})

		expect((await listLastSessionStates(workspaceId)).get(task.id)).toBeNull()
	})

	it("does not show a person's private session to another non-admin member", async () => {
		const owner = await insertActor(db, { type: 'human' })
		const ws = await insertWorkspace(db, owner.id)
		await ensureWorkspaceMember(db, ws.id, getTestActorId())
		const task = await insertTask('in_progress', owner.id, ws.id)
		await insertSession(db, ws.id, agentId, owner.id, {
			status: 'failed',
			initiatedFromObjectId: task.id,
		})

		expect((await listLastSessionStates(ws.id)).get(task.id)).toBeNull()
	})
})
