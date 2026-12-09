import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock the MCP SDK modules the same way server.test.ts does — we only need
// registerAppTool to intercept the get_objects handler so we can drive it
// directly with args and assert on the returned envelope.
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
import { GET_OBJECTS_EDGE_CAP, createMcpServer } from '../server'
import { tools } from '../tools'

const apiTestKey = 'ank_testkey123'

const config = {
	apiBaseUrl: 'http://localhost:3000',
	apiKey: apiTestKey,
	defaultWorkspaceId: 'ws-default-123',
	webAppBaseUrl: 'https://maskin.example.com',
	telemetrySink: () => {},
}

// Deterministic graph payload the /api/objects/:id/graph mock returns for
// every id. Every block the `include` enum can request is populated so the
// tests can assert both presence (when opted in) and absence (when not).
const GRAPH_PAYLOAD = {
	object: {
		id: 'bet-9',
		type: 'bet',
		title: 'Bet Nine',
		status: 'active',
		content: '## Brief\n\nSome markdown body',
		driver: null,
		metadata: {},
		workspaceId: 'ws-default-123',
		createdAt: '2026-06-01T00:00:00.000Z',
		updatedAt: '2026-06-30T00:00:00.000Z',
	},
	relationships: [
		{
			id: 'rel-1',
			sourceId: 'bet-9',
			targetId: 'task-1',
			type: 'breaks_into',
			sourceTitle: 'Bet Nine',
			targetTitle: 'Task One',
		},
	],
	connected_objects: [{ id: 'task-1', type: 'task', title: 'Task One', status: 'todo' }],
	events: [{ id: 42, action: 'created', entityId: 'bet-9', createdAt: '2026-06-01T00:00:00.000Z' }],
	files: [
		{
			id: 'file-1',
			name: 'brief.pdf',
			mimeType: 'application/pdf',
			sizeBytes: 1024,
			url: 'https://maskin.example.com/ws-default-123/files/file-1',
		},
	],
}

const CORE_OBJECT_KEYS = [
	'id',
	'type',
	'title',
	'status',
	'contextLine',
	'url',
	'workspaceId',
	'updatedAt',
	'updatedAt_copenhagen',
]
const EXPANSION_BLOCK_KEYS = ['relationships', 'connected_objects', 'events', 'files'] as const
type ExpansionBlockKey = (typeof EXPANSION_BLOCK_KEYS)[number]

describe('get_objects `include:` expansions', () => {
	let handlers: Map<string, (args: Record<string, unknown>) => Promise<unknown>>

	beforeEach(() => {
		vi.clearAllMocks()
		handlers = new Map()

		// Re-apply the McpServer mock impl — vi.restoreAllMocks() in the previous
		// suite's afterEach clears it, and setting webAppBaseUrl activates the
		// registerObjectResources() path that reads server.registerResource.
		vi.mocked(McpServer).mockImplementation(
			() => ({ registerResource: vi.fn(), connect: vi.fn() }) as unknown as McpServer,
		)
		vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
			handlers.set(name as string, handler as (args: Record<string, unknown>) => Promise<unknown>)
		})

		createMcpServer(config)

		vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
			const urlStr = url as string
			if (urlStr.includes('/api/objects/bet-9/graph')) {
				return { ok: true, json: () => Promise.resolve(GRAPH_PAYLOAD) } as Response
			}
			if (urlStr.includes('/api/workspaces')) {
				// bet-9 has short content and no driver → the always-on setup check
				// should surface `content_quality: warn` and `driver_set: warn` on
				// every get_objects call.
				return {
					ok: true,
					json: () =>
						Promise.resolve([
							{
								id: 'ws-default-123',
								name: 'Test WS',
								settings: { statuses: { bet: ['opportunity', 'active'] } },
							},
						]),
				} as Response
			}
			return { ok: true, json: () => Promise.resolve([]) } as Response
		})
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	function getHandler(name: string) {
		const handler = handlers.get(name)
		if (!handler) throw new Error(`Handler ${name} not registered`)
		return handler
	}

	async function callGetObjects(args: Record<string, unknown>) {
		const handler = getHandler('get_objects')
		return (await handler(args)) as {
			content: Array<{ text: string }>
			structuredContent: {
				results: Array<{ id: string; success: boolean; error?: string }>
				objects: Array<{
					object?: Record<string, unknown>
					content?: unknown
					relationships?: unknown[]
					connected_objects?: unknown[]
					events?: unknown[]
					files?: unknown[]
				}>
			}
		}
	}

	describe('(a) default — `include: []` returns the T3 lean projection plus the always-on setup block', () => {
		it('returns only {id, type, title, status, contextLine, url} on each object, plus `setup`', async () => {
			const result = await callGetObjects({ ids: ['bet-9'] })

			expect(result.structuredContent.results[0].success).toBe(true)
			const entry = result.structuredContent.objects[0]
			expect(Object.keys(entry).sort()).toEqual(['object', 'setup'])
			const projected = entry.object as Record<string, unknown>
			expect(Object.keys(projected).sort()).toEqual([...CORE_OBJECT_KEYS].sort())
			expect(projected.id).toBe('bet-9')
			expect(projected.type).toBe('bet')
			expect(projected.title).toBe('Bet Nine')
			expect(projected.status).toBe('active')
			expect(typeof projected.contextLine).toBe('string')
			expect(typeof projected.url).toBe('string')
		})

		it('returns updatedAt in the core fields, so a caller can pass it back as expected_updated_at', async () => {
			const result = await callGetObjects({ ids: ['bet-9'] })
			const projected = result.structuredContent.objects[0].object as Record<string, unknown>
			expect(projected.updatedAt).toBe(GRAPH_PAYLOAD.object.updatedAt)
		})

		it('behaves the same when `include` is omitted altogether', async () => {
			const result = await callGetObjects({ ids: ['bet-9'] })
			const entryKeys = Object.keys(result.structuredContent.objects[0]).sort()
			expect(entryKeys).toEqual(['object', 'setup'])
		})

		it('mirrors the projection onto structuredContent.objects[]', async () => {
			const result = await callGetObjects({ ids: ['bet-9'] })
			const first = result.structuredContent.objects[0]
			expect(Object.keys(first).sort()).toEqual(['object', 'setup'])
			const projected = first.object as Record<string, unknown>
			expect(Object.keys(projected).sort()).toEqual([...CORE_OBJECT_KEYS].sort())
		})
	})

	describe('(b) each single `include: [X]` returns default + setup + only block X', () => {
		it.each(EXPANSION_BLOCK_KEYS)('adds only the `%s` block', async (block: ExpansionBlockKey) => {
			const result = await callGetObjects({ ids: ['bet-9'], include: [block] })
			const entry = result.structuredContent.objects[0]

			// The core object body is untouched (still the lean 6-field default).
			const projected = entry.object as Record<string, unknown>
			expect(Object.keys(projected).sort()).toEqual([...CORE_OBJECT_KEYS].sort())

			// The canonical body entry has exactly one extra top-level key beyond
			// the always-on `setup`: the requested block.
			expect(Object.keys(entry).sort()).toEqual(['object', 'setup', block].sort())
			expect(Array.isArray(entry[block])).toBe(true)
		})

		it('adds `content` as a field on the object body, not a top-level block', async () => {
			const result = await callGetObjects({ ids: ['bet-9'], include: ['content'] })
			const entry = result.structuredContent.objects[0]

			// Top-level entry still has only `object` and the always-on `setup`.
			expect(Object.keys(entry).sort()).toEqual(['object', 'setup'])

			// The object body grows by exactly one field: `content`.
			const projected = entry.object as Record<string, unknown>
			expect(Object.keys(projected).sort()).toEqual([...CORE_OBJECT_KEYS, 'content'].sort())
			expect(projected.content).toBe('## Brief\n\nSome markdown body')
		})
	})

	describe('(c) `include: [X, Y]` returns default + setup + blocks X and Y and no others', () => {
		it('adds both blocks and no others when include lists two', async () => {
			const result = await callGetObjects({
				ids: ['bet-9'],
				include: ['relationships', 'events'],
			})
			const entry = result.structuredContent.objects[0]

			expect(Object.keys(entry).sort()).toEqual(['events', 'object', 'relationships', 'setup'])
			expect(entry.relationships).toHaveLength(1)
			expect(entry.events).toHaveLength(1)

			// The object body is still the lean 6-field default.
			const projected = entry.object as Record<string, unknown>
			expect(Object.keys(projected).sort()).toEqual([...CORE_OBJECT_KEYS].sort())
		})

		it('when include lists every block, all blocks appear and none more', async () => {
			const result = await callGetObjects({
				ids: ['bet-9'],
				include: ['content', 'relationships', 'connected_objects', 'events', 'files'],
			})
			const entry = result.structuredContent.objects[0]

			// content flows into the object body; the other 4 (plus the always-on
			// `setup`) land as peers of `object`.
			expect(Object.keys(entry).sort()).toEqual(
				['object', 'setup', 'relationships', 'connected_objects', 'events', 'files'].sort(),
			)
			const projected = entry.object as Record<string, unknown>
			expect(Object.keys(projected).sort()).toEqual([...CORE_OBJECT_KEYS, 'content'].sort())
		})
	})

	describe('unknown `include` values are rejected at Zod validation time', () => {
		it('rejects at the schema layer — never reaches the handler', () => {
			const parsed = tools.get_objects.inputSchema.safeParse({
				ids: ['00000000-0000-0000-0000-000000000001'],
				include: ['bogus'],
			})
			expect(parsed.success).toBe(false)
			if (!parsed.success) {
				const includeIssue = parsed.error.issues.find((i) => i.path.includes('include'))
				expect(includeIssue).toBeDefined()
			}
		})

		it('accepts every enum value listed in the ADR', () => {
			const parsed = tools.get_objects.inputSchema.safeParse({
				ids: ['00000000-0000-0000-0000-000000000001'],
				include: ['content', 'relationships', 'connected_objects', 'events', 'files', 'setup'],
			})
			expect(parsed.success).toBe(true)
		})
	})

	describe('the `setup` block is always attached, regardless of `include`', () => {
		it('attaches the same setup block whether or not `setup` is listed in `include`', async () => {
			const without = await callGetObjects({ ids: ['bet-9'] })
			const withSetup = await callGetObjects({ ids: ['bet-9'], include: ['setup'] })

			for (const result of [without, withSetup]) {
				const entry = result.structuredContent.objects[0] as Record<string, unknown>
				expect(Object.keys(entry).sort()).toEqual(['object', 'setup'])

				const setup = entry.setup as {
					checks: Array<{ name: string; status: string }>
					next_steps: unknown[]
					prose: string
				}
				expect(setup).toBeDefined()
				expect(Array.isArray(setup.checks)).toBe(true)
				expect(Array.isArray(setup.next_steps)).toBe(true)
				expect(typeof setup.prose).toBe('string')
				// bet-9's content is short and it has no driver → both must surface.
				expect(setup.checks.some((c) => c.name === 'content_quality')).toBe(true)
				expect(setup.checks.some((c) => c.name === 'driver_set')).toBe(true)
			}
		})

		it('degrades every object setup block to a single unknown check when the workspace fetch fails', async () => {
			// Override the base mock: workspace fetch now 500s. The graph fetch
			// still succeeds so the primary get_objects response comes back —
			// only the setup block should collapse to unknown per object.
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/objects/bet-9/graph')) {
					return { ok: true, json: () => Promise.resolve(GRAPH_PAYLOAD) } as Response
				}
				if (urlStr.includes('/api/workspaces')) {
					return {
						ok: false,
						status: 500,
						text: () => Promise.resolve('boom'),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})

			const result = await callGetObjects({ ids: ['bet-9'] })
			const entry = result.structuredContent.objects[0] as Record<string, unknown>
			expect(entry.object).toBeDefined()

			const setup = entry.setup as {
				checks: Array<{ name: string; status: string }>
				next_steps: unknown[]
				prose: string
			}
			expect(setup.checks).toHaveLength(1)
			expect(setup.checks[0].status).toBe('unknown')
			expect(setup.next_steps).toEqual([])
			expect(setup.prose).toBe('')
		})
	})
})

describe('get_objects caps `relationships` and `connected_objects` at 100 rows', () => {
	let handler: (args: Record<string, unknown>) => Promise<unknown>

	const hubGraph = (edgeCount: number) => ({
		...GRAPH_PAYLOAD,
		object: { ...GRAPH_PAYLOAD.object, id: 'hub-1' },
		relationships: Array.from({ length: edgeCount }, (_, i) => ({
			id: `rel-${i}`,
			sourceId: 'hub-1',
			targetId: `task-${i}`,
			type: 'duplicates',
			sourceTitle: 'Hub',
			targetTitle: `Task ${i}`,
		})),
		connected_objects: Array.from({ length: edgeCount }, (_, i) => ({
			id: `task-${i}`,
			type: 'task',
			title: `Task ${i}`,
			status: 'todo',
		})),
	})

	async function callHub(edgeCount: number, include: string[]) {
		vi.clearAllMocks()
		const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()
		vi.mocked(McpServer).mockImplementation(
			() => ({ registerResource: vi.fn(), connect: vi.fn() }) as unknown as McpServer,
		)
		vi.mocked(registerAppTool).mockImplementation((_server, name, _def, h) => {
			handlers.set(name as string, h as (args: Record<string, unknown>) => Promise<unknown>)
		})
		createMcpServer(config)
		handler = handlers.get('get_objects') as typeof handler
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
			if ((url as string).includes('/api/objects/hub-1/graph')) {
				return { ok: true, json: () => Promise.resolve(hubGraph(edgeCount)) } as Response
			}
			return { ok: true, json: () => Promise.resolve([]) } as Response
		})
		return (await handler({ ids: ['hub-1'], include })) as {
			content: Array<{ text: string }>
			structuredContent: { objects: Array<Record<string, unknown>> }
		}
	}

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it('returns the first 100 rows plus the real total and a paging hint for 300 edges', async () => {
		const result = await callHub(300, ['relationships', 'connected_objects'])
		const entry = result.structuredContent.objects[0]

		expect(entry.relationships).toHaveLength(GET_OBJECTS_EDGE_CAP)
		expect(entry.connected_objects).toHaveLength(GET_OBJECTS_EDGE_CAP)
		expect(entry.relationships_page).toMatchObject({ returned: 100, total: 300, truncated: true })
		expect(entry.connected_objects_page).toMatchObject({
			returned: 100,
			total: 300,
			truncated: true,
		})
		expect((entry.relationships_page as { hint: string }).hint).toContain('list_relationships')
		expect((entry.relationships_page as { hint: string }).hint).toContain('hub-1')

		// The text content the client reads is capped too, not just structuredContent.
		const text = JSON.parse(result.content[0].text) as Array<{
			result: { relationships: unknown[] }
		}>
		expect(text[0].result.relationships).toHaveLength(GET_OBJECTS_EDGE_CAP)
	})

	it('leaves an object at exactly 100 edges untouched, with no page block', async () => {
		const result = await callHub(100, ['relationships', 'connected_objects'])
		const entry = result.structuredContent.objects[0]

		expect(entry.relationships).toHaveLength(100)
		expect(entry.connected_objects).toHaveLength(100)
		expect(entry).not.toHaveProperty('relationships_page')
		expect(entry).not.toHaveProperty('connected_objects_page')
	})

	it('adds no page block for a block that was not requested', async () => {
		const result = await callHub(300, ['relationships'])
		const entry = result.structuredContent.objects[0]

		expect(entry).toHaveProperty('relationships_page')
		expect(entry).not.toHaveProperty('connected_objects')
		expect(entry).not.toHaveProperty('connected_objects_page')
	})
})
