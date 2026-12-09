import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Same scaffold as list-chats.test.ts: intercept registerAppTool and drive the handler directly.
vi.mock('@modelcontextprotocol/ext-apps/server', () => ({
	registerAppTool: vi.fn(),
	registerAppResource: vi.fn(),
	RESOURCE_MIME_TYPE: 'text/html',
}))

vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
	McpServer: vi.fn().mockImplementation(() => ({ registerResource: vi.fn(), connect: vi.fn() })),
	ResourceTemplate: vi.fn().mockImplementation(() => ({})),
}))

vi.mock('node:fs', () => ({
	readFileSync: vi.fn().mockReturnValue('<html>mock</html>'),
}))

import { registerAppTool } from '@modelcontextprotocol/ext-apps/server'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createMcpServer } from '../server'
import { tools } from '../tools'

const config = {
	apiBaseUrl: 'http://localhost:3000',
	apiKey: 'ank_testkey123',
	defaultWorkspaceId: 'ws-default-123',
	telemetrySink: () => {},
}

const chatId = '33333333-3333-4333-8333-333333333333'

describe('archive_chat', () => {
	let handlers: Map<string, (args: Record<string, unknown>) => Promise<unknown>>
	let fetchMock: ReturnType<typeof vi.spyOn>

	beforeEach(() => {
		vi.clearAllMocks()
		handlers = new Map()
		vi.mocked(McpServer).mockImplementation(
			() => ({ registerResource: vi.fn(), connect: vi.fn() }) as unknown as McpServer,
		)
		vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
			handlers.set(name as string, handler as (args: Record<string, unknown>) => Promise<unknown>)
		})
		createMcpServer(config)
		fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(
			async (_url, init) =>
				({
					ok: true,
					json: () => Promise.resolve(JSON.parse(String((init as RequestInit).body))),
				}) as Response,
		)
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	async function call(args: Record<string, unknown>) {
		const handler = handlers.get('archive_chat')
		if (!handler) throw new Error('archive_chat not registered')
		return handler(args)
	}

	it('is registered and documented', () => {
		expect(handlers.has('archive_chat')).toBe(true)
		expect(tools.archive_chat.description).toContain('list_chats')
	})

	it('archives by default through the archive route', async () => {
		await call({ conversation_id: chatId })
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
		expect(new URL(url).pathname).toBe(`/api/conversations/${chatId}/archive`)
		expect(init.method).toBe('POST')
		expect(JSON.parse(String(init.body))).toEqual({ archived: true })
	})

	it('unarchives when archived is false', async () => {
		await call({ conversation_id: chatId, archived: false })
		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
		expect(JSON.parse(String(init.body))).toEqual({ archived: false })
	})
})
