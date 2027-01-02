import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { conversationParticipants, messages, workspaceMembers } from '@maskin/db/schema'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { captureMock } = vi.hoisted(() => ({ captureMock: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../lib/analytics/posthog', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/analytics/posthog')>()),
	capturePosthogEvent: captureMock,
}))

import { insertActor, insertConversation, insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

const { default: approvalRoutes } = await import('../../routes/object-approvals')

/**
 * A person accepting or turning down a draft declaration is one flow_step of the
 * product_compliance flow, against real Postgres. Every other draft kind sends nothing.
 */

beforeEach(() => {
	captureMock.mockClear()
})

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

const flowSteps = () => captureMock.mock.calls.filter((call) => call[0] === 'flow_step')

const SECRET_TEXT = 'Supplier Acme certifies the batch contains no lead.'

async function setup(kind: string) {
	const human = getTestActorId()
	const workspace = await insertWorkspace(db, human)
	const agent = await insertActor(db, { type: 'agent', name: 'Test Packaging Agent' })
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
	const draft = await insertObject(db, workspace.id, agent.id, {
		type: 'task',
		status: 'todo',
		content: SECRET_TEXT,
		metadata:
			kind === 'email'
				? { kind, to: 'Ada Lovelace <ada@example.com>', subject: 'Declaration' }
				: { kind },
		createdAt: t0,
		updatedAt: t0,
	})
	if (!draft) throw new Error('draft was not inserted')
	return { human, workspace, agent, conversation, draft, t0 }
}

type Setup = Awaited<ReturnType<typeof setup>>

/** The agent shows the draft at +1, the person answers at +2. */
async function shownAndAnswered(s: Setup, answer: string) {
	const at = (n: number) => new Date(s.t0.getTime() + n * 60_000)
	await db.insert(messages).values({
		conversationId: s.conversation.id,
		actorId: s.agent.id,
		content: `Here is the draft:\n\nhttps://maskin.io/${s.workspace.id}/objects/${s.draft.id}`,
		kind: 'message',
		createdAt: at(1),
	})
	const [reply] = await db
		.insert(messages)
		.values({
			conversationId: s.conversation.id,
			actorId: s.human,
			content: answer,
			kind: 'message',
			createdAt: at(2),
		})
		.returning()
	if (!reply) throw new Error('message was not inserted')
	return reply
}

const post = (s: Setup, caller: string, path: string, body: unknown) =>
	appFor(caller).request(`/api/objects/${s.draft.id}/${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	})

describe('product_compliance: accepted and rejected drafts', () => {
	it('sends one draft_accepted for a declaration approved with the button, ids and names only', async () => {
		const s = await setup('compliance_declaration')

		const res = await post(s, s.human, 'approval', {})

		expect(res.status).toBe(200)
		const steps = flowSteps()
		expect(steps).toHaveLength(1)
		const [, distinctId, props] = steps[0] as [string, string, Record<string, unknown>]
		expect(distinctId).toBe(s.human)
		expect(props).toMatchObject({
			flow: 'product_compliance',
			step: 'draft_accepted',
			flow_id: s.draft.id,
			surface: 'backend',
			workspace_id: s.workspace.id,
		})
		expect(JSON.stringify(props)).not.toContain('Acme')
	})

	it('counts a draft once by flow_id when it is approved again', async () => {
		const s = await setup('compliance_declaration')

		await post(s, s.human, 'approval', {})
		await post(s, s.human, 'approval', {})

		const ids = new Set(flowSteps().map((call) => (call[2] as { flow_id: string }).flow_id))
		expect(ids).toEqual(new Set([s.draft.id]))
	})

	it('sends one draft_accepted when a person says yes in a chat', async () => {
		const s = await setup('compliance_declaration')
		const yes = await shownAndAnswered(s, 'looks right, approved')

		const res = await post(s, s.agent.id, 'chat-approval', { message_id: yes.id })

		expect(res.status).toBe(200)
		expect(flowSteps().map((call) => (call[2] as { step: string }).step)).toEqual([
			'draft_accepted',
		])
	})

	it('sends draft_rejected, and no draft_accepted, when a person says no in a chat', async () => {
		const s = await setup('compliance_declaration')
		const no = await shownAndAnswered(s, 'no, not like this')

		const res = await post(s, s.agent.id, 'chat-rejection', { message_id: no.id })

		expect(res.status).toBe(200)
		const steps = flowSteps()
		expect(steps).toHaveLength(1)
		expect(steps[0]?.[2]).toMatchObject({
			flow: 'product_compliance',
			step: 'draft_rejected',
			flow_id: s.draft.id,
		})
		expect(JSON.stringify(steps[0]?.[2])).not.toContain('Acme')

		// The same message again is not counted a second time.
		await post(s, s.agent.id, 'chat-rejection', { message_id: no.id })
		expect(flowSteps()).toHaveLength(1)
	})

	it('sends no flow event for an email approved with the button, in a chat, or turned down', async () => {
		const s = await setup('email')
		await post(s, s.human, 'approval', {})
		const yes = await shownAndAnswered(s, 'send it')
		await post(s, s.agent.id, 'chat-approval', { message_id: yes.id })

		const t = await setup('email')
		const no = await shownAndAnswered(t, 'no')
		const rejected = await post(t, t.agent.id, 'chat-rejection', { message_id: no.id })

		expect(rejected.status).toBe(200)
		expect(flowSteps()).toHaveLength(0)
	})
})
