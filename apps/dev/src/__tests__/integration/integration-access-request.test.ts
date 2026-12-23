import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	events,
	agentChatGrants,
	agentGrants,
	conversations,
	integrations,
	messages,
	sessions,
	workspaceMembers,
} from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { createApiError, formatZodError } from '../../lib/errors'
import { insertActor, insertAgentGrant, insertSession, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

const { default: sessionsRoutes } = await import('../../routes/sessions')
const { default: grantsRoutes } = await import('../../routes/integrations-grants')

/**
 * An agent asks for access to an integration that is connected but not allowed for it:
 * request_integration_access (a card) -> the person allows it (the agent's own grant, then a
 * restart). Against real Postgres: the grant, the audit row and the card are all writes.
 */

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		workspaceRole?: string
		sessionManager: Record<string, ReturnType<typeof vi.fn>>
	}
}

const stopSession = vi.fn(async () => {})
const findActive = vi.fn(async () => null)

function appFor(actorId: string, actorType: 'human' | 'agent') {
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
		c.set('actorType', actorType)
		c.set('sessionManager', {
			stopSession,
			findConversationSessionAnyActive: findActive,
			createSession: vi.fn(),
			writeInput: vi.fn(),
		} as unknown as Env['Variables']['sessionManager'])
		await next()
	})
	app.route('/api/sessions', sessionsRoutes)
	app.route('/api/integrations', grantsRoutes as never)
	return app
}

async function setup() {
	const human = getTestActorId()
	const ws = await insertWorkspace(db, human)
	const agent = await insertActor(db, { type: 'agent' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: ws.id, actorId: agent.id, role: 'member' })
	const [conversation] = await db
		.insert(conversations)
		.values({ workspaceId: ws.id, title: 'Chat', createdBy: human })
		.returning()
	const session = await insertSession(db, ws.id, agent.id, human, {
		interactive: true,
		conversationId: conversation.id,
		status: 'running',
	})
	const integration = async (over: Record<string, unknown> = {}) =>
		(
			await db
				.insert(integrations)
				.values({
					workspaceId: ws.id,
					provider: 'slack',
					status: 'active',
					credentials: 'x',
					defaultAgentAccess: 'none',
					createdBy: human,
					...over,
				})
				.returning()
		)[0]
	return { human, ws, agent, conversation, session, integration }
}
type Setup = Awaited<ReturnType<typeof setup>>

const H = (workspaceId: string) => ({ 'X-Workspace-Id': workspaceId })

const card = (s: Setup, body: unknown, sessionId = s.session.id, as = s.agent.id) =>
	appFor(as, 'agent').request(
		jsonRequest('POST', `/api/sessions/${sessionId}/integration-access-card`, body, H(s.ws.id)),
	)

const grantsOf = (integrationId: string) =>
	db.select().from(agentGrants).where(eq(agentGrants.integrationId, integrationId))

describe('POST /sessions/:id/integration-access-card (Integration)', () => {
	it('posts a card as the agent naming the integration and level, and changes no access', async () => {
		const s = await setup()
		const slack = await s.integration()

		const res = await card(s, {
			integration_id: slack.id,
			level: 'read_write',
			reason: 'To post the summary.',
		})

		expect(res.status).toBe(200)
		const out = (await res.json()) as {
			posted: boolean
			already_granted: boolean
			message_id: number
		}
		expect(out).toMatchObject({ posted: true, already_granted: false })
		const rows = await db
			.select()
			.from(messages)
			.where(eq(messages.conversationId, s.conversation.id))
		expect(rows).toHaveLength(1)
		expect(rows[0]?.actorId).toBe(s.agent.id)
		expect(rows[0]?.id).toBe(out.message_id)
		expect(
			(rows[0]?.metadata as { integration_access_request?: unknown }).integration_access_request,
		).toEqual({
			session_id: s.session.id,
			integration_id: slack.id,
			provider: 'slack',
			display_name: 'Slack',
			level: 'read_write',
			asked_level: 'read_write',
			reason: 'To post the summary.',
		})
		// A card is a question: the agent's access is exactly what it was.
		expect(await grantsOf(slack.id)).toEqual([])
	})

	it('shows the mailbox address on a Gmail card and never a provider id on any other card', async () => {
		const s = await setup()
		const accountOf = async (messageId: number) => {
			const [row] = await db.select().from(messages).where(eq(messages.id, messageId))
			return (row?.metadata as { integration_access_request?: { account?: string } })
				.integration_access_request?.account
		}
		const post = async (integrationId: string) =>
			(
				(await (await card(s, { integration_id: integrationId, level: 'read' })).json()) as {
					message_id: number
				}
			).message_id

		const gmail = await s.integration({ provider: 'gmail', externalId: 'sebastian@example.com' })
		expect(await accountOf(await post(gmail.id))).toBe('sebastian@example.com')

		// A provider whose external id is an installation or workspace id has no address to show.
		const slack = await s.integration({ provider: 'slack', externalId: 'T0123ABCD' })
		expect(await accountOf(await post(slack.id))).toBeUndefined()

		// A Gmail row whose id never resolved to an address leaves the row out.
		const unresolved = await s.integration({ provider: 'gmail', externalId: null })
		expect(await accountOf(await post(unresolved.id))).toBeUndefined()
		const notAnAddress = await s.integration({ provider: 'gmail', externalId: '12345' })
		expect(await accountOf(await post(notAnAddress.id))).toBeUndefined()
	})

	it('posts nothing when the agent already has that much, by default or by its own grant', async () => {
		const s = await setup()
		const byDefault = await s.integration({ defaultAgentAccess: 'read' })
		expect(
			await (await card(s, { integration_id: byDefault.id, level: 'read' })).json(),
		).toMatchObject({ posted: false, already_granted: true })
		const granted = await s.integration({ provider: 'linear' })
		await insertAgentGrant(db, {
			workspaceId: s.ws.id,
			integrationId: granted.id,
			actorId: s.agent.id,
			access: 'read_write',
		})
		expect(
			await (await card(s, { integration_id: granted.id, level: 'read' })).json(),
		).toMatchObject({
			posted: false,
			already_granted: true,
		})
		// Read is not enough for a request to write.
		expect(
			await (await card(s, { integration_id: byDefault.id, level: 'read_write' })).json(),
		).toMatchObject({ posted: true })
		const rows = await db
			.select()
			.from(messages)
			.where(eq(messages.conversationId, s.conversation.id))
		expect(rows).toHaveLength(1)
	})

	it('sends a saved key to the keychain tools, and 404s an integration that is not connected here', async () => {
		const s = await setup()
		const key = await s.integration({
			provider: 'custom',
			providerMode: 'byo_apikey',
			displayName: 'Stripe',
		})
		expect((await card(s, { integration_id: key.id, level: 'read_write' })).status).toBe(400)

		const revoked = await s.integration({ provider: 'linear', status: 'revoked' })
		expect((await card(s, { integration_id: revoked.id, level: 'read' })).status).toBe(404)
		const elsewhere = await setup()
		const foreign = await elsewhere.integration()
		expect((await card(s, { integration_id: foreign.id, level: 'read' })).status).toBe(404)
		expect(
			(await db.select().from(messages).where(eq(messages.conversationId, s.conversation.id)))
				.length,
		).toBe(0)
	})

	it('rejects a level it does not know, and a session that is not the caller’s', async () => {
		const s = await setup()
		const slack = await s.integration()
		expect((await card(s, { integration_id: slack.id, level: 'none' })).status).toBe(400)
		const other = await insertActor(db, { type: 'agent' })
		await db
			.insert(workspaceMembers)
			.values({ workspaceId: s.ws.id, actorId: other.id, role: 'member' })
		expect(
			(await card(s, { integration_id: slack.id, level: 'read' }, s.session.id, other.id)).status,
		).toBe(403)
	})

	it('answers 409 for a run with no chat', async () => {
		const s = await setup()
		const slack = await s.integration()
		const autonomous = await insertSession(db, s.ws.id, s.agent.id, s.human, { status: 'running' })
		expect((await card(s, { integration_id: slack.id, level: 'read' }, autonomous.id)).status).toBe(
			409,
		)
	})

	it('for a helper: posts in the chat it was started from, flagged for the helper, and marks it waiting', async () => {
		const s = await setup()
		const slack = await s.integration()
		const helper = await insertSession(db, s.ws.id, s.agent.id, s.human, {
			interactive: true,
			conversationId: null,
			status: 'running',
			config: { stop_on_result: true, ask_conversation_id: s.conversation.id },
		})

		const res = await card(s, { integration_id: slack.id, level: 'read' }, helper.id)

		expect(res.status).toBe(200)
		const out = (await res.json()) as { message_id: number }
		const rows = await db
			.select()
			.from(messages)
			.where(eq(messages.conversationId, s.conversation.id))
		expect(rows).toHaveLength(1)
		expect(
			(rows[0]?.metadata as { integration_access_request?: { reply_to_session?: boolean } })
				.integration_access_request?.reply_to_session,
		).toBe(true)
		const [row] = await db
			.select({ config: sessions.config })
			.from(sessions)
			.where(eq(sessions.id, helper.id))
		expect((row?.config as { awaiting?: { message_id: number } }).awaiting?.message_id).toBe(
			out.message_id,
		)
	})
})

describe('POST /integrations/:id/allow-access (Integration)', () => {
	const allow = (
		s: Setup,
		integrationId: string,
		body: unknown = { sessionId: s.session.id, level: 'read_write' },
		as: { id: string; type: 'human' | 'agent' } = { id: s.human, type: 'human' },
	) =>
		appFor(as.id, as.type).request(
			jsonRequest('POST', `/api/integrations/${integrationId}/allow-access`, body, H(s.ws.id)),
		)

	it('records when and by whom on the card for that integration, and leaves other cards alone', async () => {
		const s = await setup()
		const slack = await s.integration()
		const other = await s.integration({ provider: 'linear' })
		await card(s, { integration_id: slack.id, level: 'read_write' })
		await card(s, { integration_id: other.id, level: 'read' })
		const before = Date.now()

		expect((await allow(s, slack.id)).status).toBe(200)

		const rows = await db
			.select()
			.from(messages)
			.where(eq(messages.conversationId, s.conversation.id))
			.orderBy(messages.id)
		const resolved = rows.map(
			(r) => (r.metadata as { card_resolved?: Record<string, string> }).card_resolved,
		)
		expect(resolved[0]).toMatchObject({ by_actor_id: s.human, outcome: 'done' })
		expect(new Date(resolved[0]?.at ?? 0).getTime()).toBeGreaterThanOrEqual(before - 1000)
		expect(resolved[1]).toBeUndefined()
	})

	it('gives the agent whose session asked that level, audits it, and restarts that session', async () => {
		const s = await setup()
		const slack = await s.integration()
		stopSession.mockClear()
		// A real stop ends the session row, which the restart waits for.
		stopSession.mockImplementationOnce(async () => {
			await db.update(sessions).set({ status: 'user_stopped' }).where(eq(sessions.id, s.session.id))
		})
		findActive.mockResolvedValueOnce({ id: s.session.id, status: 'running' } as never)

		const res = await allow(s, slack.id)

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ actorId: s.agent.id, changed: true, relaunch: 'stopped' })
		expect((await grantsOf(slack.id)).map((g) => [g.actorId, g.access])).toEqual([
			[s.agent.id, 'read_write'],
		])
		expect(stopSession).toHaveBeenCalledWith(s.session.id)
		const ev = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, slack.id), eq(events.action, 'updated')))
		expect(ev.map((e) => e.data)).toContainEqual(
			expect.objectContaining({
				change: 'agent_grant',
				provider: 'slack',
				agent_id: s.agent.id,
				access_before: null,
				access_after: 'read_write',
				via: 'chat_card',
			}),
		)
	})

	it('gives it to the agent the person picked, audits that agent, and restarts that agent, not the asker', async () => {
		const s = await setup()
		const slack = await s.integration()
		const other = await insertActor(db, { type: 'agent' })
		await db
			.insert(workspaceMembers)
			.values({ workspaceId: s.ws.id, actorId: other.id, role: 'member' })
		const otherSession = await insertSession(db, s.ws.id, other.id, s.human, {
			interactive: true,
			conversationId: s.conversation.id,
			status: 'running',
		})
		stopSession.mockClear()
		findActive.mockClear()
		stopSession.mockImplementationOnce(async () => {
			await db
				.update(sessions)
				.set({ status: 'user_stopped' })
				.where(eq(sessions.id, otherSession.id))
		})
		findActive.mockResolvedValueOnce({ id: otherSession.id, status: 'running' } as never)

		const res = await allow(s, slack.id, {
			sessionId: s.session.id,
			level: 'read_write',
			agentId: other.id,
		})

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ actorId: other.id, changed: true, relaunch: 'stopped' })
		expect((await grantsOf(slack.id)).map((g) => [g.actorId, g.access])).toEqual([
			[other.id, 'read_write'],
		])
		// Looked for the picked agent's session in the chat, and stopped that one only.
		expect(findActive).toHaveBeenCalledWith(s.conversation.id, other.id, null)
		expect(stopSession).toHaveBeenCalledTimes(1)
		expect(stopSession).toHaveBeenCalledWith(otherSession.id)
		const ev = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, slack.id), eq(events.action, 'updated')))
		expect(ev.map((e) => e.data)).toContainEqual(
			expect.objectContaining({
				change: 'agent_grant',
				agent_id: other.id,
				session_id: s.session.id,
				via: 'chat_card',
			}),
		)
	})

	it('for a helper with another agent picked: gives it to that agent and leaves the helper running', async () => {
		const s = await setup()
		const slack = await s.integration()
		const other = await insertActor(db, { type: 'agent' })
		await db
			.insert(workspaceMembers)
			.values({ workspaceId: s.ws.id, actorId: other.id, role: 'member' })
		const helper = await insertSession(db, s.ws.id, s.agent.id, s.human, {
			interactive: true,
			conversationId: null,
			status: 'running',
			config: { stop_on_result: true, ask_conversation_id: s.conversation.id },
		})
		stopSession.mockClear()
		findActive.mockClear()

		const res = await allow(s, slack.id, {
			sessionId: helper.id,
			level: 'read_write',
			agentId: other.id,
		})

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ actorId: other.id, changed: true, relaunch: 'stopped' })
		expect((await grantsOf(slack.id)).map((g) => [g.actorId, g.access])).toEqual([
			[other.id, 'read_write'],
		])
		// The helper is the asker, not the agent that got the server: it is not stopped.
		expect(stopSession).not.toHaveBeenCalled()
		const [row] = await db
			.select({ status: sessions.status })
			.from(sessions)
			.where(eq(sessions.id, helper.id))
		expect(row?.status).toBe('running')
	})

	it('refuses a picked agent that is not an agent of this workspace, and an agent caller, and changes nothing', async () => {
		const s = await setup()
		const slack = await s.integration()
		const outsider = await insertActor(db, { type: 'agent' })
		const bad = await allow(s, slack.id, {
			sessionId: s.session.id,
			level: 'read_write',
			agentId: outsider.id,
		})
		expect(bad.status).toBe(400)
		const asAgent = await allow(
			s,
			slack.id,
			{ sessionId: s.session.id, level: 'read_write', agentId: s.agent.id },
			{ id: s.agent.id, type: 'agent' },
		)
		expect(asAgent.status).toBe(403)
		const inChat = await allow(s, slack.id, {
			sessionId: s.session.id,
			level: 'read_write',
			scope: 'chat',
			agentId: s.agent.id,
		})
		expect(inChat.status).toBe(400)
		expect(await grantsOf(slack.id)).toEqual([])
	})

	it('can give read only, and leaves every other agent as it was', async () => {
		const s = await setup()
		const slack = await s.integration()
		const other = await insertActor(db, { type: 'agent' })
		await db
			.insert(workspaceMembers)
			.values({ workspaceId: s.ws.id, actorId: other.id, role: 'member' })

		expect((await allow(s, slack.id, { sessionId: s.session.id, level: 'read' })).status).toBe(200)

		expect((await grantsOf(slack.id)).map((g) => [g.actorId, g.access])).toEqual([
			[s.agent.id, 'read'],
		])
	})

	it('never narrows: an agent that already has this much keeps its access and is not restarted', async () => {
		const s = await setup()
		const slack = await s.integration()
		await insertAgentGrant(db, {
			workspaceId: s.ws.id,
			integrationId: slack.id,
			actorId: s.agent.id,
			access: 'read_write',
		})
		stopSession.mockClear()

		const res = await allow(s, slack.id, { sessionId: s.session.id, level: 'read' })

		expect(await res.json()).toMatchObject({ changed: false })
		expect((await grantsOf(slack.id)).map((g) => g.access)).toEqual(['read_write'])
		expect(stopSession).not.toHaveBeenCalled()
	})

	it('is refused for an agent caller and for a member who did not connect it, and changes nothing', async () => {
		const s = await setup()
		const slack = await s.integration()
		expect((await allow(s, slack.id, undefined, { id: s.agent.id, type: 'agent' })).status).toBe(
			403,
		)
		const stranger = await insertActor(db, { type: 'human' })
		await db
			.insert(workspaceMembers)
			.values({ workspaceId: s.ws.id, actorId: stranger.id, role: 'member' })
		expect((await allow(s, slack.id, undefined, { id: stranger.id, type: 'human' })).status).toBe(
			403,
		)
		expect(await grantsOf(slack.id)).toEqual([])
	})

	it('is for a connected integration with levels: not a saved key, not a revoked one, not another workspace’s session', async () => {
		const s = await setup()
		const key = await s.integration({
			provider: 'custom',
			providerMode: 'byo_apikey',
			displayName: 'Stripe',
		})
		expect((await allow(s, key.id)).status).toBe(400)
		const revoked = await s.integration({ provider: 'linear', status: 'revoked' })
		expect((await allow(s, revoked.id)).status).toBe(409)
		const slack = await s.integration({ provider: 'posthog' })
		const elsewhere = await setup()
		expect(
			(await allow(s, slack.id, { sessionId: elsewhere.session.id, level: 'read' })).status,
		).toBe(404)
		expect(await grantsOf(slack.id)).toEqual([])
		expect(await grantsOf(key.id)).toEqual([])
	})

	it('rejects a level it does not know', async () => {
		const s = await setup()
		const slack = await s.integration()
		expect((await allow(s, slack.id, { sessionId: s.session.id, level: 'admin' })).status).toBe(400)
		expect(await grantsOf(slack.id)).toEqual([])
	})
})

describe('POST /integrations/:id/decline-from-chat (Integration)', () => {
	const decline = (
		s: Setup,
		integrationId: string,
		body: unknown = { sessionId: s.session.id },
		as: { id: string; type: 'human' | 'agent' } = { id: s.human, type: 'human' },
	) =>
		appFor(as.id, as.type).request(
			jsonRequest('POST', `/api/integrations/${integrationId}/decline-from-chat`, body, H(s.ws.id)),
		)

	const cardRows = (integrationId: string) =>
		db
			.select()
			.from(events)
			.where(and(eq(events.entityId, integrationId), eq(events.action, 'updated')))
			.then((rows) =>
				rows.filter((e) => (e.data as { change?: string }).change === 'chat_access_card'),
			)

	it('writes one declined row with the session, agent and conversation, and grants nothing', async () => {
		const s = await setup()
		const slack = await s.integration()
		stopSession.mockClear()

		const res = await decline(s, slack.id)

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ actorId: s.agent.id })
		const rows = await cardRows(slack.id)
		expect(rows).toHaveLength(1)
		expect(rows[0]?.data).toMatchObject({
			change: 'chat_access_card',
			outcome: 'declined',
			provider: 'slack',
			session_id: s.session.id,
			agent_id: s.agent.id,
			conversation_id: s.conversation.id,
		})
		expect(await grantsOf(slack.id)).toEqual([])
		expect(stopSession).not.toHaveBeenCalled()
	})

	it('writes a second row on a repeated press', async () => {
		const s = await setup()
		const slack = await s.integration()
		await decline(s, slack.id)
		await decline(s, slack.id)
		expect(await cardRows(slack.id)).toHaveLength(2)
	})

	it('is refused for a plain member and for an agent, and writes no row', async () => {
		const s = await setup()
		const slack = await s.integration()
		const stranger = await insertActor(db, { type: 'human' })
		await db
			.insert(workspaceMembers)
			.values({ workspaceId: s.ws.id, actorId: stranger.id, role: 'member' })
		expect((await decline(s, slack.id, undefined, { id: stranger.id, type: 'human' })).status).toBe(
			403,
		)
		expect((await decline(s, slack.id, undefined, { id: s.agent.id, type: 'agent' })).status).toBe(
			403,
		)
		expect(await cardRows(slack.id)).toEqual([])
	})

	it('404s a session from another workspace and writes no row', async () => {
		const s = await setup()
		const slack = await s.integration()
		const elsewhere = await setup()
		expect((await decline(s, slack.id, { sessionId: elsewhere.session.id })).status).toBe(404)
		expect(await cardRows(slack.id)).toEqual([])
	})
})

describe('DELETE /integrations/:id/chat-grants/:grantId (Integration)', () => {
	const remove = (
		s: Setup,
		integrationId: string,
		grantId: string,
		as: { id: string; type: 'human' | 'agent' } = { id: s.human, type: 'human' },
	) =>
		appFor(as.id, as.type).request(
			jsonRequest(
				'DELETE',
				`/api/integrations/${integrationId}/chat-grants/${grantId}`,
				undefined,
				H(s.ws.id),
			),
		)

	const chatGrantsOf = (integrationId: string) =>
		db.select().from(agentChatGrants).where(eq(agentChatGrants.integrationId, integrationId))

	const grantFor = async (s: Setup, integrationId: string) =>
		(
			await db
				.insert(agentChatGrants)
				.values({
					workspaceId: s.ws.id,
					integrationId,
					actorId: s.agent.id,
					conversationId: s.conversation.id,
					createdBy: s.human,
				})
				.returning()
		)[0]

	it('deletes that one grant, leaves the others, and writes an audit row', async () => {
		const s = await setup()
		const slack = await s.integration()
		const [other] = await db
			.insert(conversations)
			.values({ workspaceId: s.ws.id, title: 'Other chat', createdBy: s.human })
			.returning()
		const keep = (
			await db
				.insert(agentChatGrants)
				.values({
					workspaceId: s.ws.id,
					integrationId: slack.id,
					actorId: s.agent.id,
					conversationId: other.id,
					createdBy: s.human,
				})
				.returning()
		)[0]
		const gone = await grantFor(s, slack.id)

		const res = await remove(s, slack.id, gone.id)

		expect(res.status).toBe(200)
		expect((await chatGrantsOf(slack.id)).map((g) => g.id)).toEqual([keep.id])
		const ev = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, slack.id), eq(events.action, 'updated')))
		expect(ev.map((e) => e.data)).toContainEqual(
			expect.objectContaining({
				change: 'agent_grant',
				agent_id: s.agent.id,
				via: 'settings',
				scope: 'chat',
				conversation_id: s.conversation.id,
			}),
		)
	})

	it('is refused for a plain member and an agent, and removes nothing', async () => {
		const s = await setup()
		const slack = await s.integration()
		const grant = await grantFor(s, slack.id)
		const stranger = await insertActor(db, { type: 'human' })
		await db
			.insert(workspaceMembers)
			.values({ workspaceId: s.ws.id, actorId: stranger.id, role: 'member' })
		expect((await remove(s, slack.id, grant.id, { id: stranger.id, type: 'human' })).status).toBe(
			403,
		)
		expect((await remove(s, slack.id, grant.id, { id: s.agent.id, type: 'agent' })).status).toBe(
			403,
		)
		expect(await chatGrantsOf(slack.id)).toHaveLength(1)
	})

	it('404s a grant that belongs to another integration', async () => {
		const s = await setup()
		const slack = await s.integration()
		const linear = await s.integration({ provider: 'linear' })
		const grant = await grantFor(s, slack.id)
		expect((await remove(s, linear.id, grant.id)).status).toBe(404)
		expect(await chatGrantsOf(slack.id)).toHaveLength(1)
	})
})
