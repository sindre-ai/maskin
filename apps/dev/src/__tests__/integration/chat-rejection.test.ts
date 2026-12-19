import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	events,
	conversationParticipants,
	messages,
	objects,
	workspaceMembers,
} from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { insertActor, insertConversation, insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

const { default: approvalRoutes } = await import('../../routes/object-approvals')

/**
 * A person's "no" in a chat stored as a rejection on the draft, against real Postgres. The checks
 * on the message are the ones approve_draft_from_chat has (chat-approval.test.ts proves them for
 * the yes); this file proves the no goes through them and what it leaves behind.
 */

function appFor(actorId: string) {
	const app = new OpenAPIHono<{ Variables: { db: Database; actorId: string } }>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		await next()
	})
	app.route('/api/objects', approvalRoutes as never)
	return app
}

const minutes = (base: Date, n: number) => new Date(base.getTime() + n * 60_000)

/** A person, an agent, a chat they are both in, and an email draft last edited at T0. */
async function setup() {
	const human = getTestActorId()
	const workspace = await insertWorkspace(db, human)
	const agent = await insertActor(db, { type: 'agent', name: 'Test Developer' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: workspace.id, actorId: agent.id, role: 'member' })
	const conversation = await insertConversation(db, workspace.id, human)
	if (!conversation) throw new Error('conversation was not inserted')
	await db.insert(conversationParticipants).values([
		{ conversationId: conversation.id, actorId: human },
		{ conversationId: conversation.id, actorId: agent.id },
	])
	const t0 = new Date(Date.now() - 60 * 60_000)
	const email = await insertObject(db, workspace.id, agent.id, {
		type: 'task',
		status: 'todo',
		content: 'Hi Ada,\n\nThursday works.',
		metadata: { kind: 'email', to: 'Ada Lovelace <ada@example.com>', subject: 'Thursday' },
		createdAt: t0,
		updatedAt: t0,
	})
	if (!email) throw new Error('email was not inserted')
	return { human, workspace, agent, conversation, email, t0 }
}

type Setup = Awaited<ReturnType<typeof setup>>

async function say(s: Setup, actorId: string, content: string, at: number) {
	const [row] = await db
		.insert(messages)
		.values({
			conversationId: s.conversation.id,
			actorId,
			content,
			kind: 'message',
			createdAt: minutes(s.t0, at),
		})
		.returning()
	if (!row) throw new Error('message was not inserted')
	return row
}

const link = (s: Setup) =>
	`Here is the draft:\n\nhttps://maskin.io/${s.workspace.id}/objects/${s.email.id}`

/** The agent shows the draft at +1, the person says no at +2. */
async function shownAndAnswered(s: Setup) {
	await say(s, s.agent.id, link(s), 1)
	return say(s, s.human, 'no, do not send that', 2)
}

const reject = (
	s: Setup,
	messageId: number,
	extra: Record<string, unknown> = {},
	caller = s.agent.id,
) =>
	appFor(caller).request(`/api/objects/${s.email.id}/chat-rejection`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ message_id: messageId, ...extra }),
	})

const rejections = (s: Setup) =>
	db
		.select()
		.from(events)
		.where(
			and(
				eq(events.workspaceId, s.workspace.id),
				eq(events.entityId, s.email.id),
				eq(events.action, 'rejected'),
			),
		)

const approvals = (s: Setup) =>
	db
		.select()
		.from(events)
		.where(
			and(
				eq(events.workspaceId, s.workspace.id),
				eq(events.entityId, s.email.id),
				eq(events.action, 'approved'),
			),
		)

describe('reject_draft_from_chat: a person said no in the chat', () => {
	it('records the rejection under the person with the message, the chat and the reason', async () => {
		const s = await setup()
		const no = await shownAndAnswered(s)

		const res = await reject(s, no.id, { reason: 'wrong_ask' })

		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ already_rejected: false })
		const [event] = await rejections(s)
		expect(event?.actorId).toBe(s.human)
		expect(event?.data).toMatchObject({
			via: 'chat',
			kind: 'email',
			reason: 'wrong_ask',
			chat_message_id: no.id,
			conversation_id: s.conversation.id,
			requested_by_agent_id: s.agent.id,
		})
		// A no is a record: it grants nothing.
		expect(await approvals(s)).toHaveLength(0)
	})

	it('works without a reason, and the same message again adds no second rejection', async () => {
		const s = await setup()
		const no = await shownAndAnswered(s)

		expect((await reject(s, no.id)).status).toBe(200)
		const again = await reject(s, no.id)

		expect(again.status).toBe(200)
		expect(await again.json()).toMatchObject({ already_rejected: true })
		const stored = await rejections(s)
		expect(stored).toHaveLength(1)
		expect(stored[0]?.data).not.toHaveProperty('reason')
	})

	it('refuses a message an agent wrote', async () => {
		const s = await setup()
		await say(s, s.agent.id, link(s), 1)
		const claim = await say(s, s.agent.id, 'The person said no.', 2)

		const res = await reject(s, claim.id)

		expect(res.status).toBe(403)
		expect(await rejections(s)).toHaveLength(0)
	})

	it('refuses when the draft was not shown in the chat first', async () => {
		const s = await setup()
		const no = await say(s, s.human, 'no', 1)

		const res = await reject(s, no.id)

		expect(res.status).toBe(403)
		expect(await rejections(s)).toHaveLength(0)
	})

	it('refuses a message older than the last edit to the draft', async () => {
		const s = await setup()
		const no = await shownAndAnswered(s)
		await db
			.update(objects)
			.set({ content: 'Hi Ada,\n\nFriday instead.', updatedAt: minutes(s.t0, 3) })
			.where(eq(objects.id, s.email.id))

		const res = await reject(s, no.id)

		expect(res.status).toBe(403)
		expect(await rejections(s)).toHaveLength(0)
	})

	it('refuses when a person has written since', async () => {
		const s = await setup()
		const no = await shownAndAnswered(s)
		await say(s, s.human, 'actually, hold on', 3)

		const res = await reject(s, no.id)

		expect(res.status).toBe(403)
		expect(await rejections(s)).toHaveLength(0)
	})

	it('refuses a caller that is not an agent', async () => {
		const s = await setup()
		const no = await shownAndAnswered(s)

		const res = await reject(s, no.id, {}, s.human)

		expect(res.status).toBe(403)
		expect(await rejections(s)).toHaveLength(0)
	})

	it('refuses an object that is not a draft with a send tool, and a reason outside the list', async () => {
		const s = await setup()
		const no = await shownAndAnswered(s)
		const plain = await insertObject(db, s.workspace.id, s.agent.id, { type: 'task' })
		if (!plain) throw new Error('task was not inserted')

		const notDraft = await appFor(s.agent.id).request(`/api/objects/${plain.id}/chat-rejection`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ message_id: no.id }),
		})
		expect(notDraft.status).toBe(400)

		const badReason = await reject(s, no.id, { reason: 'because' })
		expect(badReason.status).toBe(400)
		expect(await rejections(s)).toHaveLength(0)
	})
})
