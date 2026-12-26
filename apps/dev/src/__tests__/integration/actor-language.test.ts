import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { actors } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import type { SessionManager } from '../../services/session-manager'
import { insertActor, insertWorkspace } from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
import { db } from './global-setup'

const { default: actorsRoutes } = await import('../../routes/actors')

type Env = {
	Variables: { db: Database; actorId: string; actorType: string; sessionManager: SessionManager }
}

function createAppAs(actorId: string) {
	const app = new OpenAPIHono<Env>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		c.set('actorType', 'human')
		await next()
	})
	app.route('/api/actors', actorsRoutes as unknown as OpenAPIHono<Env>)
	return app
}

async function readLanguage(app: ReturnType<typeof createAppAs>, id: string, workspaceId: string) {
	const res = await app.request(jsonGet(`/api/actors/${id}`, { 'X-Workspace-Id': workspaceId }))
	expect(res.status).toBe(200)
	return ((await res.json()) as { language: string | null }).language
}

describe('person language setting', () => {
	it('is Device (null) until a person chooses', async () => {
		const me = await insertActor(db)
		const ws = await insertWorkspace(db, me.id)
		const app = createAppAs(me.id)

		expect(await readLanguage(app, me.id, ws.id)).toBeNull()
	})

	it('saves Danish, reads it back, and Device clears it', async () => {
		const me = await insertActor(db)
		const ws = await insertWorkspace(db, me.id)
		const app = createAppAs(me.id)

		const saved = await app.request(
			jsonRequest('PATCH', `/api/actors/${me.id}`, { language: 'da' }),
		)
		expect(saved.status).toBe(200)
		expect((await saved.json()).language).toBe('da')
		expect(await readLanguage(app, me.id, ws.id)).toBe('da')

		const cleared = await app.request(
			jsonRequest('PATCH', `/api/actors/${me.id}`, { language: null }),
		)
		expect(cleared.status).toBe(200)
		expect(await readLanguage(app, me.id, ws.id)).toBeNull()
	})

	it('refuses a language we have no text for', async () => {
		const me = await insertActor(db)
		const app = createAppAs(me.id)

		const res = await app.request(jsonRequest('PATCH', `/api/actors/${me.id}`, { language: 'de' }))

		expect(res.status).toBe(400)
		const [row] = await db
			.select({ language: actors.language })
			.from(actors)
			.where(eq(actors.id, me.id))
		expect(row.language).toBeNull()
	})

	it("refuses changing someone else's language", async () => {
		const me = await insertActor(db)
		const other = await insertActor(db)
		const app = createAppAs(me.id)

		const res = await app.request(
			jsonRequest('PATCH', `/api/actors/${other.id}`, { language: 'da' }),
		)

		expect(res.status).toBe(403)
		const [row] = await db
			.select({ language: actors.language })
			.from(actors)
			.where(eq(actors.id, other.id))
		expect(row.language).toBeNull()
	})
})
