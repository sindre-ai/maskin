import { relationships } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import {
	buildCreateRelationshipBody,
	insertActor,
	insertObject,
	insertWorkspace,
} from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
import { createIntegrationApp, db, getTestActorId } from './global-setup'

const { default: relationshipsRoutes } = await import('../../routes/relationships')
const { default: objectsRoutes } = await import('../../routes/objects')

function createApp() {
	return createIntegrationApp(
		{ path: '/api/relationships', module: relationshipsRoutes },
		{ path: '/api/objects', module: objectsRoutes },
	)
}

describe('Closing a link instead of deleting it (integration)', () => {
	let workspaceId: string
	let oldPage: { id: string }
	let newPage: { id: string }
	let header: Record<string, string>

	async function link(app: ReturnType<typeof createApp>, type = 'supersedes') {
		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/relationships',
				buildCreateRelationshipBody({ source_id: newPage.id, target_id: oldPage.id, type }),
				header,
			),
		)
		expect(res.status).toBe(201)
		return (await res.json()) as { id: string }
	}

	async function close(app: ReturnType<typeof createApp>, id: string, headers = header) {
		return app.request(jsonRequest('POST', `/api/relationships/${id}/close`, undefined, headers))
	}

	async function listIds(app: ReturnType<typeof createApp>, query = '') {
		const res = await app.request(
			jsonGet(`/api/relationships?source_id=${newPage.id}${query}`, header),
		)
		expect(res.status).toBe(200)
		return ((await res.json()) as { id: string }[]).map((r) => r.id)
	}

	beforeEach(async () => {
		const actorId = getTestActorId()
		workspaceId = (await insertWorkspace(db, actorId)).id
		header = { 'x-workspace-id': workspaceId }
		oldPage = await insertObject(db, workspaceId, actorId, { type: 'knowledge', status: 'draft' })
		newPage = await insertObject(db, workspaceId, actorId, { type: 'knowledge', status: 'draft' })
	})

	it('sets an end date and deletes nothing', async () => {
		const app = createApp()
		const created = await link(app)

		const res = await close(app, created.id)
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body.id).toBe(created.id)
		expect(body.endedAt).toEqual(expect.any(String))

		const [row] = await db.select().from(relationships).where(eq(relationships.id, created.id))
		expect(row?.endedAt).toBeInstanceOf(Date)
	})

	it('keeps the first end date when a closed link is closed again', async () => {
		const app = createApp()
		const created = await link(app)
		const first = await (await close(app, created.id)).json()
		const second = await (await close(app, created.id)).json()
		expect(second.endedAt).toBe(first.endedAt)
	})

	it('answers 404 for an unknown link and for a link in another workspace', async () => {
		const app = createApp()
		const unknown = await close(app, '00000000-0000-4000-8000-000000000000')
		expect(unknown.status).toBe(404)

		const otherActor = (await insertActor(db)).id
		const otherWs = (await insertWorkspace(db, otherActor)).id
		const a = await insertObject(db, otherWs, otherActor, { type: 'knowledge', status: 'draft' })
		const b = await insertObject(db, otherWs, otherActor, { type: 'knowledge', status: 'draft' })
		const [foreign] = await db
			.insert(relationships)
			.values({
				sourceType: 'object',
				sourceId: a.id,
				targetType: 'object',
				targetId: b.id,
				type: 'supersedes',
				createdBy: otherActor,
			})
			.returning()
		const res = await close(app, foreign.id)
		expect(res.status).toBe(404)
		const [row] = await db.select().from(relationships).where(eq(relationships.id, foreign.id))
		expect(row?.endedAt).toBeNull()
	})

	it('hides a closed link from the list by default and shows it with include_closed', async () => {
		const app = createApp()
		const kept = await link(app, 'relates_to')
		const closed = await link(app, 'supersedes')
		await close(app, closed.id)

		expect(await listIds(app)).toEqual([kept.id])
		expect((await listIds(app, '&include_closed=true')).sort()).toEqual([kept.id, closed.id].sort())
	})

	it('hides a closed link from the object graph and the graph walk', async () => {
		const app = createApp()
		const created = await link(app)

		const graphIds = async () => {
			const res = await app.request(jsonGet(`/api/objects/${newPage.id}/graph`, header))
			expect(res.status).toBe(200)
			return ((await res.json()).relationships as { id: string }[]).map((r) => r.id)
		}
		const walkEdges = async () => {
			const res = await app.request(jsonGet(`/api/objects/${newPage.id}/graph/traverse`, header))
			expect(res.status).toBe(200)
			return (await res.json()).edges as unknown[]
		}

		expect(await graphIds()).toContain(created.id)
		expect(await walkEdges()).toHaveLength(1)

		await close(app, created.id)

		expect(await graphIds()).not.toContain(created.id)
		expect(await walkEdges()).toHaveLength(0)
	})

	it('allows the same link again after the old one is closed, and only once while it is open', async () => {
		const app = createApp()
		const first = await link(app)
		const repeat = await link(app)
		expect(repeat.id).toBe(first.id)

		await close(app, first.id)
		const again = await link(app)
		expect(again.id).not.toBe(first.id)

		const rows = await db
			.select()
			.from(relationships)
			.where(
				and(
					eq(relationships.sourceId, newPage.id),
					eq(relationships.targetId, oldPage.id),
					eq(relationships.type, 'supersedes'),
				),
			)
		expect(rows).toHaveLength(2)
		expect(rows.filter((r) => r.endedAt === null)).toHaveLength(1)
		expect(await listIds(app)).toEqual([again.id])
	})

	it('treats links that were never closed exactly as before', async () => {
		const app = createApp()
		const created = await link(app)
		const res = await app.request(jsonGet(`/api/relationships?source_id=${newPage.id}`, header))
		const [row] = await res.json()
		expect(row.id).toBe(created.id)
		expect(row.endedAt ?? null).toBeNull()
	})
})
