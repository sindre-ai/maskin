// Every card ends. A card posted without an end date gets one 48 hours out, a date more than 14
// days away is refused, and a date the writer chose is kept.

import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { events } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { ensureWorkspaceMember, insertActor, insertObject, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

const { default: eventsRoutes } = await import('../../routes/events')

const HOUR = 60 * 60_000
const DAY = 24 * HOUR

describe('card end date', () => {
	let workspaceId: string
	let humanId: string
	let agentId: string

	beforeEach(async () => {
		humanId = getTestActorId()
		workspaceId = (await insertWorkspace(db, humanId)).id
		agentId = (await insertActor(db, { type: 'agent', name: 'Card Writer' })).id
		await ensureWorkspaceMember(db, workspaceId, agentId)
	})

	const card = (extra: Record<string, unknown> = {}) => ({
		title: 'Which webinar title should we use?',
		summary: 'The page is built and waits on a title. Two titles are drafted.',
		options: [
			{
				label: 'Use the short title',
				recommended: true,
				consequences: ['Page goes live', 'Title can change'],
			},
			{ label: 'Hold', consequences: ['Nothing changes', 'Registration waits'] },
		],
		...extra,
	})

	async function postCard(decision: Record<string, unknown>) {
		const app = new OpenAPIHono<{
			Variables: { db: Database; actorId: string; actorType: string }
		}>()
		app.use('*', async (c, next) => {
			c.set('db', db)
			c.set('actorId', agentId)
			c.set('actorType', 'agent')
			c.set('notifyBridge' as never, {} as never)
			c.set('sessionManager' as never, { createSession: async () => undefined } as never)
			await next()
		})
		app.route('/api/events', eventsRoutes)
		const obj = await insertObject(db, workspaceId, humanId, {
			type: 'task',
			status: 'in_progress',
		})
		return app.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: obj.id, content: 'Need a call.', mentions: [humanId], decision },
				{ 'X-Workspace-Id': workspaceId },
			),
		)
	}

	const storedEnd = async (res: Response) => {
		const { id } = (await res.json()) as { id: number | string }
		const [row] = await db
			.select()
			.from(events)
			.where(eq(events.id, Number(id)))
		return (row?.data as { decision: { expires_at?: string } }).decision.expires_at
	}

	it('gives a card with no end date one 48 hours out', async () => {
		const before = Date.now()
		const res = await postCard(card())
		expect(res.status).toBe(201)
		const end = new Date((await storedEnd(res)) ?? '').getTime()
		expect(end).toBeGreaterThanOrEqual(before + 48 * HOUR - 1000)
		expect(end).toBeLessThanOrEqual(Date.now() + 48 * HOUR + 1000)
	})

	it('keeps an end date the writer chose', async () => {
		const chosen = new Date(Date.now() + 3 * DAY).toISOString()
		const res = await postCard(card({ expires_at: chosen }))
		expect(res.status).toBe(201)
		expect(await storedEnd(res)).toBe(chosen)
	})

	it('refuses an end date more than 14 days away, with a plain message', async () => {
		const res = await postCard(card({ expires_at: new Date(Date.now() + 15 * DAY).toISOString() }))
		expect(res.status).toBe(400)
		expect(JSON.stringify(await res.json())).toContain('14 days')
	})

	it('accepts the last day of the window', async () => {
		const res = await postCard(card({ expires_at: new Date(Date.now() + 13 * DAY).toISOString() }))
		expect(res.status).toBe(201)
	})
})
