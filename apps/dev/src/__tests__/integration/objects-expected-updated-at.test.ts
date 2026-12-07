import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { events, objects } from '@maskin/db/schema'
import type { PgNotifyBridge } from '@maskin/realtime'
import { eq } from 'drizzle-orm'
import { createApiError, formatZodError } from '../../lib/errors'
import { insertObject, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

type Env = {
	Variables: { db: Database; actorId: string; actorType: string; notifyBridge: PgNotifyBridge }
}

const { default: objectsRoutes } = await import('../../routes/objects')

function appAs(actorId: string) {
	const app = new OpenAPIHono<Env>({
		defaultHook: (result, c) => {
			if (!result.success) {
				return c.json(
					createApiError(
						'VALIDATION_ERROR',
						'Request validation failed',
						formatZodError(result.error),
					),
					400,
				)
			}
			return undefined
		},
	})
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		c.set('actorType', 'human')
		c.set('notifyBridge', {} as PgNotifyBridge)
		await next()
	})
	app.route('/api/objects', objectsRoutes)
	return app
}

describe('PATCH /api/objects/:id with expected_updated_at', () => {
	let workspaceId: string
	let actorId: string

	const READ_AT = new Date('2026-12-01T10:00:00.123Z')

	beforeEach(async () => {
		actorId = getTestActorId()
		workspaceId = (await insertWorkspace(db, actorId)).id
	})

	function newPage(content: string) {
		return insertObject(db, workspaceId, actorId, {
			type: 'knowledge',
			status: 'draft',
			content,
			updatedAt: READ_AT,
		})
	}

	it('writes the whole body when the timestamp is the one the caller read', async () => {
		const page = await newPage('as read')

		const res = await appAs(actorId).request(
			jsonRequest('PATCH', `/api/objects/${page.id}`, {
				content: 'my edit',
				expected_updated_at: READ_AT.toISOString(),
			}),
		)

		expect(res.status).toBe(200)
		const [row] = await db.select().from(objects).where(eq(objects.id, page.id))
		expect(row.content).toBe('my edit')
		expect(row.updatedAt?.getTime()).toBeGreaterThan(READ_AT.getTime())
	})

	it('answers 409 with the current updatedAt and writes nothing when the page changed since', async () => {
		const page = await newPage('someone else got there first')

		const res = await appAs(actorId).request(
			jsonRequest('PATCH', `/api/objects/${page.id}`, {
				title: 'My title',
				content: 'my edit',
				expected_updated_at: '2026-12-01T09:00:00.000Z',
			}),
		)

		expect(res.status).toBe(409)
		const json = (await res.json()) as { error: { message: string } }
		expect(json.error.message).toContain('This object changed after you read it.')
		expect(json.error.message).toContain('Nothing was written.')
		expect(json.error.message).toContain(READ_AT.toISOString())

		const [row] = await db.select().from(objects).where(eq(objects.id, page.id))
		expect(row.content).toBe('someone else got there first')
		expect(row.title).toBe(page.title)
		expect(row.updatedAt?.getTime()).toBe(READ_AT.getTime())
		const changes = await db.select().from(events).where(eq(events.entityId, page.id))
		expect(changes.filter((e) => e.action === 'updated')).toHaveLength(0)
	})

	it('behaves as before when expected_updated_at is not sent', async () => {
		const page = await newPage('as read')

		const res = await appAs(actorId).request(
			jsonRequest('PATCH', `/api/objects/${page.id}`, { content: 'my edit' }),
		)

		expect(res.status).toBe(200)
		const [row] = await db.select().from(objects).where(eq(objects.id, page.id))
		expect(row.content).toBe('my edit')
	})

	it('still applies an append when the timestamp is sent and matches', async () => {
		const page = await newPage('line one')

		const res = await appAs(actorId).request(
			jsonRequest('PATCH', `/api/objects/${page.id}`, {
				append: '\nline two',
				expected_updated_at: READ_AT.toISOString(),
			}),
		)

		expect(res.status).toBe(200)
		const [row] = await db.select().from(objects).where(eq(objects.id, page.id))
		expect(row.content).toBe('line one\nline two')
	})

	it('lands three replace entries sent one after the other, each on the body the last one left', async () => {
		const page = await newPage('alpha beta gamma')
		const app = appAs(actorId)

		for (const [find, replacement] of [
			['alpha', 'A'],
			['beta', 'B'],
			['gamma', 'C'],
		]) {
			const res = await app.request(
				jsonRequest('PATCH', `/api/objects/${page.id}`, { replace: { find, with: replacement } }),
			)
			expect(res.status).toBe(200)
		}

		const [row] = await db.select().from(objects).where(eq(objects.id, page.id))
		expect(row.content).toBe('A B C')
	})
})
