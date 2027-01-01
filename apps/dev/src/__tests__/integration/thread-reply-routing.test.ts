import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { conversationParticipants, messages, sessions, workspaceMembers } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { vi } from 'vitest'
import { createApiError, formatZodError } from '../../lib/errors'
import { configureSessionLifecycle } from '../../services/session-lifecycle'
import type { SessionManager } from '../../services/session-manager'
import { routeThreadReplyToSubSession } from '../../services/thread-reply-routing'
import { insertActor, insertSession, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

// The chat responder is replaced by a spy: this file is about who a thread reply is routed to,
// and the spy shows which agents the chat is told not to wake a second time.
vi.mock('../../services/conversation-responder', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/conversation-responder')>()),
	evaluateAndRespond: vi.fn().mockResolvedValue(undefined),
}))
const { evaluateAndRespond } = await import('../../services/conversation-responder')

const { default: conversationsRoutes } = await import('../../routes/conversations')

// A reply posted in the thread under a message that a sub-chat hangs from reaches that
// sub-chat's agent. Real Postgres, so the lookup of the sub-chat by its anchor message
// (sessions.spawned_by_message_id, no conversation of its own) is covered too.

type Env = {
	Variables: { db: Database; actorId: string; actorType: string; sessionManager: unknown }
}

function makeSessionManager() {
	return {
		createSession: vi.fn().mockResolvedValue({ id: crypto.randomUUID() }),
		findActiveConversationSession: vi.fn().mockResolvedValue(null),
		findConversationSessionAnyActive: vi.fn().mockResolvedValue(null),
		drainPendingConversationTurns: vi.fn().mockResolvedValue(undefined),
		writeInput: vi.fn().mockResolvedValue(undefined),
	}
}

function appFor(actorId: string, sessionManager: ReturnType<typeof makeSessionManager>) {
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
	configureSessionLifecycle({ db, sessionManager: sessionManager as unknown as SessionManager })
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		c.set('actorType', 'human')
		c.set('sessionManager', sessionManager)
		await next()
	})
	app.route('/api/conversations', conversationsRoutes)
	return app
}

describe('Thread replies reach the sub-chat in the thread', () => {
	let ownerId: string
	let replierId: string
	let agentId: string
	let workspaceId: string
	let conversationId: string
	let rootId: number
	let sessionManager: ReturnType<typeof makeSessionManager>
	const ws = () => ({ 'x-workspace-id': workspaceId })

	async function reply(actor: string, body: Record<string, unknown>) {
		return appFor(actor, sessionManager).request(
			jsonRequest('POST', `/api/conversations/${conversationId}/messages`, body, ws()),
		)
	}

	function subChat(overrides: Record<string, unknown> = {}) {
		return insertSession(db, workspaceId, agentId, ownerId, {
			interactive: true,
			status: 'running',
			conversationId: null,
			spawnedByMessageId: rootId,
			...overrides,
		})
	}

	beforeEach(async () => {
		vi.mocked(evaluateAndRespond).mockClear()
		sessionManager = makeSessionManager()
		ownerId = getTestActorId()
		workspaceId = (await insertWorkspace(db, ownerId)).id
		const replier = await insertActor(db, { type: 'human' })
		replierId = replier.id
		await db.insert(workspaceMembers).values({ workspaceId, actorId: replierId, role: 'member' })
		const agent = await insertActor(db, { type: 'agent' })
		agentId = agent.id
		const created = await appFor(ownerId, sessionManager).request(
			jsonRequest(
				'POST',
				'/api/conversations',
				{ title: 'Pipeline', participant_actor_ids: [replierId], initial_message: 'kick off' },
				ws(),
			),
		)
		conversationId = ((await created.json()) as { id: string }).id
		const [root] = await db
			.select()
			.from(messages)
			.where(eq(messages.conversationId, conversationId))
		rootId = root?.id as number
		sessionManager.writeInput.mockClear()
	})

	it('writes the reply into a running sub-chat', async () => {
		const session = await subChat()
		const res = await reply(replierId, {
			content: 'also check the invoices',
			thread_root_id: rootId,
		})
		expect(res.status).toBe(201)
		const body = (await res.json()) as { delivered_to_session?: Record<string, unknown> }
		expect(body.delivered_to_session).toEqual({ mode: 'live', session_id: session?.id })
		expect(sessionManager.writeInput).toHaveBeenCalledTimes(1)
		expect(sessionManager.writeInput).toHaveBeenCalledWith(
			session?.id,
			{ type: 'user', message: { role: 'user', content: 'also check the invoices' } },
			undefined,
			undefined,
			{ maskin_actor_id: replierId },
		)
	})

	it('still posts the reply in the thread', async () => {
		await subChat()
		const res = await reply(replierId, {
			content: 'also check the invoices',
			thread_root_id: rootId,
		})
		const posted = (await res.json()) as { id: number }
		const [row] = await db.select().from(messages).where(eq(messages.id, posted.id))
		expect(row?.threadRootId).toBe(rootId)
	})

	it('goes to the newest sub-chat of the thread', async () => {
		await subChat({ status: 'completed', createdAt: new Date(Date.now() - 60_000) })
		const newest = await subChat()
		const res = await reply(replierId, { content: 'next', thread_root_id: rootId })
		const body = (await res.json()) as { delivered_to_session?: { session_id: string } }
		expect(body.delivered_to_session?.session_id).toBe(newest?.id)
	})

	it('holds the reply for a sub-chat that is still starting and delivers it once it runs', async () => {
		const session = await subChat({ status: 'starting' })
		const res = await reply(replierId, { content: 'hello?', thread_root_id: rootId })
		expect(res.status).toBe(201)
		const body = (await res.json()) as {
			delivered_to_session?: { mode: string; session_id: string }
		}
		expect(body.delivered_to_session).toEqual({ mode: 'held', session_id: session?.id })
		expect(sessionManager.writeInput).not.toHaveBeenCalled()

		await db
			.update(sessions)
			.set({ status: 'running' })
			.where(eq(sessions.id, session?.id as string))
		await vi.waitFor(() => expect(sessionManager.writeInput).toHaveBeenCalledTimes(1), {
			timeout: 8_000,
		})
		expect(sessionManager.writeInput).toHaveBeenCalledWith(
			session?.id,
			{ type: 'user', message: { role: 'user', content: 'hello?' } },
			undefined,
			undefined,
			{ maskin_actor_id: replierId },
		)
	})

	it('reports a failed write instead of failing the post', async () => {
		await subChat()
		sessionManager.writeInput.mockRejectedValueOnce(new Error('stdin closed'))
		const res = await reply(replierId, { content: 'hello?', thread_root_id: rootId })
		expect(res.status).toBe(201)
		const body = (await res.json()) as { delivered_to_session?: { mode: string; reason: string } }
		expect(body.delivered_to_session).toMatchObject({
			mode: 'not_delivered',
			reason: 'stdin closed',
		})
	})

	it('leaves a top-level message alone even when a sub-chat hangs from it', async () => {
		await subChat()
		const res = await reply(replierId, { content: 'a new top-level message' })
		expect(res.status).toBe(201)
		const body = (await res.json()) as { delivered_to_session?: unknown }
		expect(body.delivered_to_session).toBeUndefined()
		expect(sessionManager.writeInput).not.toHaveBeenCalled()
	})

	it('does nothing when the thread holds no sub-chat', async () => {
		const res = await reply(replierId, { content: 'just people talking', thread_root_id: rootId })
		expect(res.status).toBe(201)
		const body = (await res.json()) as { delivered_to_session?: unknown }
		expect(body.delivered_to_session).toBeUndefined()
		expect(sessionManager.writeInput).not.toHaveBeenCalled()
	})

	it('ignores a chat session of the same conversation hung from the same message', async () => {
		await subChat({ conversationId })
		const res = await reply(replierId, { content: 'hi', thread_root_id: rootId })
		const body = (await res.json()) as { delivered_to_session?: unknown }
		expect(body.delivered_to_session).toBeUndefined()
		expect(sessionManager.writeInput).not.toHaveBeenCalled()
	})

	it('does not feed the sub-chat its own agent’s words back', async () => {
		await subChat()
		await db.insert(conversationParticipants).values({ conversationId, actorId: agentId })
		const res = await reply(agentId, { content: 'working on it', thread_root_id: rootId })
		expect(res.status).toBe(201)
		const body = (await res.json()) as { delivered_to_session?: unknown }
		expect(body.delivered_to_session).toBeUndefined()
		expect(sessionManager.writeInput).not.toHaveBeenCalled()
	})

	it('starts a follow-up when the sub-chat has ended', async () => {
		const ended = await subChat({ status: 'completed' })
		if (!ended) throw new Error('no session')
		const continueSession = vi.fn().mockResolvedValue({ sessionId: 'follow-up-id' })
		const delivery = await routeThreadReplyToSubSession(
			{ db, sessionManager: sessionManager as unknown as SessionManager, continueSession },
			{ workspaceId, rootMessageId: rootId, actorId: replierId, content: 'one more thing' },
		)
		expect(delivery).toEqual({
			agentId,
			delivery: {
				mode: 'continued',
				session_id: 'follow-up-id',
				previous_session_id: ended.id,
			},
		})
		expect(continueSession).toHaveBeenCalledWith(expect.objectContaining({ id: ended.id }), {
			workspaceId,
			actorId: replierId,
			content: 'one more thing',
		})
		expect(sessionManager.writeInput).not.toHaveBeenCalled()
	})

	it('reports it when the follow-up cannot be started', async () => {
		await subChat({ status: 'failed' })
		const continueSession = vi.fn().mockRejectedValue(new Error('over the cap'))
		const delivery = await routeThreadReplyToSubSession(
			{ db, sessionManager: sessionManager as unknown as SessionManager, continueSession },
			{ workspaceId, rootMessageId: rootId, actorId: replierId, content: 'again' },
		)
		expect(delivery?.delivery).toMatchObject({ mode: 'not_delivered', reason: 'over the cap' })
	})
	describe('who the reply is for', () => {
		let ccoId: string

		// An agent a comment mention woke: hung from the message to show its card, never started
		// as a sub-chat for this thread.
		function commentWoken(overrides: Record<string, unknown> = {}) {
			return subChat({
				config: { mention: { object_id: crypto.randomUUID(), comment_event_id: 1 } },
				...overrides,
			})
		}

		beforeEach(async () => {
			ccoId = (await insertActor(db, { type: 'agent' })).id
		})

		it('does not restart an ended run a comment woke when the reply tags someone else', async () => {
			const designerRun = await commentWoken({ status: 'completed' })
			const res = await reply(replierId, {
				content: 'do we have the right fields in place?',
				thread_root_id: rootId,
				metadata: { mentions: [ccoId] },
			})
			expect(res.status).toBe(201)
			const body = (await res.json()) as { delivered_to_session?: unknown }
			expect(body.delivered_to_session).toBeUndefined()
			const rows = await db.select().from(sessions).where(eq(sessions.actorId, agentId))
			expect(rows.map((r) => r.id)).toEqual([designerRun?.id])
			expect(sessionManager.writeInput).not.toHaveBeenCalled()
		})

		it('does not write an untagged reply into a run a comment woke', async () => {
			await commentWoken()
			const res = await reply(replierId, { content: 'thanks', thread_root_id: rootId })
			const body = (await res.json()) as { delivered_to_session?: unknown }
			expect(body.delivered_to_session).toBeUndefined()
			expect(sessionManager.writeInput).not.toHaveBeenCalled()
		})

		it('does not feed a real sub-chat a reply that tags another agent', async () => {
			await subChat()
			const res = await reply(replierId, {
				content: 'over to you',
				thread_root_id: rootId,
				metadata: { mentions: [ccoId] },
			})
			const body = (await res.json()) as { delivered_to_session?: unknown }
			expect(body.delivered_to_session).toBeUndefined()
			expect(sessionManager.writeInput).not.toHaveBeenCalled()
		})

		it('still reaches a real sub-chat when the reply tags its agent', async () => {
			const session = await subChat()
			const res = await reply(replierId, {
				content: 'also check the invoices',
				thread_root_id: rootId,
				metadata: { mentions: [agentId] },
			})
			const body = (await res.json()) as { delivered_to_session?: unknown }
			expect(body.delivered_to_session).toEqual({ mode: 'live', session_id: session?.id })
			expect(sessionManager.writeInput).toHaveBeenCalledTimes(1)
		})

		it('tells the chat not to wake the agent the reply was already delivered to', async () => {
			await subChat()
			await reply(replierId, {
				content: 'both of you',
				thread_root_id: rootId,
				metadata: { mentions: [agentId, ccoId] },
			})
			expect(sessionManager.writeInput).toHaveBeenCalledTimes(1)
			expect(evaluateAndRespond).toHaveBeenCalledWith(
				expect.objectContaining({ options: { skipAgentIds: [agentId] } }),
			)
		})

		it('leaves the chat to wake everyone when nothing was delivered', async () => {
			await reply(replierId, {
				content: 'just people talking',
				thread_root_id: rootId,
				metadata: { mentions: [ccoId] },
			})
			expect(evaluateAndRespond).toHaveBeenCalledWith(
				expect.not.objectContaining({ options: expect.anything() }),
			)
		})
	})
})
