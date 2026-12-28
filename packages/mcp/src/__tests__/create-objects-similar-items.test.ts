import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Drives the real create_objects handler with fetch stubbed to answer like POST /api/graph does,
// and checks the similar items come back with links, in a small call and in a slim one, and that
// possible_duplicate_of reaches the API.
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

const wsId = '00000000-0000-0000-0000-0000000000aa'
const similarId = '44444444-4444-4444-4444-444444444444'
const uuid = (n: number) => `33333333-3333-3333-3333-${String(n).padStart(12, '0')}`

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text?: string }[] }>

describe('create_objects similar items', () => {
	let handler: Handler
	let sentNodes: Array<Record<string, unknown>>

	beforeEach(async () => {
		vi.clearAllMocks()
		vi.resetModules()
		sentNodes = []
		const { registerAppTool } = await import('@modelcontextprotocol/ext-apps/server')
		vi.mocked(registerAppTool).mockImplementation((_server, name, _def, h) => {
			if (name === 'create_objects') handler = h as Handler
		})
		const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
		vi.mocked(McpServer).mockImplementation(
			() => ({ registerResource: vi.fn(), connect: vi.fn() }) as never,
		)
		const { createMcpServer } = await import('../server')
		createMcpServer({
			apiBaseUrl: 'http://localhost:3000',
			apiKey: 'ank_testkey',
			defaultWorkspaceId: wsId,
			webAppBaseUrl: 'https://maskin.io',
			telemetrySink: () => {},
		})
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
			const body = JSON.parse(String(init?.body))
			sentNodes = body.nodes
			return new Response(
				JSON.stringify({
					nodes: body.nodes.map((n: { $id: string; title: string }, i: number) => ({
						id: uuid(i + 1),
						$id: n.$id,
						type: 'task',
						title: n.title,
						status: 'todo',
						content: 'body',
						workspaceId: wsId,
						similar_items: i === 0 ? [{ id: similarId, title: 'Close one', status: 'todo' }] : [],
					})),
					edges: [],
				}),
				{ status: 201, headers: { 'content-type': 'application/json' } },
			)
		})
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	const node = (i: number, extra: Record<string, unknown> = {}) => ({
		$id: `n${i}`,
		type: 'task',
		title: `Task ${i}`,
		status: 'todo',
		...extra,
	})

	it('returns each similar item with a link to it', async () => {
		const reply = await handler({ nodes: [node(1)], edges: [], full_reply: true })

		const [created] = JSON.parse(reply.content[0]?.text ?? '{}').nodes
		expect(created.similar_items).toEqual([
			{
				title: 'Close one',
				id: similarId,
				status: 'todo',
				url: `https://maskin.io/${wsId}/objects/${similarId}`,
			},
		])
	})

	it('keeps the similar items in a slim reply for a big batch', async () => {
		const nodes = Array.from({ length: 8 }, (_, i) => node(i + 1))

		const reply = await handler({ nodes, edges: [] })

		const [first, second] = JSON.parse(reply.content[0]?.text ?? '{}').nodes
		expect(first).not.toHaveProperty('content')
		expect(first.similar_items).toHaveLength(1)
		expect(first.similar_items[0].url).toContain(similarId)
		expect(second.similar_items).toEqual([])
	})

	it('passes possible_duplicate_of on to the API', async () => {
		await handler({ nodes: [node(1, { possible_duplicate_of: similarId })], edges: [] })

		expect(sentNodes[0]?.possible_duplicate_of).toBe(similarId)
	})
})
