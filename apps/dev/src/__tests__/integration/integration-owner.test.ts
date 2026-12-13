import { OpenAPIHono } from '@hono/zod-openapi'
import { events, integrations, workspaceMembers } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { createApiError } from '../../lib/errors'
import integrationsGrantsRoutes from '../../routes/integrations-grants'
import { insertActor, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

function appFor(actorId: string, actorType: 'human' | 'agent' = 'human') {
	const app = new OpenAPIHono<{
		Variables: { db: typeof db; actorId: string; actorType: string }
	}>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		c.set('actorType', actorType)
		await next()
	})
	app.onError((_e, c) => c.json(createApiError('INTERNAL_ERROR', 'Internal server error'), 500))
	app.route('/api/integrations', integrationsGrantsRoutes)
	return app
}

async function setup() {
	const human = getTestActorId()
	const ws = await insertWorkspace(db, human)
	const agent = await insertActor(db, { type: 'agent' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: ws.id, actorId: agent.id, role: 'member' })
	const [row] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider: 'slack',
			status: 'active',
			credentials: 'x',
			createdBy: human,
		})
		.returning()
	return { human, ws, agent, row }
}

const put = (app: ReturnType<typeof appFor>, wsId: string, id: string, actorId: string | null) =>
	app.request(`/api/integrations/${id}/owner`, {
		method: 'PUT',
		headers: { 'X-Workspace-Id': wsId, 'Content-Type': 'application/json' },
		body: JSON.stringify({ actorId }),
	})

describe('PUT /api/integrations/:id/owner', () => {
	it('stores one owner, records the change, and clears it again', async () => {
		const s = await setup()
		const app = appFor(s.human)

		const res = await put(app, s.ws.id, s.row.id, s.agent.id)
		expect(res.status).toBe(200)
		const [saved] = await db.select().from(integrations).where(eq(integrations.id, s.row.id))
		expect(saved.ownerActorId).toBe(s.agent.id)
		const logged = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, s.row.id), eq(events.entityType, 'integration')))
		expect(logged.some((e) => (e.data as { change?: string }).change === 'owner')).toBe(true)

		expect((await put(app, s.ws.id, s.row.id, null)).status).toBe(200)
		const [cleared] = await db.select().from(integrations).where(eq(integrations.id, s.row.id))
		expect(cleared.ownerActorId).toBeNull()
	})

	it('refuses an agent caller and an actor that is not an agent here', async () => {
		const s = await setup()
		expect((await put(appFor(s.agent.id, 'agent'), s.ws.id, s.row.id, s.agent.id)).status).toBe(403)
		const outsider = await insertActor(db, { type: 'agent' })
		expect((await put(appFor(s.human), s.ws.id, s.row.id, outsider.id)).status).toBe(400)
	})
})
