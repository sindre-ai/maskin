import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@modelcontextprotocol/ext-apps/server', () => ({
	registerAppTool: vi.fn(),
	registerAppResource: vi.fn(),
	RESOURCE_MIME_TYPE: 'text/html',
}))
vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
	McpServer: vi.fn().mockImplementation(() => ({ registerResource: vi.fn(), connect: vi.fn() })),
	ResourceTemplate: vi.fn().mockImplementation(() => ({})),
}))
vi.mock('node:fs', () => ({ readFileSync: vi.fn().mockReturnValue('<html>mock</html>') }))

const wsId = '00000000-0000-0000-0000-0000000000aa'

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text?: string }> }>

describe('find_firms and get_firm', () => {
	const handlers: Record<string, Handler> = {}
	let fetchSpy: ReturnType<typeof vi.spyOn>

	beforeEach(async () => {
		vi.resetModules()
		const { registerAppTool } = await import('@modelcontextprotocol/ext-apps/server')
		vi.mocked(registerAppTool).mockImplementation((_s, name, _d, h) => {
			handlers[name as string] = h as Handler
		})
		fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
			async () =>
				new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				}),
		)
		const { createMcpServer } = await import('../server')
		createMcpServer({
			apiBaseUrl: 'http://localhost:3000',
			apiKey: 'ank_testkey',
			defaultWorkspaceId: wsId,
		})
	})

	afterEach(() => vi.restoreAllMocks())

	it('find_firms posts the search, without workspace_id, to the firm lookup route', async () => {
		await handlers.find_firms?.({ industry_code: '62', employee_band: ['20-49'] })
		const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit]
		expect(url).toBe('http://localhost:3000/api/firm-lookups/find')
		expect(init.method).toBe('POST')
		expect(JSON.parse(String(init.body))).toEqual({
			industry_code: '62',
			employee_band: ['20-49'],
		})
		expect((init.headers as Record<string, string>)['X-Workspace-Id']).toBe(wsId)
	})

	it('get_firm reads one firm by CVR number in the caller workspace', async () => {
		await handlers.get_firm?.({ cvr: '99000001' })
		const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit]
		expect(url).toBe('http://localhost:3000/api/firm-lookups/firms/99000001')
		expect(init.method).toBe('GET')
		expect((init.headers as Record<string, string>)['X-Workspace-Id']).toBe(wsId)
	})
})
