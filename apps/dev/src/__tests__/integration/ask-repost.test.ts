// An agent that posts the same ask again after it ran out unanswered is refused, with a message
// naming the lapsed card and its date. The Chief of Staff is exempt. Each refusal sends the event
// ask_reposted, with counts only.

import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { recordEventReturning } from '../../lib/events/record-event'
import { ensureWorkspaceMember, insertActor, insertObject, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

const { captureMock } = vi.hoisted(() => ({
	captureMock: vi.fn(async (_event: string, _id: string, _props: Record<string, unknown>) => {}),
}))

vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: captureMock }))

const { default: eventsRoutes } = await import('../../routes/events')

const DAY = 24 * 60 * 60_000
const TITLE = 'Which webinar title should we use?'

describe('refusing a repost of a lapsed ask', () => {
	let workspaceId: string
	let humanId: string
	let agentId: string

	beforeEach(async () => {
		captureMock.mockClear()
		humanId = getTestActorId()
		workspaceId = (await insertWorkspace(db, humanId)).id
		agentId = (await insertActor(db, { type: 'agent', name: 'Card Writer' })).id
		await ensureWorkspaceMember(db, workspaceId, agentId)
	})

	const options = [
		{
			label: 'Use the short title',
			recommended: true,
			consequences: ['Page goes live', 'Title can change'],
		},
		{ label: 'Hold', consequences: ['Nothing changes', 'Registration waits'] },
	]
	const decision = (title: string, extra: Record<string, unknown> = {}) => ({
		title,
		summary: 'The page is built and waits on a title. Two titles are drafted.',
		options,
		...extra,
	})

	function appAs(actorId: string) {
		const app = new OpenAPIHono<{
			Variables: { db: Database; actorId: string; actorType: string }
		}>()
		app.use('*', async (c, next) => {
			c.set('db', db)
			c.set('actorId', actorId)
			c.set('actorType', 'agent')
			c.set('notifyBridge' as never, {} as never)
			c.set('sessionManager' as never, { createSession: async () => undefined } as never)
			await next()
		})
		app.route('/api/events', eventsRoutes)
		return app
	}

	const post = (actorId: string, objectId: string, title: string) =>
		appAs(actorId).request(
			jsonRequest(
				'POST',
				'/api/events',
				{
					entity_id: objectId,
					content: 'Need a call.',
					mentions: [humanId],
					decision: decision(title),
				},
				{ 'X-Workspace-Id': workspaceId },
			),
		)

	const task = () => insertObject(db, workspaceId, humanId, { type: 'task', status: 'in_progress' })

	// A card as it sits in the table after its end date: the API would refuse a past date, so it is
	// stored directly.
	const lapsedCard = (objectId: string, daysAgo: number, actorId = agentId, title = TITLE) =>
		recordEventReturning(db, {
			workspaceId,
			actorId,
			action: 'commented',
			entityType: 'object',
			entityId: objectId,
			data: {
				content: 'Need a call.',
				mentions: [humanId],
				decision: decision(title, {
					expires_at: new Date(Date.now() - daysAgo * DAY).toISOString(),
				}),
			},
		})

	it('refuses the same ask, names the lapsed card and its date, and sends a counts-only event', async () => {
		const obj = await task()
		const card = await lapsedCard(obj.id, 1)

		const res = await post(agentId, obj.id, 'Which webinar title should we use now?')

		expect(res.status).toBe(400)
		const text = JSON.stringify(await res.json())
		expect(text).toContain(TITLE)
		expect(text).toContain(String(card.id))
		expect(text).toContain(new Date(Date.now() - DAY).toISOString().slice(0, 10))
		expect(text).toContain('Chief of Staff')
		const calls = captureMock.mock.calls.filter((call) => call[0] === 'ask_reposted')
		expect(calls).toHaveLength(1)
		expect(calls[0]?.[2]).toMatchObject({
			workspace_id: workspaceId,
			agent_id: agentId,
			lapsed_card_id: String(card.id),
			days_since_lapse: 1,
		})
		expect(JSON.stringify(calls[0]?.[2])).not.toContain('webinar')
	})

	it('accepts a clearly different question on the same object', async () => {
		const obj = await task()
		await lapsedCard(obj.id, 1)
		const res = await post(agentId, obj.id, 'Should the Danish pilot pause until January?')
		expect(res.status).toBe(201)
		expect(captureMock.mock.calls.filter((call) => call[0] === 'ask_reposted')).toHaveLength(0)
	})

	it('lets the Chief of Staff post the same ask', async () => {
		const obj = await task()
		const chief = await insertActor(db, { type: 'agent', name: 'Chief of Staff' })
		await ensureWorkspaceMember(db, workspaceId, chief.id)
		await lapsedCard(obj.id, 1, chief.id)
		const res = await post(chief.id, obj.id, TITLE)
		expect(res.status).toBe(201)
	})

	it('accepts the same ask 8 days after it lapsed', async () => {
		const obj = await task()
		await lapsedCard(obj.id, 8)
		const res = await post(agentId, obj.id, TITLE)
		expect(res.status).toBe(201)
	})

	it('accepts the same ask on another object, or from another agent', async () => {
		const first = await task()
		const second = await task()
		const other = await insertActor(db, { type: 'agent', name: 'Other Writer' })
		await ensureWorkspaceMember(db, workspaceId, other.id)
		await lapsedCard(first.id, 1)
		expect((await post(agentId, second.id, TITLE)).status).toBe(201)
		expect((await post(other.id, first.id, TITLE)).status).toBe(201)
	})

	it('does not treat a card a person answered as a lapse', async () => {
		const obj = await task()
		const card = await lapsedCard(obj.id, 1)
		await recordEventReturning(db, {
			workspaceId,
			actorId: humanId,
			action: 'commented',
			entityType: 'object',
			entityId: obj.id,
			data: { content: 'Hold', parentEventId: Number(card.id) },
		})
		const res = await post(agentId, obj.id, TITLE)
		expect(res.status).toBe(201)
	})
})
