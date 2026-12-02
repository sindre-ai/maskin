import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
	READ_TOOL_NAMES,
	WRITE_ERROR_TOOL_NAMES,
	buildReadErrorBody,
	classifyWriteError,
	pickNext,
} from '../read-error'

// A failed write on the objects, comments, notifications and sessions tools
// returns the same { error: { tool, reason, next } } reply a failed read does,
// instead of re-throwing a raw error.

describe('classifyWriteError', () => {
	it('keeps the read classes for API statuses', () => {
		expect(classifyWriteError(new Error('API error 404: gone'))).toBe('not_found')
		expect(classifyWriteError(new Error('API error 400: bad'))).toBe('invalid_param')
		expect(classifyWriteError(new Error('API error 403: no'))).toBe('permission')
		expect(classifyWriteError(new Error('API error 429: slow'))).toBe('rate_limit')
		expect(classifyWriteError(new Error('API error 503: down'))).toBe('server')
	})

	it('treats a refusal with no API status as a bad call, not as something to retry', () => {
		expect(
			classifyWriteError(new Error('update_objects wrote nothing. Nothing was written.')),
		).toBe('invalid_param')
		expect(
			classifyWriteError(new Error('Agents can only write to the workspace they run in.')),
		).toBe('invalid_param')
	})

	it('treats an API status the read classes do not name as a bad call', () => {
		expect(
			classifyWriteError(new Error('API error 409: Session is not running (status: timed out)')),
		).toBe('invalid_param')
	})

	it('keeps a dropped connection or a timeout retryable', () => {
		expect(classifyWriteError(new Error('fetch failed'))).toBe('server')
		expect(classifyWriteError(new Error('The operation timed out'))).toBe('server')
	})
})

describe('WRITE_ERROR_TOOL_NAMES', () => {
	it('does not overlap the read tools', () => {
		for (const name of WRITE_ERROR_TOOL_NAMES) expect(READ_TOOL_NAMES.has(name)).toBe(false)
	})

	it('has its own guidance for every tool: an example call on a bad argument', () => {
		for (const name of WRITE_ERROR_TOOL_NAMES) {
			const next = pickNext(name, 'invalid_param')
			expect(next.tool, `${name} needs write guidance`).toBe(name)
			expect(next.hint).toContain(`${name}(`)
			expect(pickNext(name, 'not_found').hint).toBeTruthy()
		}
	})

	it('says a permission refusal will not clear on a retry, and who can help', () => {
		for (const name of WRITE_ERROR_TOOL_NAMES) {
			const hint = pickNext(name, 'permission').hint
			expect(hint, name).toMatch(/do not retry/i)
			expect(hint, name).toMatch(/admin|owner|started/i)
		}
	})

	it('names the actor that started the session on a session permission refusal', () => {
		const body = buildReadErrorBody('stop_session', new Error('API error 403: Forbidden'))
		expect(body.error.reason).toMatch(/permission denied/i)
		expect(body.error.next.hint).toMatch(/started/i)
		expect(body.error.next.tool).toBe('create_comment')
	})
})

describe('write tool failures through the registered handlers', () => {
	const wsId = '00000000-0000-0000-0000-0000000000aa'
	const id = '00000000-0000-0000-0000-0000000000bb'
	const actor = '00000000-0000-0000-0000-0000000000cc'
	const config = {
		apiBaseUrl: 'http://localhost:3000',
		apiKey: 'ank_testkey',
		defaultWorkspaceId: wsId,
		telemetrySink: () => {},
	}

	let handlers: Map<string, (args: Record<string, unknown>) => Promise<unknown>>

	beforeEach(async () => {
		vi.resetModules()
		handlers = new Map()
		vi.doMock('@modelcontextprotocol/ext-apps/server', () => ({
			registerAppTool: vi.fn((_s: unknown, name: string, _def: unknown, handler: unknown) => {
				handlers.set(name, handler as (args: Record<string, unknown>) => Promise<unknown>)
			}),
			registerAppResource: vi.fn(),
			RESOURCE_MIME_TYPE: 'text/html',
		}))
		vi.doMock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
			McpServer: vi.fn().mockImplementation(() => ({
				registerResource: vi.fn(),
				connect: vi.fn(),
			})),
			ResourceTemplate: vi.fn().mockImplementation(() => ({})),
		}))
		vi.doMock('node:fs', () => ({ readFileSync: vi.fn().mockReturnValue('<html>mock</html>') }))
		const { createMcpServer } = await import('../server')
		createMcpServer(config)
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.doUnmock('@modelcontextprotocol/ext-apps/server')
		vi.doUnmock('@modelcontextprotocol/sdk/server/mcp.js')
		vi.doUnmock('node:fs')
	})

	type Envelope = {
		isError?: boolean
		_meta?: { toolName?: string }
		content: Array<{ text: string }>
		structuredContent?: {
			error?: { tool: string; reason: string; next: { tool: string; hint: string } }
		}
	}

	async function failWith(status: number, tool: string, args: Record<string, unknown>) {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue({
			ok: false,
			status,
			text: () => Promise.resolve('{"error":{"message":"Refused"}}'),
			headers: new Headers(),
		} as Response)
		const handler = handlers.get(tool)
		if (!handler) throw new Error(`Handler ${tool} not registered`)
		const result = (await handler(args)) as Envelope
		expect(result.isError).toBe(true)
		expect(result._meta?.toolName).toBe(tool)
		// Text and structured content carry the same envelope.
		const error = JSON.parse(result.content[0]?.text ?? '{}').error
		expect(result.structuredContent?.error).toEqual(error)
		expect(error.tool).toBe(tool)
		return error as { reason: string; next: { tool: string; hint: string } }
	}

	// One failure per family: objects, comments, notifications, sessions.
	it('objects: create_objects with a bad body returns the envelope with an example call', async () => {
		const error = await failWith(400, 'create_objects', {
			workspace_id: wsId,
			nodes: [{ $id: 'a', type: 'task', title: 'x' }],
		})
		expect(error.reason).toMatch(/invalid argument/i)
		expect(error.next.tool).toBe('create_objects')
		expect(error.next.hint).toContain('create_objects(')
	})

	it('objects: delete_object on a missing id points to search_objects', async () => {
		const error = await failWith(404, 'delete_object', { workspace_id: wsId, id })
		expect(error.reason).toMatch(/not found/i)
		expect(error.next.tool).toBe('search_objects')
	})

	it('comments: create_comment on a missing object points to search_objects', async () => {
		const error = await failWith(404, 'create_comment', {
			workspace_id: wsId,
			entity_id: id,
			content: 'hello',
		})
		expect(error.reason).toMatch(/not found/i)
		expect(error.next.tool).toBe('search_objects')
	})

	it('notifications: update_notification refused says not to retry', async () => {
		const error = await failWith(403, 'update_notification', {
			workspace_id: wsId,
			id,
			status: 'resolved',
		})
		expect(error.reason).toMatch(/permission denied/i)
		expect(error.next.hint).toMatch(/do not retry/i)
		expect(error.next.hint).toMatch(/admin|owner/i)
	})

	it('notifications: create_notification to an unknown actor names the next lookup', async () => {
		const error = await failWith(404, 'create_notification', {
			workspace_id: wsId,
			type: 'needs_input',
			title: 'x',
			source_actor_id: actor,
			target_actor_id: id,
		})
		expect(error.next.tool).toBe('list_actors')
	})

	it('sessions: send_session_message to a session another actor started says who can', async () => {
		const error = await failWith(403, 'send_session_message', {
			workspace_id: wsId,
			id,
			content: 'hi',
		})
		expect(error.reason).toMatch(/permission denied/i)
		expect(error.next.hint).toMatch(/do not retry/i)
		expect(error.next.hint).toMatch(/started/i)
	})

	it('sessions: stop_session on a missing session points to list_sessions', async () => {
		const error = await failWith(404, 'stop_session', { workspace_id: wsId, id })
		expect(error.next.tool).toBe('list_sessions')
	})

	it('a transient server error says to retry the same call', async () => {
		const error = await failWith(503, 'create_comment', {
			workspace_id: wsId,
			entity_id: id,
			content: 'hello',
		})
		expect(error.reason).toMatch(/upstream error/i)
		expect(error.next.tool).toBe('create_comment')
		expect(error.next.hint).toMatch(/retry/i)
	})

	// update_objects reports each failed entry on its own row, so the call as a whole succeeds.
	it('update_objects: a failed entry carries the envelope on its row', async () => {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue({
			ok: false,
			status: 404,
			text: () => Promise.resolve('{"error":{"message":"Object not found"}}'),
			headers: new Headers(),
		} as Response)
		const handler = handlers.get('update_objects')
		if (!handler) throw new Error('update_objects not registered')
		const result = (await handler({
			workspace_id: wsId,
			updates: [{ id, status: 'done' }],
			edges: [],
		})) as Envelope
		expect(result.isError).toBeUndefined()
		const { results } = JSON.parse(result.content[0]?.text ?? '{}') as {
			results: Array<{
				id: string
				success: boolean
				error?: { tool: string; reason: string; next: { tool: string } }
			}>
		}
		const row = results.find((r) => r.id === id)
		expect(row?.success).toBe(false)
		expect(row?.error?.tool).toBe('update_objects')
		expect(row?.error?.reason).toMatch(/not found/i)
		expect(row?.error?.next.tool).toBe('search_objects')
	})

	it('a write tool outside the four families still re-throws', async () => {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue({
			ok: false,
			status: 403,
			text: () => Promise.resolve('{"error":{"message":"Forbidden"}}'),
			headers: new Headers(),
		} as Response)
		const handler = handlers.get('delete_file')
		if (!handler) throw new Error('delete_file not registered')
		await expect(handler({ workspace_id: wsId, id })).rejects.toThrow(/403/)
	})
})
