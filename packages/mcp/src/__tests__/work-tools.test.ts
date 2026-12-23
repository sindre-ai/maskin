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

const objectId = '33333333-3333-4333-8333-333333333333'
const workId = '44444444-4444-4444-8444-444444444444'

describe('list_work and get_work', () => {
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
		fetchMock = vi
			.spyOn(globalThis, 'fetch')
			.mockImplementation(
				async () => ({ ok: true, json: () => Promise.resolve({ work: [] }) }) as Response,
			)
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	async function call(name: string, args: Record<string, unknown>) {
		const handler = handlers.get(name)
		if (!handler) throw new Error(`${name} not registered`)
		return handler(args)
	}

	it('are registered and point at each other', () => {
		expect(handlers.has('list_work')).toBe(true)
		expect(handlers.has('get_work')).toBe(true)
		expect(tools.list_work.description).toContain('get_work')
	})

	it('list_work sends its filters to the work route', async () => {
		await call('list_work', { object_id: objectId, state: 'done', limit: 10 })
		const [url] = fetchMock.mock.calls[0] as [string]
		const parsed = new URL(url)
		expect(parsed.pathname).toBe('/api/work')
		expect(parsed.searchParams.get('object_id')).toBe(objectId)
		expect(parsed.searchParams.get('state')).toBe('done')
		expect(parsed.searchParams.get('limit')).toBe('10')
	})

	it('get_work reads an object through the object route', async () => {
		await call('get_work', { object_id: objectId })
		const [url] = fetchMock.mock.calls[0] as [string]
		expect(new URL(url).pathname).toBe(`/api/work/object/${objectId}`)
	})

	it('get_work reads an attempt by id', async () => {
		await call('get_work', { id: workId })
		const [url] = fetchMock.mock.calls[0] as [string]
		expect(new URL(url).pathname).toBe(`/api/work/${workId}`)
	})

	it('get_work refuses both ids and neither without calling the API', async () => {
		const both = (await call('get_work', { id: workId, object_id: objectId })) as {
			isError?: boolean
		}
		const neither = (await call('get_work', {})) as { isError?: boolean }
		expect(both.isError).toBe(true)
		expect(neither.isError).toBe(true)
		expect(fetchMock).not.toHaveBeenCalled()
	})
})
