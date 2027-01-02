// A person's answer to a decision card is kept by the server: the card it answers, the option and
// its place, how it was answered, the one-tap reason, and later how it turned out. An agent reads
// it with get_comments, and get_events can filter on it.

import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { events } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { backfillCardAnswers } from '../../../scripts/backfill-card-answers'
import { recordCardEnd } from '../../lib/card-answers'
import { foldCommentAmendment } from '../../lib/comment-amendments'
import { recordEventReturning } from '../../lib/events/record-event'
import { ensureWorkspaceMember, insertActor, insertObject, insertWorkspace } from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

vi.mock('../../services/session-lifecycle', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/session-lifecycle')>()),
	startSession: vi.fn(async () => ({
		sessionId: 'session-1',
		state: 'queued',
		createdAt: new Date(),
	})),
}))

const { default: eventsRoutes } = await import('../../routes/events')

describe('card answers', () => {
	let workspaceId: string
	let humanId: string
	let agentId: string
	let otherAgentId: string

	beforeEach(async () => {
		humanId = getTestActorId()
		workspaceId = (await insertWorkspace(db, humanId)).id
		agentId = (await insertActor(db, { type: 'agent', name: 'Card Writer' })).id
		otherAgentId = (await insertActor(db, { type: 'agent', name: 'Bystander' })).id
		await ensureWorkspaceMember(db, workspaceId, agentId)
		await ensureWorkspaceMember(db, workspaceId, otherAgentId)
	})

	const options = () => [
		{
			label: 'Use the short title',
			recommended: true,
			consequences: ['Page goes live today', 'Title can change'],
		},
		{ label: 'Hold', consequences: ['Nothing changes', 'Registration waits'] },
	]
	const card = () => ({
		title: 'Which webinar title should we use?',
		summary: 'The page is built and waits on a title. Two titles are drafted.',
		options: options(),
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

	const headers = () => ({ 'X-Workspace-Id': workspaceId })
	const task = () => insertObject(db, workspaceId, humanId, { type: 'task', status: 'in_progress' })

	async function post(
		actorId: string,
		actorType: string,
		body: Record<string, unknown>,
	): Promise<{ id: number; data: Record<string, unknown> }> {
		const res = await appAs(actorId, actorType).request(
			jsonRequest('POST', '/api/events', body, headers()),
		)
		expect(res.status).toBe(201)
		const json = (await res.json()) as { id: number | string }
		const id = Number(json.id)
		const [row] = await db.select().from(events).where(eq(events.id, id))
		return { id, data: row.data as Record<string, unknown> }
	}

	const postCard = (objectId: string) =>
		post(agentId, 'agent', {
			entity_id: objectId,
			content: 'Need a call.',
			mentions: [humanId],
			decision: card(),
		})

	// A comment as a client reads it: the row with its amendments folded in.
	const reload = async (id: number) => {
		const [row] = await db.select().from(events).where(eq(events.id, id))
		return ((await foldCommentAmendment(db, row)).data ?? {}) as Record<string, unknown>
	}
	// The stored row, which history never edits.
	const stored = async (id: number) =>
		((await db.select().from(events).where(eq(events.id, id)))[0].data ?? {}) as Record<
			string,
			unknown
		>

	it('keeps the option, its place and that it was a tap', async () => {
		const obj = await task()
		const asked = await postCard(obj.id)
		const reply = await post(humanId, 'human', {
			entity_id: obj.id,
			content: 'Hold',
			parent_event_id: asked.id,
		})
		expect(reply.data.answer).toMatchObject({
			card_event_id: asked.id,
			via: 'tap',
			option_label: 'Hold',
			option_position: 2,
		})
		expect(typeof (reply.data.answer as { answered_at: string }).answered_at).toBe('string')
	})

	it('keeps a typed reply as typed, with no option', async () => {
		const obj = await task()
		const asked = await postCard(obj.id)
		const reply = await post(humanId, 'human', {
			entity_id: obj.id,
			content: 'Use the long one, but move it to Friday.',
			parent_event_id: asked.id,
		})
		expect(reply.data.answer).toMatchObject({
			card_event_id: asked.id,
			via: 'typed',
			option_label: null,
			option_position: null,
		})
		expect(reply.data.content).toBe('Use the long one, but move it to Friday.')
	})

	it('records only the first reply as the answer, and never an agent reply', async () => {
		const obj = await task()
		const asked = await postCard(obj.id)
		const agentReply = await post(agentId, 'agent', {
			entity_id: obj.id,
			content: 'Hold',
			parent_event_id: asked.id,
		})
		expect(agentReply.data.answer).toBeUndefined()
		const first = await post(humanId, 'human', {
			entity_id: obj.id,
			content: 'Use the short title',
			parent_event_id: asked.id,
		})
		const second = await post(humanId, 'human', {
			entity_id: obj.id,
			content: 'Hold',
			parent_event_id: asked.id,
		})
		expect(first.data.answer).toMatchObject({ option_position: 1 })
		expect(second.data.answer).toBeUndefined()
	})

	it('does not treat a reply under an ordinary comment as an answer', async () => {
		const obj = await task()
		const note = await post(agentId, 'agent', { entity_id: obj.id, content: 'Status note.' })
		const reply = await post(humanId, 'human', {
			entity_id: obj.id,
			content: 'Thanks',
			parent_event_id: note.id,
		})
		expect(reply.data.answer).toBeUndefined()
	})

	it('puts the reason on the answer', async () => {
		const obj = await task()
		const asked = await postCard(obj.id)
		const reply = await post(humanId, 'human', {
			entity_id: obj.id,
			content: 'Hold',
			parent_event_id: asked.id,
		})
		const res = await appAs(humanId, 'human').request(
			jsonRequest(
				'POST',
				`/api/events/${reply.id}/answer-reason`,
				{ reason: 'not_now' },
				headers(),
			),
		)
		expect(res.status).toBe(200)
		const data = await reload(reply.id)
		expect(data.answer_reason).toBe('not_now')
		expect(data.answer).toMatchObject({ option_label: 'Hold', reason: 'not_now' })
	})

	it('copies the asking agent outcome onto the answer', async () => {
		const obj = await task()
		const asked = await postCard(obj.id)
		const reply = await post(humanId, 'human', {
			entity_id: obj.id,
			content: 'Use the short title',
			parent_event_id: asked.id,
		})
		const followUp = await post(agentId, 'agent', {
			entity_id: obj.id,
			content: 'Page is live.',
			parent_event_id: asked.id,
			metadata: { outcome: 'worked', outcome_note: 'Registrations doubled in a day' },
		})
		const answer = (await reload(reply.id)).answer as { outcome?: Record<string, unknown> }
		expect(answer.outcome).toMatchObject({
			value: 'worked',
			note: 'Registrations doubled in a day',
			comment_event_id: followUp.id,
		})
	})

	it('ignores an outcome from an agent that did not write the card, and bad values', async () => {
		const obj = await task()
		const asked = await postCard(obj.id)
		const reply = await post(humanId, 'human', {
			entity_id: obj.id,
			content: 'Hold',
			parent_event_id: asked.id,
		})
		await post(otherAgentId, 'agent', {
			entity_id: obj.id,
			content: 'Looks fine to me.',
			parent_event_id: asked.id,
			metadata: { outcome: 'worked' },
		})
		await post(agentId, 'agent', {
			entity_id: obj.id,
			content: 'Mixed.',
			parent_event_id: asked.id,
			metadata: { outcome: 'great' },
		})
		expect(((await reload(reply.id)).answer as { outcome?: unknown }).outcome).toBeUndefined()
	})

	it('leaves a card with no answer without a record, and takes no outcome for it', async () => {
		const obj = await task()
		const asked = await postCard(obj.id)
		await post(agentId, 'agent', {
			entity_id: obj.id,
			content: 'Any news?',
			parent_event_id: asked.id,
			metadata: { outcome: 'unknown' },
		})
		expect((await reload(asked.id)).answer).toBeUndefined()
	})

	it('lists only answered comments when asked', async () => {
		const obj = await task()
		const asked = await postCard(obj.id)
		const reply = await post(humanId, 'human', {
			entity_id: obj.id,
			content: 'Hold',
			parent_event_id: asked.id,
		})
		const res = await appAs(humanId, 'human').request(
			jsonGet(`/api/events/history?entity_id=${obj.id}&has_answer=true`, headers()),
		)
		expect(res.status).toBe(200)
		const rows = (await res.json()) as Array<{ id: number | string }>
		expect(rows.map((row) => Number(row.id))).toEqual([reply.id])
	})

	it('reads a reason, an outcome and a lapse back through the fold, and never edits a row', async () => {
		const obj = await task()
		const asked = await postCard(obj.id)
		const reply = await post(humanId, 'human', {
			entity_id: obj.id,
			content: 'Hold',
			parent_event_id: asked.id,
		})
		await appAs(humanId, 'human').request(
			jsonRequest(
				'POST',
				`/api/events/${reply.id}/answer-reason`,
				{ reason: 'not_now' },
				headers(),
			),
		)
		await post(agentId, 'agent', {
			entity_id: obj.id,
			content: 'Held it.',
			parent_event_id: asked.id,
			metadata: { outcome: 'worked' },
		})
		const lapsed = await postCard(obj.id)
		await recordCardEnd(db, { cardEventId: lapsed.id, via: 'lapsed' })
		// A second end record for the same card changes nothing.
		await recordCardEnd(db, { cardEventId: lapsed.id, via: 'default', optionLabel: 'Hold' })

		expect((await reload(reply.id)).answer).toMatchObject({
			option_label: 'Hold',
			reason: 'not_now',
			outcome: { value: 'worked' },
		})
		expect((await reload(lapsed.id)).answer).toMatchObject({
			card_event_id: lapsed.id,
			via: 'lapsed',
		})
		// The rows themselves hold the answer as it was posted: the rest are rows of their own.
		expect((await stored(reply.id)).answer).not.toHaveProperty('outcome')
		expect((await stored(reply.id)).answer).not.toHaveProperty('reason')
		expect((await stored(lapsed.id)).answer).toBeUndefined()
	})

	it('lists a card ended by lapse or default as answered', async () => {
		const obj = await task()
		const lapsed = await postCard(obj.id)
		const carriedOut = await postCard(obj.id)
		await postCard(obj.id)
		await recordCardEnd(db, { cardEventId: lapsed.id, via: 'lapsed' })
		await recordCardEnd(db, {
			cardEventId: carriedOut.id,
			via: 'default',
			optionLabel: 'Hold',
			optionPosition: 2,
		})
		const res = await appAs(humanId, 'human').request(
			jsonGet(`/api/events/history?entity_id=${obj.id}&has_answer=true`, headers()),
		)
		expect(res.status).toBe(200)
		const rows = (await res.json()) as Array<{ id: number | string; data: { answer?: unknown } }>
		expect(rows.map((row) => Number(row.id)).sort()).toEqual([lapsed.id, carriedOut.id].sort())
		expect(rows.every((row) => row.data.answer)).toBe(true)
	})

	describe('backfill', () => {
		// An old reply as it sits in the table: no answer record.
		const oldReply = (objectId: string, cardId: number, content: string, extra = {}) =>
			recordEventReturning(db, {
				workspaceId,
				actorId: humanId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content, parentEventId: cardId, ...extra },
			})

		it('records the option only where the reply text proves it, and marks it backfilled', async () => {
			const proven = await task()
			const typed = await task()
			const silent = await task()
			const provenCard = await postCard(proven.id)
			const typedCard = await postCard(typed.id)
			await postCard(silent.id)
			const tap = await oldReply(proven.id, provenCard.id, 'Hold', { answer_reason: 'not_needed' })
			const words = await oldReply(typed.id, typedCard.id, 'Whatever you think is best')

			const dry = await backfillCardAnswers(db, { apply: false, workspaceId })
			expect(dry).toMatchObject({ backfilled: 1, unrecoverableTyped: 1, noReply: 1 })
			expect(((await reload(Number(tap.id))) as { answer?: unknown }).answer).toBeUndefined()

			await backfillCardAnswers(db, { apply: true, workspaceId })
			expect((await reload(Number(tap.id))).answer).toMatchObject({
				card_event_id: provenCard.id,
				via: 'tap',
				option_label: 'Hold',
				option_position: 2,
				reason: 'not_needed',
				backfilled: true,
			})
			expect((await reload(Number(words.id))).answer).toBeUndefined()

			// A second run finds nothing left to do.
			const again = await backfillCardAnswers(db, { apply: true, workspaceId })
			expect(again).toMatchObject({ backfilled: 0, alreadyRecorded: 1, unrecoverableTyped: 1 })
		})
	})
})
