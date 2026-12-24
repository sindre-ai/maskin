import {
	ensureWorkspaceMember,
	insertActor,
	insertSession,
	insertSessionLog,
	insertWorkspace,
} from '../factories'
import { jsonGet } from '../helpers'
import { createIntegrationApp, db, getTestActorId } from './global-setup'

const { default: sessionsRoutes } = await import('../../routes/sessions')

function createApp() {
	return createIntegrationApp({ path: '/api/sessions', module: sessionsRoutes })
}

/** The verbose sessions list carries `last_step_at`, which the footer count reads. */
describe('GET /api/sessions?verbose=true last_step_at', () => {
	let workspaceId: string
	let agentId: string

	beforeEach(async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		workspaceId = ws.id
		agentId = (await insertActor(db, { type: 'agent' })).id
		await ensureWorkspaceMember(db, workspaceId, agentId)
	})

	async function listed() {
		const res = await createApp().request(
			jsonGet('/api/sessions?verbose=true&limit=50', { 'x-workspace-id': workspaceId }),
		)
		expect(res.status).toBe(200)
		return (await res.json()) as Array<{ id: string; last_step_at: string | null }>
	}

	it('is the time of the newest log row for a running session with an open turn', async () => {
		const session = await insertSession(db, workspaceId, agentId, getTestActorId(), {
			status: 'running',
		})
		const at = new Date(Date.now() - 20_000)
		await insertSessionLog(db, session.id, { content: '{"type":"assistant"}', createdAt: at })
		const row = (await listed()).find((r) => r.id === session.id)
		expect(row?.last_step_at).toBe(at.toISOString())
	})

	it('is null once the turn has logged its closing result', async () => {
		const session = await insertSession(db, workspaceId, agentId, getTestActorId(), {
			status: 'running',
		})
		await insertSessionLog(db, session.id, { content: '{"type":"result","subtype":"success"}' })
		const row = (await listed()).find((r) => r.id === session.id)
		expect(row?.last_step_at).toBeNull()
	})

	it('is null for a running session that has logged nothing, and for a finished one', async () => {
		const quiet = await insertSession(db, workspaceId, agentId, getTestActorId(), {
			status: 'running',
		})
		const done = await insertSession(db, workspaceId, agentId, getTestActorId(), {
			status: 'completed',
		})
		await insertSessionLog(db, done.id, { content: '{"type":"assistant"}' })
		const rows = await listed()
		expect(rows.find((r) => r.id === quiet.id)?.last_step_at).toBeNull()
		expect(rows.find((r) => r.id === done.id)?.last_step_at).toBeNull()
	})
})
