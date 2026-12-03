import { Hono } from 'hono'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const resolveCallerChat = vi.fn()
vi.mock('../../lib/integrations/chat-lift', () => ({
	resolveCallerChat: (...args: unknown[]) => resolveCallerChat(...args),
}))

import { judgePath, supportChatScope } from '../../middleware/support-chat-scope'

const WS = '11111111-1111-4111-8111-111111111111'
const AGENT = '22222222-2222-4222-8222-222222222222'
const SESSION = '33333333-3333-4333-8333-333333333333'
const OWN_CHAT = '44444444-4444-4444-8444-444444444444'
const OTHER_CHAT = '55555555-5555-4555-8555-555555555555'
const OTHER_SESSION = '66666666-6666-4666-8666-666666666666'
const SAME_CHAT_SESSION = '77777777-7777-4777-8777-777777777777'

// The one row the session lookup can return, set per test.
let sessionRow: { conversationId: string | null } | undefined
const db = {
	select: () => ({
		from: () => ({ where: () => ({ limit: async () => (sessionRow ? [sessionRow] : []) }) }),
	}),
} as never

function buildApp(isSupport = true, actorType = 'agent') {
	const isSupportChat = vi.fn(async () => isSupport)
	const app = new Hono<{ Variables: { actorId: string; actorType: string } }>()
	app.use('*', async (c, next) => {
		c.set('actorId', AGENT)
		c.set('actorType', actorType)
		await next()
	})
	app.use('/api/*', supportChatScope(db, isSupportChat))
	app.all('/api/*', (c) => c.json({ reached: c.req.path }))
	const call = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
		app.request(path, {
			method,
			headers: { 'x-workspace-id': WS, 'x-maskin-session-id': SESSION, ...headers },
		})
	return { call, isSupportChat }
}

beforeEach(() => {
	sessionRow = undefined
	resolveCallerChat.mockReset()
	resolveCallerChat.mockResolvedValue({ sessionId: SESSION, conversationId: OWN_CHAT })
})

describe('judgePath', () => {
	const scope = { conversationId: OWN_CHAT, sessionId: SESSION }
	it('allows only its own chat', () => {
		expect(judgePath(`/api/conversations/${OWN_CHAT}/messages`, {}, scope).verdict).toBe('allow')
		expect(judgePath(`/api/conversations/${OTHER_CHAT}/messages`, {}, scope).verdict).toBe('deny')
	})
	it('refuses chat lists, threads and search', () => {
		expect(judgePath('/api/conversations', {}, scope).verdict).toBe('deny')
		expect(judgePath('/api/conversations/threads', {}, scope).verdict).toBe('deny')
		expect(judgePath('/api/search', {}, scope).verdict).toBe('deny')
	})
	it('lets a session list read only its own chat', () => {
		expect(judgePath('/api/sessions', { conversation_id: OWN_CHAT }, scope).verdict).toBe('allow')
		expect(judgePath('/api/sessions', { conversation_id: OTHER_CHAT }, scope).verdict).toBe('deny')
		expect(judgePath('/api/sessions', {}, scope).verdict).toBe('deny')
		expect(judgePath('/api/sessions/active', {}, scope).verdict).toBe('deny')
	})
	it('allows its own session and asks for a check on any other', () => {
		expect(judgePath(`/api/sessions/${SESSION}/logs`, {}, scope).verdict).toBe('allow')
		expect(judgePath(`/api/sessions/${OTHER_SESSION}/logs`, {}, scope)).toEqual({
			verdict: 'check_session',
			sessionId: OTHER_SESSION,
		})
	})
	it('refuses reading notifications, the event feed and For You, but not writing to them', () => {
		expect(judgePath('/api/notifications', {}, scope).verdict).toBe('deny')
		expect(judgePath(`/api/notifications/${OTHER_CHAT}`, {}, scope).verdict).toBe('deny')
		expect(judgePath('/api/events/history', {}, scope).verdict).toBe('deny')
		expect(judgePath('/api/events', {}, scope, 'GET').verdict).toBe('deny')
		expect(judgePath('/api/events', {}, scope, 'POST').verdict).toBe('allow')
		expect(judgePath(`/api/notifications/${OTHER_CHAT}`, {}, scope, 'PATCH').verdict).toBe('allow')
		expect(judgePath('/api/for-you', {}, scope).verdict).toBe('deny')
		expect(judgePath('/api/for-you/recap', {}, scope).verdict).toBe('deny')
		expect(judgePath('/api/for-you/dismissals', {}, scope, 'POST').verdict).toBe('allow')
	})
	it('leaves other routes alone', () => {
		expect(judgePath('/api/objects', {}, scope).verdict).toBe('allow')
	})
})

describe('supportChatScope', () => {
	it('answers 404 for another customer chat and for the chat list', async () => {
		const { call } = buildApp()
		for (const path of [
			`/api/conversations/${OTHER_CHAT}`,
			`/api/conversations/${OTHER_CHAT}/messages`,
			`/api/conversations/${OTHER_CHAT}/files`,
			'/api/conversations',
			'/api/conversations/threads',
			'/api/search?q=password',
			'/api/notifications',
			`/api/notifications/${OTHER_CHAT}`,
			'/api/events/history?entity_type=conversation',
			'/api/for-you',
			`/api/for-you?for_actor_id=${OTHER_CHAT}`,
			'/api/for-you/recap?since=2026-12-01T00:00:00Z',
		]) {
			const res = await call(path)
			expect(res.status, path).toBe(404)
		}
	})

	it('still lets it post a comment, resolve a notification and dismiss a card', async () => {
		const { call } = buildApp()
		expect((await call('/api/events', {}, 'POST')).status).toBe(200)
		expect((await call(`/api/notifications/${OTHER_CHAT}`, {}, 'PATCH')).status).toBe(200)
		expect((await call('/api/for-you/dismissals', {}, 'POST')).status).toBe(200)
	})

	it('lets it read and post in its own chat', async () => {
		const { call } = buildApp()
		const res = await call(`/api/conversations/${OWN_CHAT}/messages`)
		expect(res.status).toBe(200)
	})

	it("refuses another chat's session logs, allows a session of its own chat", async () => {
		const { call } = buildApp()
		sessionRow = { conversationId: OTHER_CHAT }
		expect((await call(`/api/sessions/${OTHER_SESSION}/logs`)).status).toBe(404)
		sessionRow = { conversationId: OWN_CHAT }
		expect((await call(`/api/sessions/${SAME_CHAT_SESSION}/logs`)).status).toBe(200)
		sessionRow = undefined
		expect((await call(`/api/sessions/${OTHER_SESSION}/logs`)).status).toBe(404)
	})

	it('does nothing for a session that is not in a support chat', async () => {
		const { call, isSupportChat } = buildApp(false)
		const res = await call(`/api/conversations/${OTHER_CHAT}`)
		expect(res.status).toBe(200)
		expect(isSupportChat).toHaveBeenCalledOnce()
	})

	it('does nothing without a session header, for a session with no chat, or for a person', async () => {
		const noHeader = buildApp()
		const res1 = await noHeader.call(`/api/conversations/${OTHER_CHAT}`, {
			'x-maskin-session-id': '',
		})
		expect(res1.status).toBe(200)

		resolveCallerChat.mockResolvedValue(null)
		expect((await buildApp().call(`/api/conversations/${OTHER_CHAT}`)).status).toBe(200)

		const person = buildApp(true, 'human')
		expect((await person.call(`/api/conversations/${OTHER_CHAT}`)).status).toBe(200)
	})

	it('skips the lookups for routes that are not about chats', async () => {
		const { call, isSupportChat } = buildApp()
		const res = await call('/api/objects')
		expect(res.status).toBe(200)
		expect(resolveCallerChat).not.toHaveBeenCalled()
		expect(isSupportChat).not.toHaveBeenCalled()
	})

	it('names the session it checked against its own caller', async () => {
		const { call } = buildApp()
		await call(`/api/conversations/${OWN_CHAT}`)
		expect(resolveCallerChat).toHaveBeenCalledWith(db, SESSION, { workspaceId: WS, actorId: AGENT })
	})
})
