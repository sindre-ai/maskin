import { insertObject, insertSession, insertWorkspace } from '../factories'
import { jsonGet } from '../helpers'
import { createIntegrationApp, db, getTestActorId } from './global-setup'

const { default: objectsRoutes } = await import('../../routes/objects')

describe('GET /api/objects/:id continuation summary', () => {
	let actorId: string
	let workspaceId: string

	beforeEach(async () => {
		actorId = getTestActorId()
		workspaceId = (await insertWorkspace(db, actorId)).id
	})

	const read = async (id: string) => {
		const app = createIntegrationApp({ path: '/api/objects', module: objectsRoutes })
		const res = await app.request(jsonGet(`/api/objects/${id}`, { 'x-workspace-id': workspaceId }))
		expect(res.status).toBe(200)
		return res.json()
	}

	it.each(['task', 'bet'])('counts the runs started on a %s today', async (type) => {
		const object = await insertObject(db, workspaceId, actorId, {
			type,
			status: type === 'bet' ? 'active' : 'in_progress',
			driver: actorId,
		})
		await insertSession(db, workspaceId, actorId, actorId, {
			initiatedFromObjectId: object.id,
			config: { start_reason: 'continue' },
		})

		const body = await read(object.id)

		expect(body.continuation).toMatchObject({ sessions_today: 1 })
	})

	it('has no continuation for an insight', async () => {
		const insight = await insertObject(db, workspaceId, actorId, { type: 'insight' })

		const body = await read(insight.id)

		expect(body.continuation).toBeNull()
	})
})
