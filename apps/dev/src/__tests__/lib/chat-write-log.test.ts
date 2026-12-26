import { Hono } from 'hono'
import { chatWriteLog, chatWriteTarget } from '../../lib/chat-write-log'
import { logger } from '../../lib/logger'

const CHAT = '11111111-1111-4111-8111-111111111111'
const FILE = '22222222-2222-4222-8222-222222222222'
const MESSAGE = '33333333-3333-4333-8333-333333333333'

describe('chatWriteTarget', () => {
	it('recognises the upload calls and takes the file id from the path', () => {
		expect(chatWriteTarget('POST', '/api/files')).toEqual({ kind: 'upload', fileId: undefined })
		expect(chatWriteTarget('POST', '/api/files/upload')?.kind).toBe('upload')
		expect(chatWriteTarget('PUT', `/api/files/${FILE}/upload`)).toEqual({
			kind: 'upload',
			fileId: FILE,
		})
		expect(chatWriteTarget('POST', `/api/files/uploads/${FILE}/complete`)?.fileId).toBe(FILE)
	})

	it('recognises the message write and retry with the chat id', () => {
		expect(chatWriteTarget('POST', `/api/conversations/${CHAT}/messages`)).toEqual({
			kind: 'message',
			conversationId: CHAT,
			messageId: undefined,
		})
		expect(chatWriteTarget('POST', `/api/conversations/${CHAT}/messages/${MESSAGE}/retry`)).toEqual(
			{
				kind: 'message',
				conversationId: CHAT,
				messageId: MESSAGE,
			},
		)
		expect(chatWriteTarget('POST', '/api/conversations')?.kind).toBe('message')
	})

	it('ignores reads and other routes', () => {
		expect(chatWriteTarget('GET', `/api/files/${FILE}`)).toBeNull()
		expect(chatWriteTarget('GET', `/api/conversations/${CHAT}/messages`)).toBeNull()
		expect(
			chatWriteTarget('POST', `/api/conversations/${CHAT}/messages/${MESSAGE}/reactions`),
		).toBeNull()
		expect(chatWriteTarget('POST', '/api/objects')).toBeNull()
	})
})

describe('chatWriteLog', () => {
	function build(status = 201) {
		const app = new Hono<{ Variables: { actorId: string; actorType: string } }>()
		app.use('*', async (c, next) => {
			c.set('actorId', 'actor-1')
			c.set('actorType', 'human')
			await next()
		})
		app.use('*', chatWriteLog())
		app.post('/api/conversations/:id/messages', (c) => c.json({ ok: true }, status as 201))
		app.post('/api/files', async (c) => {
			await c.req.json()
			return c.json({ ok: true }, 201)
		})
		app.post('/api/files/upload', (c) => c.json({ ok: true }, 201))
		app.get('/api/files/:id', (c) => c.json({ ok: true }))
		return app
	}

	afterEach(() => vi.restoreAllMocks())

	it('logs actor, client, chat and status for a message write', async () => {
		const info = vi.spyOn(logger, 'info').mockImplementation(() => {})
		const res = await build(500).request(`/api/conversations/${CHAT}/messages?secret=1`, {
			method: 'POST',
			headers: {
				'x-client-source': 'ios',
				'x-client-build': '412',
				'x-workspace-id': 'ws-1',
				'content-length': '12',
			},
			body: 'x'.repeat(12),
		})
		expect(res.status).toBe(500)
		expect(info).toHaveBeenCalledTimes(1)
		const [msg, ctx] = info.mock.calls[0] as [string, Record<string, unknown>]
		expect(msg).toBe('chat_write_request')
		expect(ctx).toMatchObject({
			kind: 'message',
			status: 500,
			actor_id: 'actor-1',
			actor_type: 'human',
			workspace_id: 'ws-1',
			client_source: 'ios',
			client_build: '412',
			conversation_id: CHAT,
			content_length: 12,
		})
		expect(JSON.stringify(ctx)).not.toContain('secret')
	})

	it('logs the chat id from the body of a plain file create, and no file name', async () => {
		const info = vi.spyOn(logger, 'info').mockImplementation(() => {})
		await build().request('/api/files', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: 'secret-plan.pdf', content: 'hello', conversation_id: CHAT }),
		})
		expect(info).toHaveBeenCalledTimes(1)
		const [, ctx] = info.mock.calls[0] as [string, Record<string, unknown>]
		expect(ctx).toMatchObject({ kind: 'upload', conversation_id: CHAT })
		expect(JSON.stringify(ctx)).not.toContain('secret-plan')
	})

	it('logs no chat id when the file create body has none, or not a UUID', async () => {
		const info = vi.spyOn(logger, 'info').mockImplementation(() => {})
		const post = (body: string) =>
			build().request('/api/files', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body,
			})
		await post(JSON.stringify({ name: 'a.txt' }))
		await post(JSON.stringify({ conversation_id: 'not a uuid' }))
		await post('{not json')
		expect(info).toHaveBeenCalledTimes(3)
		for (const call of info.mock.calls) {
			expect((call[1] as Record<string, unknown>).conversation_id).toBeNull()
		}
	})

	it('does not read the body of the raw upload route', async () => {
		const info = vi.spyOn(logger, 'info').mockImplementation(() => {})
		await build().request('/api/files/upload', { method: 'POST', body: 'raw bytes' })
		const [, ctx] = info.mock.calls[0] as [string, Record<string, unknown>]
		expect(ctx.conversation_id).toBeNull()
	})

	it('stays silent for reads', async () => {
		const info = vi.spyOn(logger, 'info').mockImplementation(() => {})
		await build().request(`/api/files/${FILE}`)
		expect(info).not.toHaveBeenCalled()
	})
})
