// The settle order for asks: a card for a person is refused when a rule could settle it, every card
// carries its kind, a Skip or Hold stores one optional reason, and the checker never settles an ask
// on a send. The rules table arrives with a later task, so the lookup is stood in for here.

import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { events } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { foldCommentAmendments } from '../../lib/comment-amendments'
import { recordEventReturning } from '../../lib/events/record-event'
import { ensureWorkspaceMember, insertActor, insertObject, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

const { settleLookup, startSessionMock } = vi.hoisted(() => ({
	settleLookup: vi.fn(),
	startSessionMock: vi.fn(async () => ({
		sessionId: 'session-1',
		state: 'queued',
		createdAt: new Date(),
	})),
}))

vi.mock('../../services/session-lifecycle', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/session-lifecycle')>()),
	startSession: startSessionMock,
}))

vi.mock('../../lib/ask-settlement', async (importOriginal) => {
	const real = await importOriginal<typeof import('../../lib/ask-settlement')>()
	return {
		...real,
		checkCardAgainstRules: (
			database: Database,
			input: Parameters<typeof real.checkCardAgainstRules>[1],
		) => real.checkCardAgainstRules(database, input, settleLookup),
	}
})

const { default: eventsRoutes } = await import('../../routes/events')

const card = (overrides: Record<string, unknown> = {}) => ({
	title: 'Which webinar title should we use?',
	summary: 'The page is built and waits on a title. Two titles are drafted.',
	options: [
		{
			label: 'Use the short title',
			recommended: true,
			consequences: ['Registration page goes live today', 'Title can still be changed'],
		},
		{ label: 'Hold', consequences: ['Nothing changes', 'Registration waits'] },
	],
	...overrides,
})

describe('settle asks by rule first', () => {
	let workspaceId: string
	let humanId: string
	let agentId: string

	beforeEach(async () => {
		settleLookup.mockReset()
		settleLookup.mockResolvedValue(null)
		humanId = getTestActorId()
		workspaceId = (await insertWorkspace(db, humanId)).id
		agentId = (await insertActor(db, { type: 'agent', name: 'Events Lead' })).id
		await ensureWorkspaceMember(db, workspaceId, agentId)
	})

	function appAs(actorId: string, actorType: string) {
		const app = new OpenAPIHono<{
			Variables: { db: Database; actorId: string; actorType: string }
		}>()
		app.use('*', async (c, next) => {
			c.set('db', db)
			c.set('actorId', actorId)
			c.set('actorType', actorType)
			c.set('notifyBridge' as never, {} as never)
			c.set('sessionManager' as never, { createSession: async () => undefined } as never)
			await next()
		})
		app.route('/api/events', eventsRoutes)
		return app
	}

	const task = () => insertObject(db, workspaceId, humanId, { type: 'task', status: 'in_progress' })

	const post = (
		as: { id: string; type: string },
		body: Record<string, unknown>,
	): Promise<Response> =>
		Promise.resolve(
			appAs(as.id, as.type).request(
				jsonRequest('POST', '/api/events', body, { 'X-Workspace-Id': workspaceId }),
			),
		)

	const postCard = async (decision: Record<string, unknown>, mentions = [humanId]) =>
		post(
			{ id: agentId, type: 'agent' },
			{ entity_id: (await task()).id, content: 'Need a call.', mentions, decision },
		)

	describe('the card tool', () => {
		it('refuses a card for a person that a rule could settle, and says what settles it', async () => {
			settleLookup.mockResolvedValue({
				settledBy: 'rule',
				summary: 'calendar change the thread asked for',
			})

			const res = await postCard(card())

			expect(res.status).toBe(400)
			const body = (await res.json()) as { error: { message: string } }
			expect(body.error.message).toContain('a rule settles it')
			expect(body.error.message).toContain('calendar change the thread asked for')
		})

		it('lets the card through when nothing settles it', async () => {
			const res = await postCard(card())
			expect(res.status).toBe(201)
		})

		it('never refuses an exception card', async () => {
			settleLookup.mockResolvedValue({ settledBy: 'rule', summary: 'a row' })

			const res = await postCard(card({ kind: 'exception' }))

			expect(res.status).toBe(201)
			expect(settleLookup).not.toHaveBeenCalled()
		})

		it('does not ask the rules about a card that reaches no person', async () => {
			settleLookup.mockResolvedValue({ settledBy: 'rule', summary: 'a row' })

			const res = await postCard(card(), [agentId])

			expect(res.status).toBe(201)
			expect(settleLookup).not.toHaveBeenCalled()
		})

		it('does not let the checker settle an ask on a send', async () => {
			settleLookup.mockResolvedValue({ settledBy: 'checker', summary: 'the text passed' })

			const sendCard = card({
				options: [
					{
						label: 'Send it',
						recommended: true,
						destructive: true,
						consequences: ['The email goes out now', 'It cannot be recalled'],
					},
					{ label: 'Hold', consequences: ['Nothing is sent', 'The draft waits'] },
				],
				draft: { body: 'Hi, can we meet on Tuesday?', to: 'someone@example.com' },
			})
			const res = await postCard(sendCard)

			expect(res.status).toBe(201)
		})

		it('still lets a rule settle an ask on a send', async () => {
			settleLookup.mockResolvedValue({ settledBy: 'rule', summary: 'Check then do row' })

			const res = await postCard(
				card({
					options: [
						{
							label: 'Send it',
							recommended: true,
							destructive: true,
							consequences: ['The email goes out now', 'It cannot be recalled'],
						},
						{ label: 'Hold', consequences: ['Nothing is sent', 'The draft waits'] },
					],
					draft: { body: 'Hi, can we meet on Tuesday?', to: 'someone@example.com' },
				}),
			)

			expect(res.status).toBe(400)
		})

		it('does not hold a person posting a decision to the order', async () => {
			settleLookup.mockResolvedValue({ settledBy: 'rule', summary: 'a row' })

			const res = await post(
				{ id: humanId, type: 'human' },
				{
					entity_id: (await task()).id,
					content: 'A call for the team.',
					mentions: [agentId],
					decision: card(),
				},
			)

			expect(res.status).toBe(201)
		})
	})

	describe('the card carries its kind', () => {
		const storedDecision = async (res: Response) => {
			const { id } = (await res.json()) as { id: number }
			const [row] = await db.select().from(events).where(eq(events.id, id))
			return (row?.data as { decision?: { kind?: string } }).decision
		}

		it('stamps decision on a card posted without a kind', async () => {
			expect((await storedDecision(await postCard(card())))?.kind).toBe('decision')
		})

		it('keeps exception when the agent says so', async () => {
			expect((await storedDecision(await postCard(card({ kind: 'exception' }))))?.kind).toBe(
				'exception',
			)
		})
	})

	describe('a reason for a Skip or Hold', () => {
		async function answered(label: string, answerer = humanId) {
			const objectId = (await task()).id
			const cardEvent = await recordEventReturning(db, {
				workspaceId,
				actorId: agentId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'Need a call.', mentions: [humanId], decision: card() },
			})
			const answer = await recordEventReturning(db, {
				workspaceId,
				actorId: answerer,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: label, parentEventId: Number(cardEvent.id) },
			})
			return Number(answer.id)
		}

		const giveReason = (id: number, reason: string, as = { id: humanId, type: 'human' }) =>
			Promise.resolve(
				appAs(as.id, as.type).request(
					jsonRequest(
						'POST',
						`/api/events/${id}/answer-reason`,
						{ reason },
						{ 'X-Workspace-Id': workspaceId },
					),
				),
			)

		it('stores the reason on the answer, without posting a second reply', async () => {
			const id = await answered('Hold')

			const res = await giveReason(id, 'not_now')

			expect(res.status).toBe(200)
			// The reason is a new row that points at the answer; reads fold it into the answer.
			const [row] = await db.select().from(events).where(eq(events.id, id))
			expect((row?.data as { answer_reason?: string }).answer_reason).toBeUndefined()
			const reasons = await db
				.select()
				.from(events)
				.where(
					and(eq(events.entityId, row?.entityId ?? ''), eq(events.action, 'comment_answer_reason')),
				)
			expect(reasons).toHaveLength(1)
			const [folded] = await foldCommentAmendments(db, [row as NonNullable<typeof row>])
			expect((folded?.data as { answer_reason?: string }).answer_reason).toBe('not_now')
			expect((await res.json()) as { data: { answer_reason?: string } }).toMatchObject({
				data: { answer_reason: 'not_now' },
			})
			const comments = await db
				.select()
				.from(events)
				.where(and(eq(events.entityId, row?.entityId ?? ''), eq(events.action, 'commented')))
			expect(comments).toHaveLength(2)
		})

		it('refuses a reason on an answer that was not a Skip or Hold', async () => {
			const id = await answered('Use the short title')
			expect((await giveReason(id, 'not_now')).status).toBe(400)
		})

		it('refuses a reason that is not one of the offered ones', async () => {
			const id = await answered('Hold')
			expect((await giveReason(id, 'because I said so')).status).toBe(400)
		})

		it('refuses a reason from anyone but the person who answered', async () => {
			const other = (await insertActor(db, { type: 'human', name: 'Someone Else' })).id
			await ensureWorkspaceMember(db, workspaceId, other)
			const id = await answered('Hold')
			expect((await giveReason(id, 'not_now', { id: other, type: 'human' })).status).toBe(403)
		})
	})
})
