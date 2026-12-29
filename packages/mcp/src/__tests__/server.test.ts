import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock the MCP SDK modules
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

import { registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import {
	HERO_CARD_TYPE_DEFAULTS,
	type HeroCardTypeAnnotation,
	buildContextLine,
	buildHeroCardObject,
	createMcpServer,
	pickResourceUri,
} from '../server'
import { tools } from '../tools'

const config = {
	apiBaseUrl: 'http://localhost:3000',
	apiKey: 'ank_testkey123',
	defaultWorkspaceId: 'ws-default-123',
	// Suppress fire-and-forget telemetry POSTs so tests counting fetch calls
	// see only the tool's own API call.
	telemetrySink: () => {},
}

// Tools whose `registerAppTool` calls are intentionally commented out in
// server.ts (get/delete notification stay hidden; create/list/update are live for
// the Chief of Staff's For You list). Keep the tool *definitions* in `tools.ts`
// so re-enabling stays a one-line change.
const HIDDEN_TOOL_NAMES = new Set(['get_notification', 'delete_notification'])

describe('createMcpServer', () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it('registers a tool for every tool definition', () => {
		createMcpServer(config)
		const expectedCount = Object.keys(tools).filter((name) => !HIDDEN_TOOL_NAMES.has(name)).length
		expect(registerAppTool).toHaveBeenCalledTimes(expectedCount)
	})

	it("keeps the approve tool out of the model's tool list", () => {
		createMcpServer(config)
		const call = vi.mocked(registerAppTool).mock.calls.find((c) => c[1] === 'approve_object_draft')
		const meta = (call?.[2] as { _meta?: { ui?: { visibility?: string[] } } } | undefined)?._meta
		// Only the preview card may call it: a model that could would approve its own draft.
		expect(meta?.ui?.visibility).toEqual(['app'])
	})

	it('lets gmail_send_email send an email object by id', () => {
		expect(Object.keys(tools.gmail_send_email.inputSchema.shape)).toContain('object_id')
	})

	it('registers a UI resource for every defined resource', () => {
		createMcpServer(config)
		const resourceCount = vi.mocked(registerAppResource).mock.calls.length
		expect(resourceCount).toBeGreaterThan(0)
		// Verify all expected URIs are present
		const resourceUris = vi.mocked(registerAppResource).mock.calls.map((call) => call[2])
		const expectedUris = [
			'ui://maskin/objects',
			'ui://maskin/actors',
			'ui://maskin/workspaces',
			'ui://maskin/events',
			'ui://maskin/triggers',
			'ui://maskin/relationships',
			'ui://maskin/graph',
			'ui://maskin/schema',
			'ui://maskin/sessions',
			'ui://maskin/hero-card',
		]
		for (const uri of expectedUris) {
			expect(resourceUris).toContain(uri)
		}
		expect(resourceCount).toBe(expectedUris.length)
	})

	it('registers tools with correct names', () => {
		createMcpServer(config)
		const registeredNames = vi.mocked(registerAppTool).mock.calls.map((call) => call[1])
		expect(registeredNames).toContain('create_objects')
		expect(registeredNames).toContain('list_objects')
		expect(registeredNames).toContain('create_actor')
		expect(registeredNames).toContain('create_sub_chat')
		// Deleted outright, with no alias (see removal-ledger.ts).
		expect(registeredNames).not.toContain('create_session')
		expect(registeredNames).not.toContain('run_agent')
		expect(registeredNames).toContain('create_trigger')
	})

	it('exposes no tool for the admin-only Keychain lift or value replacement', () => {
		createMcpServer(config)
		const registeredNames = vi.mocked(registerAppTool).mock.calls.map((call) => call[1] as string)
		expect(registeredNames.filter((name) => /lift|rotate/i.test(name))).toEqual([])
		expect(Object.keys(tools).filter((name) => /lift|rotate/i.test(name))).toEqual([])
	})

	it('registers tools with descriptions', () => {
		createMcpServer(config)
		const toolDefs = vi.mocked(registerAppTool).mock.calls.map((call) => call[2])
		for (const def of toolDefs) {
			expect(def.description).toBeTruthy()
			expect(typeof def.description).toBe('string')
		}
	})

	it('registers tools with inputSchema shapes', () => {
		createMcpServer(config)
		const toolDefs = vi.mocked(registerAppTool).mock.calls.map((call) => call[2])
		for (const def of toolDefs) {
			expect(def.inputSchema).toBeDefined()
		}
	})

	it('registers every tool name from tools definitions', () => {
		createMcpServer(config)
		const registeredNames = vi.mocked(registerAppTool).mock.calls.map((call) => call[1])
		for (const name of Object.keys(tools)) {
			if (HIDDEN_TOOL_NAMES.has(name)) continue
			expect(registeredNames).toContain(name)
		}
	})
})

describe('tool handlers', () => {
	let handlers: Map<string, (args: Record<string, unknown>) => Promise<unknown>>

	beforeEach(() => {
		vi.clearAllMocks()
		handlers = new Map()

		vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
			handlers.set(name as string, handler as (args: Record<string, unknown>) => Promise<unknown>)
		})

		createMcpServer(config)
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	function getHandler(name: string) {
		const handler = handlers.get(name)
		if (!handler) throw new Error(`Handler ${name} not registered`)
		return handler
	}

	/**
	 * A failed write on the objects, comments, notifications and sessions tools comes
	 * back as an error reply with the same envelope a failed read has, not a throw.
	 * Returns the reason, after checking the envelope is whole.
	 */
	async function errorReason(call: Promise<unknown>): Promise<string> {
		const result = (await call) as { isError?: boolean; content: Array<{ text: string }> }
		expect(result.isError).toBe(true)
		const { error } = JSON.parse(result.content[0]?.text ?? '{}') as {
			error: { tool: string; reason: string; next: { tool: string; hint: string } }
		}
		expect(error.tool).toBeTruthy()
		expect(error.next.tool).toBeTruthy()
		expect(error.next.hint).toBeTruthy()
		return error.reason
	}

	function mockFetchSuccess(data: unknown, headers?: Record<string, string>) {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue({
			ok: true,
			headers: new Headers(headers ?? {}),
			json: () => Promise.resolve(data),
		} as Response)
	}

	function mockFetchError(status: number, body: string) {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue({
			ok: false,
			status,
			text: () => Promise.resolve(body),
		} as Response)
	}

	describe('create_objects handler', () => {
		it('POSTs to /api/graph with body', async () => {
			const mockResult = { nodes: [{ id: '1' }], edges: [] }
			mockFetchSuccess(mockResult)

			const handler = getHandler('create_objects')
			const result = (await handler({
				nodes: [{ $id: 'bet-1', type: 'bet', status: 'active' }],
				edges: [],
			})) as { content: Array<{ text: string }> }

			expect(fetch).toHaveBeenCalledWith(
				'http://localhost:3000/api/graph',
				expect.objectContaining({
					method: 'POST',
					headers: expect.objectContaining({
						Authorization: 'Bearer ank_testkey123',
						'X-Workspace-Id': 'ws-default-123',
						// Backend attributes analytics like knowledge_object_created's
						// `created_via` field off this header — every outbound MCP call
						// must self-declare so the create/read routes don't have to
						// guess from actorType alone.
						'X-Client-Source': 'mcp',
					}),
				}),
			)

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed).toMatchObject(mockResult)
		})

		it('sends no X-Maskin-Via header when no outside tool is named', async () => {
			mockFetchSuccess({ nodes: [], edges: [] })
			await getHandler('create_objects')({ nodes: [], edges: [] })
			const call = vi.mocked(fetch).mock.calls[0]
			expect(call?.[1]?.headers).not.toHaveProperty('X-Maskin-Via')
		})

		it('forwards the outside tool as X-Maskin-Via so the API can show "via Claude"', async () => {
			handlers.clear()
			createMcpServer({ ...config, viaClient: 'claude_ai' })
			mockFetchSuccess({ nodes: [], edges: [] })
			await getHandler('create_objects')({ nodes: [], edges: [] })
			expect(fetch).toHaveBeenCalledWith(
				'http://localhost:3000/api/graph',
				expect.objectContaining({
					headers: expect.objectContaining({ 'X-Maskin-Via': 'claude_ai' }),
				}),
			)
		})

		it('strips per-viewer/session bookkeeping fields from each returned node', async () => {
			mockFetchSuccess({
				nodes: [
					{
						id: 'obj-1',
						type: 'bet',
						$id: 'bet-1',
						activeSessionId: 'session-1',
						activeSessionCurrentActivity: 'thinking',
						unread_count: 3,
						subscriber_count: 2,
					},
				],
				edges: [],
			})

			const handler = getHandler('create_objects')
			const result = (await handler({
				workspace_id: 'ws-default-123',
				nodes: [{ $id: 'bet-1', type: 'bet', status: 'active' }],
				edges: [],
			})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.nodes[0]).not.toHaveProperty('activeSessionId')
			expect(parsed.nodes[0]).not.toHaveProperty('activeSessionCurrentActivity')
			expect(parsed.nodes[0]).not.toHaveProperty('unread_count')
			expect(parsed.nodes[0]).not.toHaveProperty('subscriber_count')
			expect(parsed.nodes[0].id).toBe('obj-1')
		})

		it('uses workspace_id from args over default', async () => {
			mockFetchSuccess({})

			const handler = getHandler('create_objects')
			await handler({
				workspace_id: 'ws-custom',
				nodes: [{ $id: 'x', type: 'task', status: 'todo' }],
				edges: [],
			})

			expect(fetch).toHaveBeenCalledWith(
				'http://localhost:3000/api/graph',
				expect.objectContaining({
					headers: expect.objectContaining({
						'X-Workspace-Id': 'ws-custom',
					}),
				}),
			)
		})

		it('attaches file_ids on a node by replaying each as an `attached` relationship', async () => {
			// Route the mocks by URL so the /api/graph vs /api/relationships calls
			// are distinguishable regardless of call order.
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const u = String(url)
				if (u.endsWith('/api/graph')) {
					return {
						ok: true,
						headers: new Headers(),
						json: () =>
							Promise.resolve({
								nodes: [{ $id: 'bet-1', id: 'real-bet-id', type: 'bet' }],
								edges: [],
							}),
					} as Response
				}
				return {
					ok: true,
					headers: new Headers(),
					json: () => Promise.resolve({ id: 'rel-1' }),
				} as Response
			})

			const handler = getHandler('create_objects')
			const result = (await handler({
				nodes: [
					{
						$id: 'bet-1',
						type: 'bet',
						status: 'active',
						file_ids: ['file-a', 'file-b'],
					},
				],
				edges: [],
			})) as { content: Array<{ text: string }> }

			// /api/graph body must NOT contain file_ids — it's an MCP-only field.
			const graphCall = vi
				.mocked(fetch)
				.mock.calls.find((c) => (c[0] as string).endsWith('/api/graph'))
			expect(graphCall).toBeDefined()
			const graphBody = JSON.parse((graphCall?.[1] as RequestInit).body as string)
			expect(graphBody.nodes[0].file_ids).toBeUndefined()

			// Two relationship POSTs, one per file, with target_type=file & type=attached.
			const relCalls = vi
				.mocked(fetch)
				.mock.calls.filter((c) => (c[0] as string).endsWith('/api/relationships'))
			expect(relCalls).toHaveLength(2)
			const relBodies = relCalls.map((c) => JSON.parse((c[1] as RequestInit).body as string))
			const targetIds = relBodies.map((b) => b.target_id).sort()
			expect(targetIds).toEqual(['file-a', 'file-b'])
			for (const body of relBodies) {
				expect(body.source_id).toBe('real-bet-id')
				expect(body.source_type).toBe('bet')
				expect(body.target_type).toBe('file')
				expect(body.type).toBe('attached')
			}

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.file_attachments).toHaveLength(2)
			expect(parsed.file_attachments.every((a: { success: boolean }) => a.success)).toBe(true)
		})

		it('omits file_attachments from the response when no file_ids were provided', async () => {
			mockFetchSuccess({ nodes: [{ $id: 'x', id: 'real-x', type: 'task' }], edges: [] })

			const handler = getHandler('create_objects')
			const result = (await handler({
				nodes: [{ $id: 'x', type: 'task', status: 'todo' }],
				edges: [],
			})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.file_attachments).toBeUndefined()
		})

		it('does not fetch /api/workspaces — status and workspace_id are required on input', async () => {
			mockFetchSuccess({ nodes: [{ $id: 'x', id: 'real-x', type: 'task' }], edges: [] })

			const handler = getHandler('create_objects')
			await handler({
				workspace_id: 'ws-default-123',
				nodes: [{ $id: 'x', type: 'task', status: 'todo' }],
				edges: [],
			})

			const wsCalls = vi
				.mocked(fetch)
				.mock.calls.filter((c) => (c[0] as string).endsWith('/api/workspaces'))
			expect(wsCalls).toHaveLength(0)
		})
	})

	describe('get_objects handler', () => {
		it('GETs /api/objects/:id/graph for each ID', async () => {
			mockFetchSuccess({ id: '1', title: 'Test' })

			const handler = getHandler('get_objects')
			const result = (await handler({ ids: ['id-1', 'id-2'] })) as {
				content: Array<{ text: string }>
			}

			// One graph fetch per id, plus one shared workspace fetch for the
			// always-on `setup` block (shared across the whole batch, not per id).
			expect(fetch).toHaveBeenCalledTimes(3)
			expect(fetch).toHaveBeenCalledWith(
				'http://localhost:3000/api/objects/id-1/graph',
				expect.anything(),
			)
			expect(fetch).toHaveBeenCalledWith(
				'http://localhost:3000/api/objects/id-2/graph',
				expect.anything(),
			)

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed).toHaveLength(2)
			expect(parsed[0].success).toBe(true)
		})

		it('default response is the lean core-fields projection — no graph context leaks to the model', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/objects/bet-1/graph')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({
								object: {
									id: 'bet-1',
									type: 'bet',
									title: 'Bet 1',
									status: 'active',
									content: 'Full body text',
									metadata: { key: 'value' },
									workspaceId: 'ws-1',
								},
								relationships: [
									{
										id: 'rel-1',
										sourceId: 'bet-1',
										targetId: 'task-1',
										type: 'breaks_into',
										targetTitle: 'Task 1',
									},
								],
								connected_objects: [
									{ id: 'task-1', type: 'task', title: 'Task 1', status: 'todo' },
								],
								events: [{ id: 'evt-1', action: 'commented' }],
								files: [{ id: 'file-1', name: 'note.md' }],
							}),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})

			const handler = getHandler('get_objects')
			const result = (await handler({ ids: ['bet-1'] })) as {
				content: Array<{ text: string }>
				structuredContent: {
					heroCard: { object?: { id: string }; relationships?: unknown }
					results: Array<{ id: string; success: boolean }>
					objects: Array<{
						object: Record<string, unknown>
						relationships?: unknown
						connected_objects?: unknown
						events?: unknown
						files?: unknown
					}>
				}
			}

			expect(result.structuredContent.heroCard.object?.id).toBe('bet-1')
			expect(result.structuredContent.heroCard.relationships).toBeUndefined()

			// Canonical object body lives at `objects[]` — one entry per successful id,
			// carrying only `object` and the always-on `setup` block (no
			// relationships/connected_objects/events/files).
			const first = result.structuredContent.objects[0]
			expect(Object.keys(first).sort()).toEqual(['object', 'setup'])
			// Per-object payload: exactly the core six (url is omitted when
			// webAppBaseUrl isn't configured on the test rig — the injection is
			// covered separately in the `url field injection` suite).
			expect(Object.keys(first.object).sort()).toEqual([
				'contextLine',
				'id',
				'status',
				'title',
				'type',
				'workspaceId',
			])
			expect(first.object.content).toBeUndefined()
			// content[0].text is what the LLM actually reads — must also carry the lean shape.
			const parsed = JSON.parse(result.content[0].text) as Array<{
				result: { object: Record<string, unknown> }
			}>
			expect(Object.keys(parsed[0].result.object).sort()).toEqual([
				'contextLine',
				'id',
				'status',
				'title',
				'type',
				'workspaceId',
			])
		})

		it('opts back into extra blocks when include: is passed', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/objects/bet-2/graph')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({
								object: { id: 'bet-2', type: 'bet', title: 'Bet 2', status: 'active' },
								relationships: [
									{
										id: 'rel-2',
										sourceId: 'bet-2',
										targetId: 'task-2',
										type: 'breaks_into',
										targetTitle: 'Task 2',
									},
								],
								connected_objects: [
									{ id: 'task-2', type: 'task', title: 'Task 2', status: 'todo' },
								],
							}),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})

			const handler = getHandler('get_objects')
			const result = (await handler({
				ids: ['bet-2'],
				include: ['relationships', 'connected_objects'],
			})) as {
				structuredContent: {
					objects: Array<{ relationships?: unknown[]; connected_objects?: unknown[] }>
				}
			}

			expect(result.structuredContent.objects[0].relationships).toHaveLength(1)
			expect(result.structuredContent.objects[0].connected_objects).toHaveLength(1)
		})

		it('emits each object body exactly once across heroCard, results, and objects', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				const match = urlStr.match(/\/api\/objects\/([^/]+)\/graph/)
				const id = match?.[1] ?? 'unknown'
				return {
					ok: true,
					json: () =>
						Promise.resolve({
							object: { id, type: 'bet', title: `Bet ${id}`, status: 'active' },
							relationships: [],
							connected_objects: [],
						}),
				} as Response
			})

			const handler = getHandler('get_objects')
			const result = (await handler({ ids: ['bet-a', 'bet-b'] })) as {
				structuredContent: {
					heroCard: {
						object?: { id: string }
						objects?: Array<{ id: string; relationships?: unknown; connected_objects?: unknown }>
					}
					results: Array<{ id: string; success: boolean; result?: unknown }>
					objects: Array<{ object: { id: string }; relationships?: unknown }>
				}
			}

			// heroCard entries must be the lean HeroCardObject shape — no full body.
			const heroEntries = result.structuredContent.heroCard.objects ?? []
			for (const entry of heroEntries) {
				expect(entry.relationships).toBeUndefined()
				expect(entry.connected_objects).toBeUndefined()
			}

			// results[] is now a per-id envelope — no object body nested under .result.
			for (const r of result.structuredContent.results) {
				expect(r).not.toHaveProperty('result')
				expect(typeof r.id).toBe('string')
				expect(typeof r.success).toBe('boolean')
			}

			// objects[] is the canonical body location — exactly one entry per id.
			const bodyIds = result.structuredContent.objects.map((o) => o.object.id)
			expect(bodyIds).toEqual(['bet-a', 'bet-b'])
			expect(new Set(bodyIds).size).toBe(bodyIds.length)
		})
	})

	describe('list_objects handler', () => {
		it('GETs /api/objects with query params', async () => {
			mockFetchSuccess([])

			const handler = getHandler('list_objects')
			await handler({ type: 'task', limit: 10 })

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).toContain('/api/objects?')
			expect(calledUrl).toContain('type=task')
			// The cursor walk always fetches one extra row (the "has more"
			// sentinel), so the requested limit of 10 becomes 11 on the wire.
			expect(calledUrl).toContain('limit=11')
			expect(calledUrl).toContain('snapshot_at=')
		})

		it('forwards updated_before and updated_after to the route', async () => {
			mockFetchSuccess([])

			const handler = getHandler('list_objects')
			await handler({
				updated_before: '2026-06-30T12:00:00.000Z',
				updated_after: '2026-06-29T12:00:00.000Z',
			})

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).toContain('updated_before=2026-06-30T12%3A00%3A00.000Z')
			expect(calledUrl).toContain('updated_after=2026-06-29T12%3A00%3A00.000Z')
		})

		// Tool-level proof that sort=updated_at_asc surfaces rows in ascending
		// updated_at order: the dispatcher routes the MCP sort to the route's
		// (sort=updatedAt, order=asc) contract, and the mocked route returns
		// rows in that order. The route's actual ordering is covered by T2's
		// integration tests against real Postgres.
		it('maps sort=updated_at_asc to sort=updatedAt&order=asc and returns rows in that order', async () => {
			const ascRows = [
				{ id: 'oldest', updatedAt: '2026-06-20T00:00:00.000Z' },
				{ id: 'middle', updatedAt: '2026-06-25T00:00:00.000Z' },
				{ id: 'newest', updatedAt: '2026-06-30T00:00:00.000Z' },
			]
			mockFetchSuccess(ascRows)

			const handler = getHandler('list_objects')
			const result = (await handler({ sort: 'updated_at_asc' })) as {
				structuredContent: { objects: Array<{ id: string }> }
			}

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).toContain('sort=updatedAt')
			expect(calledUrl).toContain('order=asc')
			expect(result.structuredContent.objects.map((o) => o.id)).toEqual([
				'oldest',
				'middle',
				'newest',
			])
		})

		it('maps sort=updated_at_desc to sort=updatedAt&order=desc', async () => {
			mockFetchSuccess([])

			const handler = getHandler('list_objects')
			await handler({ sort: 'updated_at_desc' })

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).toContain('sort=updatedAt')
			expect(calledUrl).toContain('order=desc')
		})

		it('sorts by createdAt (the cursor walk order), not updatedAt, when no sort is passed', async () => {
			mockFetchSuccess([])

			const handler = getHandler('list_objects')
			await handler({ type: 'task' })

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).toContain('sort=createdAt')
			expect(calledUrl).toContain('order=desc')
			expect(calledUrl).not.toContain('sort=updatedAt')
		})

		it('forwards each metadata_eq entry as metadata.<field>=<value>', async () => {
			mockFetchSuccess([])

			const handler = getHandler('list_objects')
			await handler({ metadata_eq: { segment: 'enterprise', confidence: 'high' } })

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).toContain('metadata.segment=enterprise')
			expect(calledUrl).toContain('metadata.confidence=high')
		})

		it('omits metadata.* params when metadata_eq is not supplied', async () => {
			mockFetchSuccess([])

			const handler = getHandler('list_objects')
			await handler({ type: 'task' })

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).not.toContain('metadata.')
		})

		it('forwards include_archived=true to the route when opted in', async () => {
			mockFetchSuccess([])

			const handler = getHandler('list_objects')
			await handler({ include_archived: true })

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).toContain('include_archived=true')
		})

		it('omits include_archived from the URL when the flag defaults to false', async () => {
			mockFetchSuccess([])

			const handler = getHandler('list_objects')
			await handler({})

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).not.toContain('include_archived=')
		})
	})

	describe('search_objects handler', () => {
		it('forwards driver_id as driver and updated_after to the route', async () => {
			mockFetchSuccess([])
			const driverId = '550e8400-e29b-41d4-a716-446655440000'

			const handler = getHandler('search_objects')
			await handler({
				q: 'bet',
				driver_id: driverId,
				updated_after: '2026-06-29T12:00:00.000Z',
			})

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).toContain('/api/objects/search?')
			expect(calledUrl).toContain('q=bet')
			expect(calledUrl).toContain(`driver=${driverId}`)
			expect(calledUrl).toContain('updated_after=2026-06-29T12%3A00%3A00.000Z')
		})

		it('omits driver and updated_after when the params are not supplied', async () => {
			mockFetchSuccess([])

			const handler = getHandler('search_objects')
			await handler({ q: 'bet' })

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).toContain('/api/objects/search?')
			expect(calledUrl).toContain('q=bet')
			expect(calledUrl).not.toContain('driver=')
			expect(calledUrl).not.toContain('updated_after=')
		})

		it('composes driver_id and updated_after additively with type + q', async () => {
			mockFetchSuccess([])
			const driverId = '550e8400-e29b-41d4-a716-446655440000'

			const handler = getHandler('search_objects')
			await handler({
				q: 'onboarding',
				type: 'task',
				driver_id: driverId,
				updated_after: '2026-06-29T12:00:00.000Z',
			})

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).toContain('q=onboarding')
			expect(calledUrl).toContain('type=task')
			expect(calledUrl).toContain(`driver=${driverId}`)
			expect(calledUrl).toContain('updated_after=2026-06-29T12%3A00%3A00.000Z')
		})

		it('forwards each metadata_eq entry as metadata.<field>=<value>', async () => {
			mockFetchSuccess([])

			const handler = getHandler('search_objects')
			await handler({ q: 'bet', metadata_eq: { promotion_mode: 'human_approved' } })

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).toContain('q=bet')
			expect(calledUrl).toContain('metadata.promotion_mode=human_approved')
		})

		it('omits metadata.* params when metadata_eq is not supplied', async () => {
			mockFetchSuccess([])

			const handler = getHandler('search_objects')
			await handler({ q: 'bet' })

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).not.toContain('metadata.')
		})

		it('forwards include_archived=true to the route when opted in', async () => {
			mockFetchSuccess([])

			const handler = getHandler('search_objects')
			await handler({ q: 'bet', include_archived: true })

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).toContain('include_archived=true')
		})

		it('omits include_archived from the URL when the flag defaults to false', async () => {
			mockFetchSuccess([])

			const handler = getHandler('search_objects')
			await handler({ q: 'bet' })

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).not.toContain('include_archived=')
		})
	})

	describe('list_sessions handler', () => {
		it('forwards updated_before and updated_after to the route', async () => {
			mockFetchSuccess([])

			const handler = getHandler('list_sessions')
			await handler({
				updated_before: '2026-06-30T12:00:00.000Z',
				updated_after: '2026-06-29T12:00:00.000Z',
			})

			const sessionsCall = vi
				.mocked(fetch)
				.mock.calls.find((c) => (c[0] as string).includes('/api/sessions?'))
			expect(sessionsCall).toBeDefined()
			const calledUrl = sessionsCall?.[0] as string
			expect(calledUrl).toContain('updated_before=2026-06-30T12%3A00%3A00.000Z')
			expect(calledUrl).toContain('updated_after=2026-06-29T12%3A00%3A00.000Z')
		})

		it('forwards trigger_id, before and verbose=true to the route', async () => {
			mockFetchSuccess([])

			const handler = getHandler('list_sessions')
			await handler({
				trigger_id: '3f6fd7e1-92f3-46d0-adfb-f93bfea9f810',
				before: '2026-06-30T12:00:00.000Z',
				verbose: true,
			})

			const sessionsCall = vi
				.mocked(fetch)
				.mock.calls.find((c) => (c[0] as string).includes('/api/sessions?'))
			const calledUrl = sessionsCall?.[0] as string
			expect(calledUrl).toContain('trigger_id=3f6fd7e1-92f3-46d0-adfb-f93bfea9f810')
			expect(calledUrl).toContain('before=2026-06-30T12%3A00%3A00.000Z')
			expect(calledUrl).toContain('verbose=true')
		})

		it('omits verbose from the query when false so the lean default applies', async () => {
			mockFetchSuccess([])

			const handler = getHandler('list_sessions')
			await handler({ verbose: false })

			const sessionsCall = vi
				.mocked(fetch)
				.mock.calls.find((c) => (c[0] as string).includes('/api/sessions?'))
			expect(sessionsCall?.[0] as string).not.toContain('verbose=')
		})
	})

	describe('list_notifications handler', () => {
		it('forwards status and order to the route', async () => {
			mockFetchSuccess([])

			const handler = getHandler('list_notifications')
			await handler({ status: 'pending', kind: 'for_you', order: 'desc' })

			const call = vi
				.mocked(fetch)
				.mock.calls.find((c) => (c[0] as string).includes('/api/notifications?'))
			const calledUrl = call?.[0] as string
			expect(calledUrl).toContain('status=pending')
			expect(calledUrl).toContain('kind=for_you')
			expect(calledUrl).toContain('order=desc')
		})

		it('omits order when not given so the route default applies', async () => {
			mockFetchSuccess([])

			const handler = getHandler('list_notifications')
			await handler({ status: 'dismissed' })

			const call = vi
				.mocked(fetch)
				.mock.calls.find((c) => (c[0] as string).includes('/api/notifications?'))
			expect(call?.[0] as string).not.toContain('order=')
		})
	})

	describe('get_daily_digest handler', () => {
		it('reads the digest route and forwards the timezone', async () => {
			mockFetchSuccess({ done: [] })

			const handler = getHandler('get_daily_digest')
			await handler({ timezone: 'Europe/Copenhagen' })

			const call = vi
				.mocked(fetch)
				.mock.calls.find((c) => (c[0] as string).includes('/api/held-sends/digest'))
			expect(call?.[0] as string).toContain('timezone=Europe%2FCopenhagen')
		})

		it('asks without a timezone when none is given', async () => {
			mockFetchSuccess({ done: [] })

			const handler = getHandler('get_daily_digest')
			await handler({})

			const call = vi
				.mocked(fetch)
				.mock.calls.find((c) => (c[0] as string).includes('/api/held-sends/digest'))
			expect(call?.[0] as string).not.toContain('timezone=')
		})
	})

	describe('get_session_activity handler', () => {
		const sid = '11111111-1111-4111-8111-111111111111'
		const payload = {
			session_id: sid,
			turns: [{ message_id: 7, steps: [{ id: '1-0', kind: 'tool_use', label: 'Using Read' }] }],
			oldest_log_id: 1,
			has_older: false,
		}

		it('forwards paging params and returns the same full payload on both channels', async () => {
			mockFetchSuccess(payload)
			const handler = getHandler('get_session_activity')
			const result = (await handler({
				id: sid,
				limit_turns: 3,
				message_id: 7,
				before_log_id: 99,
			})) as { content: Array<{ text: string }>; structuredContent: unknown }

			const calledUrl = vi.mocked(fetch).mock.calls[0][0] as string
			expect(calledUrl).toContain(`/api/sessions/${sid}/activity?`)
			expect(calledUrl).toContain('limit_turns=3')
			expect(calledUrl).toContain('message_id=7')
			expect(calledUrl).toContain('before_log_id=99')
			expect(result.structuredContent).toEqual(payload)
			expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent)
		})

		it('states it is read-only and names its write counterparts', async () => {
			const { tools } = await import('../tools')
			const d = tools.get_session_activity.description
			expect(d).toContain('read-only')
			expect(d).toContain('stop_session')
		})
	})

	describe('update_objects handler — file attachments', () => {
		it('attaches files via `attach_file_ids` as `attached` relationships', async () => {
			// PATCH the object, GET (per file, returns empty → not yet attached),
			// then POST a relationship per file.
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const method = (init as RequestInit | undefined)?.method ?? 'GET'
				const urlStr = url as string
				if (method === 'PATCH') {
					return {
						ok: true,
						json: () => Promise.resolve({ id: 'obj-1', type: 'bet' }),
					} as Response
				}
				if (method === 'GET' && urlStr.includes('/api/relationships?')) {
					return { ok: true, json: () => Promise.resolve([]) } as Response
				}
				return { ok: true, json: () => Promise.resolve({ id: 'rel-1' }) } as Response
			})

			const handler = getHandler('update_objects')
			const result = (await handler({
				updates: [
					{
						id: '11111111-1111-1111-1111-111111111111',
						title: 'New title',
						attach_file_ids: [
							'22222222-2222-2222-2222-222222222222',
							'33333333-3333-3333-3333-333333333333',
						],
					},
				],
			})) as { content: Array<{ text: string }> }

			const relPosts = vi
				.mocked(fetch)
				.mock.calls.filter(
					(c) =>
						(c[0] as string).endsWith('/api/relationships') &&
						((c[1] as RequestInit | undefined)?.method ?? 'GET') === 'POST',
				)
			expect(relPosts).toHaveLength(2)
			for (const call of relPosts) {
				const body = JSON.parse((call[1] as RequestInit).body as string)
				expect(body.source_id).toBe('11111111-1111-1111-1111-111111111111')
				// Real type from the PATCH response, not the generic 'object' — matches
				// what create_objects and the web UI write.
				expect(body.source_type).toBe('bet')
				expect(body.target_type).toBe('file')
				expect(body.type).toBe('attached')
			}

			const parsed = JSON.parse(result.content[0].text)
			const attachments = parsed.results.filter(
				(e: { type: string }) => e.type === 'file_attachment',
			)
			expect(attachments).toHaveLength(2)
			expect(attachments.every((a: { success: boolean }) => a.success)).toBe(true)
			expect(attachments.every((a: { skipped?: boolean }) => !a.skipped)).toBe(true)
		})

		it('skips a duplicate attach as a success+skipped no-op without POSTing', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const method = (init as RequestInit | undefined)?.method ?? 'GET'
				const urlStr = url as string
				if (method === 'GET' && urlStr.includes('/api/relationships?')) {
					return {
						ok: true,
						json: () => Promise.resolve([{ id: 'rel-existing', targetType: 'file' }]),
					} as Response
				}
				if (method === 'GET' && urlStr.includes('/api/objects/')) {
					return { ok: true, json: () => Promise.resolve({ id: 'obj-1', type: 'bet' }) } as Response
				}
				// Any unexpected call (e.g. a POST) returns OK so we can detect it
				// via the call-count assertion below rather than crashing the test.
				return { ok: true, json: () => Promise.resolve({}) } as Response
			})

			const handler = getHandler('update_objects')
			const result = (await handler({
				updates: [
					{
						id: '11111111-1111-1111-1111-111111111111',
						attach_file_ids: ['22222222-2222-2222-2222-222222222222'],
					},
				],
			})) as { content: Array<{ text: string }> }

			const relPosts = vi
				.mocked(fetch)
				.mock.calls.filter(
					(c) =>
						(c[0] as string).endsWith('/api/relationships') &&
						((c[1] as RequestInit | undefined)?.method ?? 'GET') === 'POST',
				)
			expect(relPosts).toHaveLength(0)

			const parsed = JSON.parse(result.content[0].text)
			const attachments = parsed.results.filter(
				(e: { type: string }) => e.type === 'file_attachment',
			)
			expect(attachments).toHaveLength(1)
			expect(attachments[0].success).toBe(true)
			expect(attachments[0].skipped).toBe(true)
		})

		it('skips the PATCH when an update only contains attach_file_ids', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const method = (init as RequestInit | undefined)?.method ?? 'GET'
				const urlStr = url as string
				if (method === 'GET' && urlStr.includes('/api/relationships?')) {
					return { ok: true, json: () => Promise.resolve([]) } as Response
				}
				if (method === 'GET' && urlStr.includes('/api/objects/')) {
					return {
						ok: true,
						json: () => Promise.resolve({ id: 'obj-1', type: 'task' }),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve({ id: 'rel-1' }) } as Response
			})

			const handler = getHandler('update_objects')
			await handler({
				updates: [
					{
						id: '11111111-1111-1111-1111-111111111111',
						attach_file_ids: ['22222222-2222-2222-2222-222222222222'],
					},
				],
			})

			// No PATCH — the handler must instead GET the object once to learn its
			// type, then POST the relationship using that type as source_type.
			const patchCalls = vi
				.mocked(fetch)
				.mock.calls.filter((c) => ((c[1] as RequestInit).method ?? 'GET') === 'PATCH')
			expect(patchCalls).toHaveLength(0)

			const relPost = vi
				.mocked(fetch)
				.mock.calls.find(
					(c) =>
						(c[0] as string).endsWith('/api/relationships') &&
						((c[1] as RequestInit | undefined)?.method ?? 'GET') === 'POST',
				)
			expect(relPost).toBeDefined()
			const body = JSON.parse((relPost?.[1] as RequestInit).body as string)
			expect(body.source_type).toBe('task')
		})

		it('detaches files via `detach_file_ids` by looking up the relationship and deleting it', async () => {
			vi.spyOn(globalThis, 'fetch')
				// GET /api/relationships?source_id=...&target_id=...&type=attached
				.mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve([{ id: 'rel-99', targetType: 'file' }]),
				} as Response)
				// DELETE /api/relationships/rel-99
				.mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve({ deleted: true }),
				} as Response)

			const handler = getHandler('update_objects')
			const result = (await handler({
				updates: [
					{
						id: '11111111-1111-1111-1111-111111111111',
						detach_file_ids: ['22222222-2222-2222-2222-222222222222'],
					},
				],
			})) as { content: Array<{ text: string }> }

			const calls = vi.mocked(fetch).mock.calls
			expect(calls[0][0]).toMatch(/\/api\/relationships\?.*type=attached/)
			expect(calls[1][0]).toBe('http://localhost:3000/api/relationships/rel-99')
			expect((calls[1][1] as RequestInit).method).toBe('DELETE')

			const parsed = JSON.parse(result.content[0].text)
			const detachments = parsed.results.filter(
				(e: { type: string }) => e.type === 'file_detachment',
			)
			expect(detachments).toHaveLength(1)
			expect(detachments[0].success).toBe(true)
		})

		it('reports a clear error when detach target has no matching attachment', async () => {
			vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
				ok: true,
				json: () => Promise.resolve([]),
			} as Response)

			const handler = getHandler('update_objects')
			const result = (await handler({
				updates: [
					{
						id: '11111111-1111-1111-1111-111111111111',
						detach_file_ids: ['22222222-2222-2222-2222-222222222222'],
					},
				],
			})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.results[0].type).toBe('file_detachment')
			expect(parsed.results[0].success).toBe(false)
			expect(parsed.results[0].error.reason).toMatch(/no attached relationship/i)
		})
	})

	describe('delete_object handler', () => {
		it('DELETEs /api/objects/:id', async () => {
			mockFetchSuccess({})

			const handler = getHandler('delete_object')
			await handler({ id: 'obj-123' })

			expect(fetch).toHaveBeenCalledWith(
				'http://localhost:3000/api/objects/obj-123',
				expect.objectContaining({ method: 'DELETE' }),
			)
		})
	})

	describe('create_relationship handler', () => {
		const OBJ_A = '11111111-1111-4111-8111-111111111111'
		const OBJ_B = '22222222-2222-4222-8222-222222222222'
		const FILE_A = '33333333-3333-4333-8333-333333333333'
		const FILE_B = '44444444-4444-4444-8444-444444444444'

		/**
		 * Mock a workspace where two ids live in `objects` and two ids live in
		 * `files`. The MCP tool preflights each endpoint by hitting
		 * `/api/files/:id` first and falling back to `/api/objects/:id`; both
		 * routes 404 when the id doesn't belong. Anything else 500s.
		 */
		function mockWorkspace(existing: Set<string>, filesSet: Set<string>) {
			const relRows: Array<Record<string, unknown>> = []
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const u = String(url)
				const filesMatch = u.match(/\/api\/files\/([0-9a-fA-F-]{36})$/)
				if (filesMatch) {
					const id = filesMatch[1] as string
					if (filesSet.has(id)) {
						return {
							ok: true,
							headers: new Headers(),
							json: () => Promise.resolve({ id, name: `file-${id}` }),
						} as Response
					}
					return {
						ok: false,
						status: 404,
						headers: new Headers(),
						text: () => Promise.resolve('{"error":{"code":"NOT_FOUND","message":"not found"}}'),
					} as unknown as Response
				}
				const objectsMatch = u.match(/\/api\/objects\/([0-9a-fA-F-]{36})$/)
				if (objectsMatch) {
					const id = objectsMatch[1] as string
					if (existing.has(id) && !filesSet.has(id)) {
						return {
							ok: true,
							headers: new Headers(),
							json: () => Promise.resolve({ id, title: `obj-${id}` }),
						} as Response
					}
					return {
						ok: false,
						status: 404,
						headers: new Headers(),
						text: () => Promise.resolve('{"error":{"code":"NOT_FOUND","message":"not found"}}'),
					} as unknown as Response
				}
				if (u.endsWith('/api/relationships') && (init?.method ?? 'GET') === 'POST') {
					const body = JSON.parse((init as RequestInit).body as string) as {
						source_id: string
						target_id: string
						type: string
					}
					// Idempotency mirror: (source_id, target_id, type) unique.
					const existing = relRows.find(
						(r) =>
							r.sourceId === body.source_id &&
							r.targetId === body.target_id &&
							r.type === body.type,
					)
					const row = existing ?? {
						id: `rel-${relRows.length + 1}`,
						sourceId: body.source_id,
						targetId: body.target_id,
						type: body.type,
						sourceType: filesSet.has(body.source_id) ? 'file' : 'object',
						targetType: filesSet.has(body.target_id) ? 'file' : 'object',
						createdAt: '2026-09-22T00:00:00.000Z',
						sourceTitle: filesSet.has(body.source_id)
							? `file-${body.source_id}`
							: `obj-${body.source_id}`,
						targetTitle: filesSet.has(body.target_id)
							? `file-${body.target_id}`
							: `obj-${body.target_id}`,
					}
					if (!existing) relRows.push(row)
					return {
						ok: true,
						status: 201,
						headers: new Headers(),
						json: () => Promise.resolve(row),
					} as Response
				}
				return {
					ok: false,
					status: 500,
					headers: new Headers(),
					text: () => Promise.resolve('{"error":{"code":"INTERNAL_ERROR","message":"unexpected"}}'),
				} as unknown as Response
			})
			return { relRows }
		}

		it.each([
			['object', 'object', OBJ_A, OBJ_B],
			['object', 'file', OBJ_A, FILE_A],
			['file', 'object', FILE_A, OBJ_A],
			['file', 'file', FILE_A, FILE_B],
		])(
			'round-trips a %s → %s pair — server derives types from ids',
			async (_sourceKind, _targetKind, sourceId, targetId) => {
				mockWorkspace(new Set([OBJ_A, OBJ_B, FILE_A, FILE_B]), new Set([FILE_A, FILE_B]))
				const handler = getHandler('create_relationship')
				const result = (await handler({
					workspace_id: 'ws-1',
					source_id: sourceId,
					target_id: targetId,
					type: 'relates_to',
				})) as { structuredContent: { relationship: Record<string, unknown> } }
				expect(result.structuredContent.relationship.sourceId).toBe(sourceId)
				expect(result.structuredContent.relationship.targetId).toBe(targetId)

				// The POST body must NOT reflect caller-supplied labels; the
				// preflight resolved kinds from the ids and passed them as
				// placeholders the server derives past anyway.
				const relCall = vi
					.mocked(fetch)
					.mock.calls.find(
						(c) =>
							(c[0] as string).endsWith('/api/relationships') &&
							(c[1] as RequestInit).method === 'POST',
					)
				expect(relCall).toBeDefined()
				const relBody = JSON.parse((relCall?.[1] as RequestInit).body as string)
				expect(relBody.source_id).toBe(sourceId)
				expect(relBody.target_id).toBe(targetId)
				expect(relBody.type).toBe('relates_to')
			},
		)

		it('returns 404 when source_id belongs to neither an object nor a file', async () => {
			mockWorkspace(new Set([OBJ_A]), new Set())
			const handler = getHandler('create_relationship')
			const reason = await errorReason(
				handler({
					workspace_id: 'ws-1',
					source_id: OBJ_B,
					target_id: OBJ_A,
					type: 'relates_to',
				}),
			)
			expect(reason).toMatch(/Not found/)
		})

		it('returns 404 when target_id is unknown', async () => {
			mockWorkspace(new Set([OBJ_A]), new Set([FILE_A]))
			const handler = getHandler('create_relationship')
			const reason = await errorReason(
				handler({
					workspace_id: 'ws-1',
					source_id: OBJ_A,
					target_id: OBJ_B,
					type: 'relates_to',
				}),
			)
			expect(reason).toMatch(/Not found/)
		})

		it('is idempotent — double-call with identical params returns the same row', async () => {
			const { relRows } = mockWorkspace(new Set([OBJ_A, FILE_A]), new Set([FILE_A]))
			const handler = getHandler('create_relationship')

			const first = (await handler({
				workspace_id: 'ws-1',
				source_id: OBJ_A,
				target_id: FILE_A,
				type: 'attached',
			})) as { structuredContent: { relationship: { id: string } } }
			const second = (await handler({
				workspace_id: 'ws-1',
				source_id: OBJ_A,
				target_id: FILE_A,
				type: 'attached',
			})) as { structuredContent: { relationship: { id: string } } }

			expect(first.structuredContent.relationship.id).toBe(second.structuredContent.relationship.id)
			expect(relRows).toHaveLength(1)
		})

		it('ignores caller-supplied source_type / target_type labels', async () => {
			mockWorkspace(new Set([OBJ_A, FILE_A]), new Set([FILE_A]))
			const handler = getHandler('create_relationship')
			await handler({
				workspace_id: 'ws-1',
				source_id: OBJ_A,
				target_id: FILE_A,
				type: 'attached',
				// These would be stripped by the schema and never reach the
				// wire. The handler derives kinds from the id itself.
				source_type: 'anything',
				target_type: 'anything-else',
			})
			const relCall = vi
				.mocked(fetch)
				.mock.calls.find(
					(c) =>
						(c[0] as string).endsWith('/api/relationships') &&
						(c[1] as RequestInit).method === 'POST',
				)
			const relBody = JSON.parse((relCall?.[1] as RequestInit).body as string)
			expect(relBody.source_type).toBe('object')
			expect(relBody.target_type).toBe('file')
		})
	})

	describe('create_actor handler', () => {
		// Collects every request the handler makes, answering /api/actors with a
		// created agent and everything else with an empty object.
		function recordRequests() {
			const requests: Array<{
				url: string
				method?: string
				headers: Record<string, string>
				body: Record<string, unknown> | undefined
			}> = []
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const req = init as RequestInit | undefined
				requests.push({
					url: String(url),
					method: req?.method,
					headers: (req?.headers ?? {}) as Record<string, string>,
					body: req?.body ? JSON.parse(req.body as string) : undefined,
				})
				const isCreate = String(url).endsWith('/api/actors') && req?.method === 'POST'
				return {
					ok: true,
					headers: new Headers(),
					json: () => Promise.resolve(isCreate ? { id: 'actor-new' } : {}),
				} as Response
			})
			return requests
		}

		it('sends the API key and workspace_id on the agent create call', async () => {
			const requests = recordRequests()

			const handler = getHandler('create_actor')
			await handler({ type: 'agent', name: 'Bot', workspace_id: 'ws-123' })

			const create = requests.find((r) => r.url === 'http://localhost:3000/api/actors')
			expect(create?.method).toBe('POST')
			expect(create?.headers.Authorization).toBe('Bearer ank_testkey123')
			expect(create?.body).toMatchObject({ type: 'agent', name: 'Bot', workspace_id: 'ws-123' })
		})

		it('forwards first_steps and needed_integrations on the agent create call', async () => {
			const requests = recordRequests()
			const firstSteps = [
				{ label: 'Summarise open bugs', prompt: 'Summarise open bugs', action: 'send' },
				{ label: 'Draft a reply', prompt: 'Draft a reply to: ', action: 'fill' },
			]

			const handler = getHandler('create_actor')
			await handler({
				type: 'agent',
				name: 'Bot',
				workspace_id: 'ws-123',
				first_steps: firstSteps,
				needed_integrations: ['linear', 'gmail'],
			})

			const create = requests.find((r) => r.url === 'http://localhost:3000/api/actors')
			expect(create?.body).toMatchObject({
				first_steps: firstSteps,
				needed_integrations: ['linear', 'gmail'],
			})
		})

		it('does not add the agent to the workspace in a second call, and reports member', async () => {
			const requests = recordRequests()

			const handler = getHandler('create_actor')
			const result = (await handler({
				type: 'agent',
				name: 'Bot',
				workspace_id: 'ws-123',
			})) as { content: Array<{ text: string }> }

			const creates = requests.filter((r) => r.url.endsWith('/api/actors') && r.method === 'POST')
			expect(creates).toHaveLength(1)
			expect(requests.filter((r) => r.url.includes('/members'))).toHaveLength(0)
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.workspace_id).toBe('ws-123')
			expect(parsed.role).toBe('member')
		})

		it('ignores the role argument for agents: no role is sent and member is reported', async () => {
			const requests = recordRequests()

			const handler = getHandler('create_actor')
			const result = (await handler({
				type: 'agent',
				name: 'Bot',
				workspace_id: 'ws-123',
				role: 'admin',
			})) as { content: Array<{ text: string }> }

			const create = requests.find((r) => r.url === 'http://localhost:3000/api/actors')
			expect(create?.body).not.toHaveProperty('role')
			expect(JSON.parse(result.content[0].text).role).toBe('member')
		})

		it('sends no tools or llm_config unless the caller supplied them', async () => {
			const requests = recordRequests()

			const handler = getHandler('create_actor')
			await handler({ type: 'agent', name: 'Bot', workspace_id: 'ws-123' })

			const create = requests.find((r) => r.url === 'http://localhost:3000/api/actors')
			expect(create?.body).not.toHaveProperty('tools')
			expect(create?.body).not.toHaveProperty('llm_config')
			expect(create?.body).not.toHaveProperty('llm_provider')
		})

		it('uses the default workspace when an agent create names none', async () => {
			const requests = recordRequests()

			const handler = getHandler('create_actor')
			await handler({ type: 'agent', name: 'Bot' })

			const create = requests.find((r) => r.url === 'http://localhost:3000/api/actors')
			expect(create?.body).toMatchObject({ workspace_id: 'ws-default-123' })
		})

		it('sends auto_create_workspace agents with the key and no workspace_id', async () => {
			const requests = recordRequests()

			const handler = getHandler('create_actor')
			await handler({ type: 'agent', name: 'Bot', auto_create_workspace: true })

			const create = requests.find((r) => r.url === 'http://localhost:3000/api/actors')
			expect(create?.headers.Authorization).toBe('Bearer ank_testkey123')
			expect(create?.body).not.toHaveProperty('workspace_id')
			expect(requests.filter((r) => r.url.includes('/members'))).toHaveLength(0)
		})

		it('still signs a human up without a key and invites them instead of adding them by id', async () => {
			const requests = recordRequests()

			const handler = getHandler('create_actor')
			await handler({
				type: 'human',
				name: 'Pat',
				email: 'pat@example.com',
				workspace_id: 'ws-123',
				role: 'member',
			})

			const create = requests.find((r) => r.url === 'http://localhost:3000/api/actors')
			expect(create?.body).not.toHaveProperty('workspace_id')
			expect(requests.filter((r) => r.url.includes('/members'))).toHaveLength(0)
			const invite = requests.find((r) => r.url === 'http://localhost:3000/api/invites')
			expect(invite?.method).toBe('POST')
			expect(invite?.body).toEqual({
				workspaceId: 'ws-123',
				email: 'pat@example.com',
				role: 'member',
			})
		})

		it('splits the merged llm_config into llm_provider + llm_config on the POST body', async () => {
			// create_actor also makes follow-up calls (setup block) — isolate the
			// /api/actors call specifically rather than assuming it's the only
			// (or last) fetch call.
			let actorsPostBody: unknown
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				if (String(url) === 'http://localhost:3000/api/actors') {
					actorsPostBody = JSON.parse(init?.body as string)
					return {
						ok: true,
						headers: new Headers(),
						json: async () => ({
							id: 'actor-new',
							llm_provider: 'anthropic',
							llm_config: { model: 'claude-sonnet-5-5' },
						}),
					} as Response
				}
				return { ok: true, headers: new Headers(), json: async () => ({}) } as Response
			})

			const handler = getHandler('create_actor')
			const result = (await handler({
				type: 'agent',
				name: 'Bot',
				llm_config: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
			})) as { content: Array<{ text: string }> }

			expect(actorsPostBody).toMatchObject({
				llm_provider: 'anthropic',
				llm_config: { model: 'claude-sonnet-5-5' },
			})
			// The two API columns come back merged into one llm_config field, mirroring the input shape.
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.llm_config).toEqual({ provider: 'anthropic', model: 'claude-sonnet-5-5' })
			expect(parsed.llm_provider).toBeUndefined()
		})

		it('attaches skills on creation in a single batched call', async () => {
			const skillId1 = '660e8400-e29b-41d4-a716-446655440001'
			const skillId2 = '660e8400-e29b-41d4-a716-446655440002'
			const mockSkill1 = { id: skillId1, name: 'My Skill' }
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const u = String(url)
				const method = (init as RequestInit | undefined)?.method
				if (u.endsWith('/api/actors') && method === 'POST') {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve({ id: 'actor-new' }),
					} as Response
				}
				if (u.endsWith('/api/workspaces/ws-123/members')) {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve({}),
					} as Response
				}
				if (u.endsWith('/workspace-skills/batch')) {
					return {
						ok: true,
						headers: new Headers(),
						json: () =>
							Promise.resolve([
								{ workspaceSkillId: skillId1, success: true, skill: mockSkill1 },
								{
									workspaceSkillId: skillId2,
									success: false,
									error: 'Workspace skill not found',
								},
							]),
					} as Response
				}
				if (u.endsWith('/api/workspaces')) {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve([{ id: 'ws-123', settings: {} }]),
					} as Response
				}
				return { ok: true, headers: new Headers(), json: () => Promise.resolve({}) } as Response
			})

			const handler = getHandler('create_actor')
			const result = (await handler({
				type: 'agent',
				name: 'Bot',
				workspace_id: 'ws-123',
				attach_skill_ids: [skillId1, skillId2],
			})) as { content: Array<{ text: string }> }

			expect(fetch).toHaveBeenCalledWith(
				'http://localhost:3000/api/actors/actor-new/workspace-skills/batch',
				expect.objectContaining({ method: 'POST' }),
			)
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.attached_skills).toEqual([
				mockSkill1,
				{ skill_id: skillId2, error: 'Workspace skill not found' },
			])
			expect(parsed.partial_failure).toBe(true)
		})

		it('marks all requested skills failed when the batch call itself throws', async () => {
			const skillId1 = '660e8400-e29b-41d4-a716-446655440001'
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const u = String(url)
				if (u.endsWith('/api/actors')) {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve({ id: 'actor-new' }),
					} as Response
				}
				if (u.endsWith('/api/workspaces/ws-123/members')) {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve({}),
					} as Response
				}
				if (u.endsWith('/workspace-skills/batch')) {
					return {
						ok: false,
						status: 500,
						headers: new Headers(),
						text: () => Promise.resolve('Internal error'),
					} as Response
				}
				return { ok: true, headers: new Headers(), json: () => Promise.resolve([]) } as Response
			})

			const handler = getHandler('create_actor')
			const result = (await handler({
				type: 'agent',
				name: 'Bot',
				workspace_id: 'ws-123',
				attach_skill_ids: [skillId1],
			})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.partial_failure).toBe(true)
			expect(parsed.attached_skills[0].skill_id).toBe(skillId1)
			expect(typeof parsed.attached_skills[0].error).toBe('string')
		})

		it('chunks more than 50 skill ids into multiple batched calls and merges results in order', async () => {
			const skillIds = Array.from(
				{ length: 51 },
				(_, i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`,
			)
			const chunk1 = skillIds.slice(0, 50)
			const chunk2 = skillIds.slice(50)
			let batchCall = 0

			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const u = String(url)
				const method = (init as RequestInit | undefined)?.method
				if (u.endsWith('/api/actors') && method === 'POST') {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve({ id: 'actor-new' }),
					} as Response
				}
				if (u.endsWith('/api/workspaces/ws-123/members')) {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve({}),
					} as Response
				}
				if (u.endsWith('/workspace-skills/batch')) {
					batchCall += 1
					const chunk = batchCall === 1 ? chunk1 : chunk2
					return {
						ok: true,
						headers: new Headers(),
						json: () =>
							Promise.resolve(
								chunk.map((id) => ({ workspaceSkillId: id, success: true, skill: { id } })),
							),
					} as Response
				}
				if (u.endsWith('/api/workspaces')) {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve([{ id: 'ws-123', settings: {} }]),
					} as Response
				}
				return { ok: true, headers: new Headers(), json: () => Promise.resolve({}) } as Response
			})

			const handler = getHandler('create_actor')
			const result = (await handler({
				type: 'agent',
				name: 'Bot',
				workspace_id: 'ws-123',
				attach_skill_ids: skillIds,
			})) as { content: Array<{ text: string }> }

			const batchCalls = vi
				.mocked(fetch)
				.mock.calls.filter((c) => (c[0] as string).endsWith('/workspace-skills/batch'))
			expect(batchCalls).toHaveLength(2)
			const sentChunks = batchCalls.map(
				(call) =>
					(JSON.parse(call[1]?.body as string) as { workspaceSkillIds: string[] })
						.workspaceSkillIds,
			)
			expect(sentChunks[0]).toEqual(chunk1)
			expect(sentChunks[1]).toEqual(chunk2)

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.attached_skills).toEqual(skillIds.map((id) => ({ id })))
		})

		it('merges results across chunks when one chunk succeeds and another throws', async () => {
			const skillIds = Array.from(
				{ length: 51 },
				(_, i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`,
			)
			const chunk1 = skillIds.slice(0, 50)
			const chunk2 = skillIds.slice(50)
			let batchCall = 0

			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const u = String(url)
				if (u.endsWith('/api/actors')) {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve({ id: 'actor-new' }),
					} as Response
				}
				if (u.endsWith('/api/workspaces/ws-123/members')) {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve({}),
					} as Response
				}
				if (u.endsWith('/workspace-skills/batch')) {
					batchCall += 1
					if (batchCall === 1) {
						return {
							ok: true,
							headers: new Headers(),
							json: () =>
								Promise.resolve(
									chunk1.map((id) => ({ workspaceSkillId: id, success: true, skill: { id } })),
								),
						} as Response
					}
					return {
						ok: false,
						status: 500,
						headers: new Headers(),
						text: () => Promise.resolve('Internal error'),
					} as Response
				}
				return { ok: true, headers: new Headers(), json: () => Promise.resolve([]) } as Response
			})

			const handler = getHandler('create_actor')
			const result = (await handler({
				type: 'agent',
				name: 'Bot',
				workspace_id: 'ws-123',
				attach_skill_ids: skillIds,
			})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.partial_failure).toBe(true)
			expect(parsed.attached_skills.slice(0, 50)).toEqual(chunk1.map((id) => ({ id })))
			expect(parsed.attached_skills[50].skill_id).toBe(chunk2[0])
			expect(typeof parsed.attached_skills[50].error).toBe('string')
		})

		it('skips skill attachment and explains why when auto_create_workspace is combined with attach_skill_ids', async () => {
			const skillId1 = '660e8400-e29b-41d4-a716-446655440001'
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const u = String(url)
				if (u.endsWith('/api/actors')) {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve({ id: 'actor-new', workspace_id: 'ws-auto' }),
					} as Response
				}
				// setup-block fetches (workspaces) return an empty list so no
				// membership/batch calls follow from the setup path either.
				return { ok: true, headers: new Headers(), json: () => Promise.resolve([]) } as Response
			})

			const handler = getHandler('create_actor')
			const result = (await handler({
				type: 'agent',
				name: 'Bot',
				auto_create_workspace: true,
				attach_skill_ids: [skillId1],
			})) as { content: Array<{ text: string }> }

			// No membership call (the backend already added the actor to its
			// auto-created workspace) and no batch attach call (the requested
			// skills can't live in a workspace that was just created empty).
			const memberCalls = vi
				.mocked(fetch)
				.mock.calls.filter((c) => (c[0] as string).includes('/members'))
			expect(memberCalls).toHaveLength(0)
			const batchCalls = vi
				.mocked(fetch)
				.mock.calls.filter((c) => (c[0] as string).endsWith('/workspace-skills/batch'))
			expect(batchCalls).toHaveLength(0)

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.attached_skills).toBeUndefined()
			expect(parsed.partial_failure).toBeUndefined()
			expect(parsed.skills_not_attached_reason).toBeUndefined()
		})

		it('rejects creating an agent with no workspace_id and no default workspace configured', async () => {
			const fetchSpy = vi.spyOn(globalThis, 'fetch')
			const handlersNoWs = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()
			vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
				handlersNoWs.set(
					name as string,
					handler as (args: Record<string, unknown>) => Promise<unknown>,
				)
			})
			createMcpServer({ ...config, defaultWorkspaceId: '' })
			const handler = handlersNoWs.get('create_actor')
			if (!handler) throw new Error('Handler create_actor not registered')

			await expect(handler({ type: 'agent', name: 'Bot' })).rejects.toThrow(/workspace_id/)
			// Must fail before ever calling POST /api/actors — no orphaned agent created.
			expect(fetchSpy).not.toHaveBeenCalled()
		})

		it('does not require workspace_id for a human (auto_create_workspace defaults to true)', async () => {
			mockFetchSuccess({ id: 'human-1', type: 'human', name: 'Alice' })

			const handler = getHandler('create_actor')
			const result = (await handler({ type: 'human', name: 'Alice' })) as {
				content: Array<{ text: string }>
			}
			expect(JSON.parse(result.content[0].text).id).toBe('human-1')
		})

		it('does not require workspace_id for an agent with auto_create_workspace explicitly true', async () => {
			const handlersNoWs = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()
			vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
				handlersNoWs.set(
					name as string,
					handler as (args: Record<string, unknown>) => Promise<unknown>,
				)
			})
			createMcpServer({ ...config, defaultWorkspaceId: '' })
			const handler = handlersNoWs.get('create_actor')
			if (!handler) throw new Error('Handler create_actor not registered')
			mockFetchSuccess({ id: 'actor-new', type: 'agent', name: 'Bot', workspace_id: 'ws-auto' })

			const result = (await handler({
				type: 'agent',
				name: 'Bot',
				auto_create_workspace: true,
			})) as { content: Array<{ text: string }> }
			expect(JSON.parse(result.content[0].text).id).toBe('actor-new')
		})
	})

	describe('get_objects handler (wait_for_status)', () => {
		// The status the object has at each poll of GET /api/objects/:id, in order; the last repeats.
		const objectStatuses = (statuses: Array<string | 404>) => {
			let polls = 0
			return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.endsWith('/graph')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({
								object: {
									id: 'bet-1',
									type: 'bet',
									title: 'Bet',
									status: 'done',
									workspaceId: 'ws',
								},
							}),
					} as Response
				}
				if (urlStr.endsWith('/api/objects/bet-1')) {
					const next = statuses[Math.min(polls++, statuses.length - 1)]
					if (next === 404) {
						return { ok: false, status: 404, text: () => Promise.resolve('Not found') } as Response
					}
					return {
						ok: true,
						json: () => Promise.resolve({ id: 'bet-1', status: next }),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
		}
		const pollCount = (spy: { mock: { calls: unknown[][] } }) =>
			spy.mock.calls.filter(([url]) => (url as string).endsWith('/api/objects/bet-1')).length

		afterEach(() => vi.useRealTimers())

		it('without wait_for_status: no polling and no wait block', async () => {
			const spy = objectStatuses(['active'])
			const result = (await getHandler('get_objects')({ ids: ['bet-1'] })) as {
				content: Array<{ text: string }>
				structuredContent: Record<string, unknown>
			}
			expect(pollCount(spy)).toBe(0)
			expect(result.content).toHaveLength(1)
			expect(result.structuredContent).not.toHaveProperty('wait')
		})

		it('returns settled once the object reaches a wanted status', async () => {
			vi.useFakeTimers()
			const spy = objectStatuses(['active', 'active', 'done'])
			const promise = getHandler('get_objects')({
				ids: ['bet-1'],
				wait_for_status: ['done', 'cancelled'],
			}) as Promise<{ content: Array<{ text: string }>; structuredContent: { wait: unknown } }>
			await vi.advanceTimersByTimeAsync(10_000)
			const result = await promise

			expect(pollCount(spy)).toBe(3)
			expect(result.structuredContent.wait).toEqual({ settled: true, waited_seconds: 10 })
			expect(JSON.parse(result.content[1].text)).toEqual({ wait: result.structuredContent.wait })
		})

		it('checks once before sleeping, so an object already there returns at once', async () => {
			const spy = objectStatuses(['done'])
			const result = (await getHandler('get_objects')({
				ids: ['bet-1'],
				wait_for_status: ['done'],
			})) as { structuredContent: { wait: { settled: boolean } } }
			expect(pollCount(spy)).toBe(1)
			expect(result.structuredContent.wait.settled).toBe(true)
		})

		it('stops with settled false and reason timeout when the status never comes', async () => {
			vi.useFakeTimers()
			objectStatuses(['active'])
			const promise = getHandler('get_objects')({
				ids: ['bet-1'],
				wait_for_status: ['done'],
				wait_timeout_seconds: 12,
			}) as Promise<{ structuredContent: { wait: unknown } }>
			await vi.advanceTimersByTimeAsync(20_000)
			const result = await promise
			expect(result.structuredContent.wait).toEqual({
				settled: false,
				waited_seconds: 12,
				reason: 'timeout',
			})
		})

		it('stops at once with reason not_found when the object does not exist', async () => {
			const spy = objectStatuses([404])
			const result = (await getHandler('get_objects')({
				ids: ['bet-1'],
				wait_for_status: ['done'],
			})) as { structuredContent: { wait: { settled: boolean; reason?: string } } }
			expect(pollCount(spy)).toBe(1)
			expect(result.structuredContent.wait).toMatchObject({
				settled: false,
				reason: 'not_found',
				missing_ids: ['bet-1'],
			})
		})

		it('gives up with reason status_check_failed after repeated failed checks', async () => {
			vi.useFakeTimers()
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				if ((url as string).endsWith('/api/objects/bet-1')) {
					return { ok: false, status: 502, text: () => Promise.resolve('Bad gateway') } as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			vi.spyOn(console, 'error').mockImplementation(() => {})
			const promise = getHandler('get_objects')({
				ids: ['bet-1'],
				wait_for_status: ['done'],
			}) as Promise<{ structuredContent: { wait: { reason?: string } } }>
			await vi.advanceTimersByTimeAsync(60_000)
			const result = await promise
			expect(result.structuredContent.wait.reason).toBe('status_check_failed')
		})

		it('stops at the deadline even when a status check never answers', async () => {
			vi.useFakeTimers()
			vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
				if ((url as string).endsWith('/api/objects/bet-1')) return new Promise<Response>(() => {})
				return Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as Response)
			})
			const promise = getHandler('get_objects')({
				ids: ['bet-1'],
				wait_for_status: ['done'],
				wait_timeout_seconds: 8,
			}) as Promise<{ structuredContent: { wait: unknown } }>
			await vi.advanceTimersByTimeAsync(9_000)
			const result = await promise
			expect(result.structuredContent.wait).toEqual({
				settled: false,
				waited_seconds: 8,
				reason: 'timeout',
			})
		})
	})

	describe('get_objects handler (partial failure)', () => {
		it('returns a structured error for failed IDs without rejecting', async () => {
			vi.spyOn(globalThis, 'fetch')
				.mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve({ id: 'id-1', title: 'OK' }),
				} as Response)
				.mockResolvedValueOnce({
					ok: false,
					status: 404,
					text: () => Promise.resolve('Not found'),
				} as Response)

			const handler = getHandler('get_objects')
			const result = (await handler({ ids: ['id-1', 'id-2'] })) as {
				content: Array<{ text: string }>
			}

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed).toHaveLength(2)
			expect(parsed[0].success).toBe(true)
			expect(parsed[0].result).toEqual({ id: 'id-1', title: 'OK' })
			expect(parsed[1].success).toBe(false)
			// Per-id sub-error follows the same `{ tool, reason, next }` shape as
			// top-level tool errors (T2).
			expect(parsed[1].error).toMatchObject({
				tool: 'get_objects',
				reason: expect.stringMatching(/not found/i),
				next: { tool: 'search_objects', hint: expect.any(String) },
			})
			expect(parsed[1].error.next.hint).toContain('search_objects')
		})
	})

	describe('loop tool handlers', () => {
		const okJson = (data: unknown) =>
			({ ok: true, headers: new Headers(), json: () => Promise.resolve(data) }) as Response

		const workspaceRow = {
			id: 'ws-default-123',
			name: 'WS',
			settings: {
				statuses: {
					task: ['todo', 'done'],
					lead: ['new', 'qualified', 'won', 'lost'],
					loop: ['running', 'waiting', 'paused', 'archived'],
				},
			},
		}

		describe('list_loops', () => {
			it('GETs /api/loops with the workspace header and returns the loops', async () => {
				mockFetchSuccess({
					loops: [{ id: 'loop-1', workspaceId: 'ws-default-123', name: 'Lead loop' }],
				})

				const handler = getHandler('list_loops')
				const result = (await handler({})) as { content: Array<{ text: string }> }

				expect(fetch).toHaveBeenCalledWith(
					'http://localhost:3000/api/loops',
					expect.objectContaining({
						method: 'GET',
						headers: expect.objectContaining({ 'X-Workspace-Id': 'ws-default-123' }),
					}),
				)
				const parsed = JSON.parse(result.content[0].text)
				expect(parsed.loops).toHaveLength(1)
				expect(parsed.loops[0].id).toBe('loop-1')
			})
		})

		describe('create_loop', () => {
			it('creates inline step triggers and POSTs the loop node + in_loop edges to /api/graph', async () => {
				let triggerCounter = 0
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
					const u = String(url)
					const method = (init as RequestInit | undefined)?.method
					if (u.endsWith('/api/workspaces')) return okJson([workspaceRow])
					if (u.includes('/api/objects/'))
						return okJson({
							id: u.split('/').pop(),
							workspaceId: 'ws-default-123',
							type: 'task',
						})
					if (u.includes('/api/actors?ids='))
						return okJson([
							{ id: 'agent-1', type: 'agent', name: 'Lead Qualifier' },
							{ id: 'agent-2', type: 'agent', name: 'Sweeper' },
						])
					if (u.endsWith('/api/triggers') && method === 'POST') {
						triggerCounter += 1
						return okJson({ id: `trig-${triggerCounter}` })
					}
					if (u.endsWith('/api/triggers') && (method === 'GET' || method === undefined)) {
						return okJson([
							{
								id: 'trig-1',
								name: 'Qualify',
								targetActorId: 'agent-1',
								actionPrompt: 'Qualify the lead',
							},
							{
								id: 'trig-2',
								name: 'Weekly sweep',
								targetActorId: 'agent-2',
								actionPrompt: 'Sweep stale leads',
							},
						])
					}
					if (u.endsWith('/api/graph'))
						return okJson({
							nodes: [
								{
									$id: 'loop',
									id: 'loop-1',
									workspaceId: 'ws-default-123',
									type: 'loop',
									driver: 'agent-1',
									activeSessionId: null,
								},
							],
							edges: [{ id: 'edge-1', type: 'in_loop' }],
						})
					if (u.endsWith('/api/integrations')) return okJson([])
					throw new Error(`Unexpected fetch: ${method ?? 'GET'} ${u}`)
				})

				const handler = getHandler('create_loop')
				const result = (await handler({
					name: 'Lead qualification',
					driver_id: 'agent-1',
					content: 'Every lead gets an answer',
					status: 'pilot',
					entry_condition: 'A lead is created',
					close_condition: 'The lead is won or lost',
					closed_statuses: { lead: ['won', 'lost'] },
					steps: [
						{
							name: 'Qualify',
							agent_id: 'agent-1',
							prompt: 'Qualify the lead',
							when: {
								object_type: 'lead',
								action: 'status_changed',
								filter: { status: 'new' },
							},
						},
						{
							name: 'Weekly sweep',
							agent_id: 'agent-2',
							prompt: 'Sweep stale leads',
							when: { cron: '0 9 * * 1' },
						},
					],
					trigger_ids: [],
					object_ids: ['obj-1'],
				})) as { content: Array<{ text: string }> }

				// Step triggers: one event trigger + one cron trigger.
				const triggerCalls = vi
					.mocked(fetch)
					.mock.calls.filter(
						(c) =>
							String(c[0]).endsWith('/api/triggers') &&
							(c[1] as RequestInit | undefined)?.method === 'POST',
					)
				expect(triggerCalls).toHaveLength(2)
				const triggerBodies = triggerCalls.map((c) =>
					JSON.parse((c[1] as RequestInit).body as string),
				)
				expect(triggerBodies[0]).toMatchObject({
					name: 'Qualify',
					type: 'event',
					target_actor_id: 'agent-1',
					config: {
						entity_type: 'lead',
						action: 'status_changed',
						filter: { status: 'new' },
					},
				})
				expect(triggerBodies[1]).toMatchObject({
					name: 'Weekly sweep',
					type: 'cron',
					target_actor_id: 'agent-2',
					config: { expression: '0 9 * * 1' },
				})

				// Graph body: loop node with the wired metadata + membership edge.
				const graphCall = vi
					.mocked(fetch)
					.mock.calls.find((c) => String(c[0]).endsWith('/api/graph'))
				expect(graphCall).toBeDefined()
				const graphBody = JSON.parse((graphCall?.[1] as RequestInit).body as string)
				expect(graphBody.nodes).toHaveLength(1)
				expect(graphBody.nodes[0]).toMatchObject({
					$id: 'loop',
					type: 'loop',
					title: 'Lead qualification',
					content: 'Every lead gets an answer',
					status: 'pilot',
					driver: 'agent-1',
				})
				expect(graphBody.nodes[0].metadata.trigger_ids).toEqual(['trig-1', 'trig-2'])
				expect(graphBody.nodes[0].metadata.entry_condition).toBe('A lead is created')
				expect(graphBody.nodes[0].metadata.closed_statuses).toEqual({
					lead: ['won', 'lost'],
				})
				expect(graphBody.edges).toEqual([{ source: 'loop', target: 'obj-1', type: 'in_loop' }])

				const parsed = JSON.parse(result.content[0].text)
				expect(parsed.loop.id).toBe('loop-1')
				expect(parsed.loop.driver).toBe('agent-1')
				expect(parsed.loop.activeSessionId).toBeUndefined()
				expect(parsed.created_step_trigger_ids).toEqual(['trig-1', 'trig-2'])
				expect(parsed.steps).toEqual([
					expect.objectContaining({
						triggerId: 'trig-1',
						triggerName: 'Qualify',
						agent: expect.objectContaining({ id: 'agent-1', name: 'Lead Qualifier' }),
					}),
					expect.objectContaining({
						triggerId: 'trig-2',
						triggerName: 'Weekly sweep',
						agent: expect.objectContaining({ id: 'agent-2', name: 'Sweeper' }),
					}),
				])
				// Both steps have agents and a member was linked in — no gaps to flag.
				expect(parsed.setup).toBeDefined()
				expect(
					parsed.setup.checks.some((c: { name: string }) => c.name === 'steps_have_agents'),
				).toBe(false)
				expect(parsed.setup.checks.some((c: { name: string }) => c.name === 'has_members')).toBe(
					false,
				)
			})

			it.each([
				['draft', false],
				['paused', false],
				['pilot', true],
				['supervised', true],
				['live', true],
			])('creates the step trigger for status %s with enabled %s', async (status, enabled) => {
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
					const u = String(url)
					const method = (init as RequestInit | undefined)?.method
					if (u.endsWith('/api/workspaces')) return okJson([workspaceRow])
					if (u.includes('/api/actors?ids=')) return okJson([{ id: 'agent-1', type: 'agent' }])
					if (u.endsWith('/api/triggers') && method === 'POST') return okJson({ id: 'trig-1' })
					if (u.endsWith('/api/triggers'))
						return okJson([
							{ id: 'trig-1', name: 'Step', targetActorId: 'agent-1', actionPrompt: 'Do it' },
						])
					if (u.endsWith('/api/graph'))
						return okJson({
							nodes: [{ $id: 'loop', id: 'loop-1', workspaceId: 'ws-default-123', type: 'loop' }],
							edges: [],
						})
					if (u.endsWith('/api/integrations')) return okJson([])
					throw new Error(`Unexpected fetch: ${method ?? 'GET'} ${u}`)
				})

				await getHandler('create_loop')({
					name: 'Status flow',
					driver_id: 'agent-1',
					status,
					steps: [
						{
							name: 'Step',
							agent_id: 'agent-1',
							prompt: 'Do it',
							when: { cron: '0 9 * * 1' },
						},
					],
					trigger_ids: [],
					object_ids: [],
				})

				const triggerCall = vi
					.mocked(fetch)
					.mock.calls.find(
						(c) =>
							String(c[0]).endsWith('/api/triggers') &&
							(c[1] as RequestInit | undefined)?.method === 'POST',
					)
				expect(JSON.parse((triggerCall?.[1] as RequestInit).body as string).enabled).toBe(enabled)
			})

			it('fills in default close statuses for a custom step type that has none', async () => {
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
					const u = String(url)
					const method = (init as RequestInit | undefined)?.method
					if (u.endsWith('/api/workspaces'))
						return okJson([
							{
								...workspaceRow,
								settings: {
									statuses: {
										...workspaceRow.settings.statuses,
										ticket: ['open', 'resolved', 'closed'],
									},
								},
							},
						])
					if (u.includes('/api/actors?ids=')) return okJson([{ id: 'agent-1', type: 'agent' }])
					if (u.endsWith('/api/triggers') && method === 'POST') return okJson({ id: 'trig-1' })
					if (u.endsWith('/api/triggers'))
						return okJson([
							{ id: 'trig-1', name: 'Step', targetActorId: 'agent-1', actionPrompt: 'Do it' },
						])
					if (u.endsWith('/api/graph'))
						return okJson({
							nodes: [{ $id: 'loop', id: 'loop-1', workspaceId: 'ws-default-123', type: 'loop' }],
							edges: [],
						})
					if (u.endsWith('/api/integrations')) return okJson([])
					throw new Error(`Unexpected fetch: ${method ?? 'GET'} ${u}`)
				})

				await getHandler('create_loop')({
					name: 'Ticket flow',
					driver_id: 'agent-1',
					status: 'pilot',
					steps: [
						{
							name: 'Step',
							agent_id: 'agent-1',
							prompt: 'Do it',
							when: { object_type: 'ticket', action: 'created' },
						},
						{
							name: 'Task step',
							agent_id: 'agent-1',
							prompt: 'Do it too',
							when: { object_type: 'task', action: 'created' },
						},
					],
					trigger_ids: [],
					object_ids: [],
				})

				const graphCall = vi
					.mocked(fetch)
					.mock.calls.find((c) => String(c[0]).endsWith('/api/graph'))
				const graphBody = JSON.parse((graphCall?.[1] as RequestInit).body as string)
				// The custom type gets its default. The built-in task type is left to the built-in list.
				expect(graphBody.nodes[0].metadata.closed_statuses).toEqual({
					ticket: ['resolved', 'closed'],
				})
			})

			it('rejects unknown trigger ids before creating anything', async () => {
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
					const u = String(url)
					if (u.includes('/api/actors?ids=')) return okJson([{ id: 'agent-1', type: 'agent' }])
					if (u.endsWith('/api/triggers')) return okJson([{ id: 'trig-known' }])
					throw new Error(`Unexpected fetch: ${u}`)
				})

				const handler = getHandler('create_loop')
				await expect(
					handler({
						name: 'Broken loop',
						driver_id: 'agent-1',
						trigger_ids: ['trig-unknown'],
						steps: [],
						object_ids: [],
					}),
				).rejects.toThrow(/Unknown trigger id/)

				// No graph call — nothing was created.
				const graphCalls = vi
					.mocked(fetch)
					.mock.calls.filter((c) => String(c[0]).endsWith('/api/graph'))
				expect(graphCalls).toHaveLength(0)
			})

			it('rejects closed_statuses referencing a status the workspace does not define', async () => {
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
					const u = String(url)
					if (u.endsWith('/api/workspaces')) return okJson([workspaceRow])
					if (u.includes('/api/actors?ids=')) return okJson([{ id: 'agent-1', type: 'agent' }])
					throw new Error(`Unexpected fetch: ${u}`)
				})

				const handler = getHandler('create_loop')
				await expect(
					handler({
						name: 'Bad statuses',
						driver_id: 'agent-1',
						closed_statuses: { lead: ['exploded'] },
						steps: [],
						trigger_ids: [],
						object_ids: [],
					}),
				).rejects.toThrow(/unknown status/)
			})

			it('rejects closed_when referencing an object type the workspace does not define', async () => {
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
					const u = String(url)
					if (u.endsWith('/api/workspaces')) return okJson([workspaceRow])
					if (u.includes('/api/actors?ids=')) return okJson([{ id: 'agent-1', type: 'agent' }])
					throw new Error(`Unexpected fetch: ${u}`)
				})

				const handler = getHandler('create_loop')
				await expect(
					handler({
						name: 'Bad type',
						driver_id: 'agent-1',
						closed_when: { nonexistent: ['loop_stage=live'] },
						steps: [],
						trigger_ids: [],
						object_ids: [],
					}),
				).rejects.toThrow(/closed_when references unknown object type/)
			})

			it('deletes just-created step triggers when the graph insert fails', async () => {
				const deleted: string[] = []
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
					const u = String(url)
					const method = (init as RequestInit | undefined)?.method
					if (u.endsWith('/api/workspaces')) return okJson([workspaceRow])
					if (u.includes('/api/actors?ids=')) return okJson([{ id: 'agent-1', type: 'agent' }])
					if (u.endsWith('/api/triggers') && method === 'POST') return okJson({ id: 'trig-orphan' })
					if (u.includes('/api/triggers/') && method === 'DELETE') {
						deleted.push(u.split('/').pop() as string)
						return okJson({ deleted: true })
					}
					if (u.endsWith('/api/graph'))
						return {
							ok: false,
							status: 400,
							text: () => Promise.resolve('Invalid status'),
						} as Response
					throw new Error(`Unexpected fetch: ${method ?? 'GET'} ${u}`)
				})

				const handler = getHandler('create_loop')
				await expect(
					handler({
						name: 'Rollback loop',
						driver_id: 'agent-1',
						steps: [
							{
								name: 'Step',
								agent_id: 'agent-1',
								prompt: 'Do work',
								when: { object_type: 'task', action: 'created' },
							},
						],
						trigger_ids: [],
						object_ids: [],
					}),
				).rejects.toThrow()

				expect(deleted).toEqual(['trig-orphan'])
			})

			describe('driver_id', () => {
				function mockActors(rows: Array<Record<string, unknown>>) {
					vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
						const u = String(url)
						const method = (init as RequestInit | undefined)?.method
						if (u.endsWith('/api/workspaces')) return okJson([workspaceRow])
						if (u.includes('/api/actors?ids=')) return okJson(rows)
						throw new Error(`Unexpected fetch: ${method ?? 'GET'} ${u}`)
					})
				}

				async function expectRejectedBeforeCreate(args: Record<string, unknown>, message: RegExp) {
					await expect(
						getHandler('create_loop')({
							name: 'No driver',
							steps: [],
							trigger_ids: [],
							object_ids: [],
							...args,
						}),
					).rejects.toThrow(message)
					const graphCalls = vi
						.mocked(fetch)
						.mock.calls.filter((c) => String(c[0]).endsWith('/api/graph'))
					expect(graphCalls).toHaveLength(0)
				}

				it('fails with a readable error when driver_id is missing', async () => {
					mockActors([])
					await expectRejectedBeforeCreate(
						{},
						/driver_id is required.*list_actors.*Chief of Staff/s,
					)
				})

				it('rejects a driver that is not in this workspace', async () => {
					mockActors([])
					await expectRejectedBeforeCreate(
						{ driver_id: 'ghost' },
						/not found or not a member of this workspace.*Chief of Staff/s,
					)
				})

				it('rejects a human driver', async () => {
					mockActors([{ id: 'human-1', type: 'human', agentState: 'idle' }])
					await expectRejectedBeforeCreate({ driver_id: 'human-1' }, /it is a human, not an agent/)
				})

				it('rejects a paused agent', async () => {
					mockActors([{ id: 'agent-1', type: 'agent', agentState: 'paused' }])
					await expectRejectedBeforeCreate({ driver_id: 'agent-1' }, /that agent is paused/)
				})
			})
		})

		describe('update_loop', () => {
			it('rejects objects that are not loops', async () => {
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
					const u = String(url)
					if (u.includes('/api/objects/'))
						return okJson({ id: 'obj-7', type: 'bet', workspaceId: 'ws-default-123' })
					throw new Error(`Unexpected fetch: ${u}`)
				})

				const handler = getHandler('update_loop')
				await expect(handler({ id: 'obj-7', name: 'New name' })).rejects.toThrow(/not 'loop'/)
			})

			it('changes the driver to a valid agent', async () => {
				const patches: Array<Record<string, unknown>> = []
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
					const u = String(url)
					const method = (init as RequestInit | undefined)?.method
					if (u.includes('/api/actors?ids='))
						return okJson([{ id: 'agent-2', type: 'agent', agentState: 'idle' }])
					if (u.endsWith('/api/objects/loop-1') && method === 'GET')
						return okJson({
							id: 'loop-1',
							type: 'loop',
							workspaceId: 'ws-default-123',
							driver: 'agent-1',
							metadata: {},
						})
					if (u.endsWith('/api/objects/loop-1') && method === 'PATCH') {
						const body = JSON.parse((init as RequestInit).body as string)
						patches.push(body)
						return okJson({
							id: 'loop-1',
							type: 'loop',
							workspaceId: 'ws-default-123',
							driver: body.driver,
						})
					}
					throw new Error(`Unexpected fetch: ${method ?? 'GET'} ${u}`)
				})

				const result = (await getHandler('update_loop')({
					id: 'loop-1',
					driver_id: 'agent-2',
				})) as { content: Array<{ text: string }> }

				expect(patches).toEqual([{ driver: 'agent-2' }])
				expect(JSON.parse(result.content[0].text).loop.driver).toBe('agent-2')
			})

			it('rejects a human driver and leaves the loop untouched', async () => {
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
					const u = String(url)
					const method = (init as RequestInit | undefined)?.method
					if (u.includes('/api/actors?ids='))
						return okJson([{ id: 'human-1', type: 'human', agentState: 'idle' }])
					if (u.endsWith('/api/objects/loop-1') && method === 'GET')
						return okJson({
							id: 'loop-1',
							type: 'loop',
							workspaceId: 'ws-default-123',
							metadata: {},
						})
					throw new Error(`Unexpected fetch: ${method ?? 'GET'} ${u}`)
				})

				await expect(
					getHandler('update_loop')({ id: 'loop-1', driver_id: 'human-1' }),
				).rejects.toThrow(/it is a human, not an agent/)
				const patches = vi
					.mocked(fetch)
					.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'PATCH')
				expect(patches).toHaveLength(0)
			})

			it('sets metadata.tags, replacing the previous ones, and clears them with []', async () => {
				const patches: Array<Record<string, unknown>> = []
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
					const u = String(url)
					const method = (init as RequestInit | undefined)?.method
					if (u.endsWith('/api/objects/loop-1') && method === 'GET')
						return okJson({
							id: 'loop-1',
							type: 'loop',
							workspaceId: 'ws-default-123',
							metadata: { tags: ['Old'] },
						})
					if (u.endsWith('/api/objects/loop-1') && method === 'PATCH') {
						const body = JSON.parse((init as RequestInit).body as string)
						patches.push(body)
						return okJson({
							id: 'loop-1',
							type: 'loop',
							workspaceId: 'ws-default-123',
							metadata: body.metadata,
						})
					}
					throw new Error(`Unexpected fetch: ${method ?? 'GET'} ${u}`)
				})

				const handler = getHandler('update_loop')
				await handler({ id: 'loop-1', tags: ['Sales', 'EMEA'] })
				await handler({ id: 'loop-1', tags: [] })

				expect(patches[0]?.metadata).toEqual({ tags: ['Sales', 'EMEA'] })
				expect(patches[1]?.metadata).toEqual({ tags: [] })
			})

			it('sets metadata.targets from the targets argument and clears them with []', async () => {
				const patches: Array<Record<string, unknown>> = []
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
					const u = String(url)
					const method = (init as RequestInit | undefined)?.method
					if (u.includes('/api/relationships?target_id=loop-1&type=target_of')) return okJson([])
					if (u.endsWith('/api/objects/loop-1') && method === 'GET')
						return okJson({
							id: 'loop-1',
							type: 'loop',
							workspaceId: 'ws-default-123',
							metadata: {},
						})
					if (u.endsWith('/api/objects/loop-1') && method === 'PATCH') {
						const body = JSON.parse((init as RequestInit).body as string)
						patches.push(body)
						return okJson({
							id: 'loop-1',
							type: 'loop',
							workspaceId: 'ws-default-123',
							metadata: body.metadata,
						})
					}
					throw new Error(`Unexpected fetch: ${method ?? 'GET'} ${u}`)
				})

				const rows = [{ label: 'Posts published', source: 'posts per month', actual: 3, target: 8 }]
				const handler = getHandler('update_loop')
				await handler({ id: 'loop-1', targets: rows })
				await handler({ id: 'loop-1', targets: [] })

				expect(patches[0]?.metadata).toEqual({ targets: rows })
				expect(patches[1]?.metadata).toEqual({ targets: [] })
			})

			it('keeps the stored targets that were not sent, replaces the one with the same label, adds a new one', async () => {
				const patches: Array<Record<string, unknown>> = []
				const stored = [
					{ label: 'Cadence', source: 'old text', actual: 1, target: 4 },
					{ label: 'Routing', source: 'metric:flow.routing', actual: 70, target: 80 },
				]
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
					const u = String(url)
					const method = (init as RequestInit | undefined)?.method
					if (u.includes('/api/relationships?target_id=loop-1&type=target_of')) return okJson([])
					if (u.endsWith('/api/objects/loop-1') && method === 'GET')
						return okJson({
							id: 'loop-1',
							type: 'loop',
							workspaceId: 'ws-default-123',
							metadata: { targets: stored },
						})
					if (u.endsWith('/api/objects/loop-1') && method === 'PATCH') {
						patches.push(JSON.parse((init as RequestInit).body as string))
						return okJson({ id: 'loop-1', type: 'loop', workspaceId: 'ws-default-123' })
					}
					throw new Error(`Unexpected fetch: ${method ?? 'GET'} ${u}`)
				})

				const cadence = {
					label: 'Cadence',
					source: 'Week of 30 Nov: 3 of 4 read by the owner',
					actual: 3,
					target: 4,
				}
				const reach = { label: 'Reach', source: 'posts', actual: 5, target: 9 }
				await getHandler('update_loop')({ id: 'loop-1', targets: [cadence, reach] })

				expect(patches[0]?.metadata).toEqual({ targets: [cadence, stored[1], reach] })
			})

			describe('remove_target_labels on a flow with no target objects', () => {
				function mockStored(stored: Array<Record<string, unknown>>) {
					const patches: Array<Record<string, unknown>> = []
					vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
						const u = String(url)
						const method = (init as RequestInit | undefined)?.method
						if (u.includes('/api/relationships?target_id=loop-1&type=target_of')) return okJson([])
						if (u.endsWith('/api/objects/loop-1') && method === 'GET')
							return okJson({
								id: 'loop-1',
								type: 'loop',
								workspaceId: 'ws-default-123',
								metadata: { targets: stored },
							})
						if (u.endsWith('/api/objects/loop-1') && method === 'PATCH') {
							patches.push(JSON.parse((init as RequestInit).body as string))
							return okJson({ id: 'loop-1', type: 'loop', workspaceId: 'ws-default-123' })
						}
						throw new Error(`Unexpected fetch: ${method ?? 'GET'} ${u}`)
					})
					return patches
				}
				const rows = [
					{ label: 'Cadence', source: 'a', actual: 1, target: 4 },
					{ label: 'Reach', source: 'b', actual: 2, target: 5 },
					{ label: 'Score', source: 'c', actual: 3, target: 6 },
				]

				it('removes one of several and leaves the others in place', async () => {
					const patches = mockStored(rows)
					await getHandler('update_loop')({ id: 'loop-1', remove_target_labels: ['Reach'] })
					expect(patches[0]?.metadata).toEqual({ targets: [rows[0], rows[2]] })
				})

				it('refuses an unknown label and writes nothing', async () => {
					const patches = mockStored(rows)
					await expect(
						getHandler('update_loop')({ id: 'loop-1', remove_target_labels: ['Nope'] }),
					).rejects.toThrow(/No target on this flow is called "Nope".*Nothing was written/)
					expect(patches).toEqual([])
				})

				it('removes the last remaining target', async () => {
					const patches = mockStored([rows[0] as Record<string, unknown>])
					await getHandler('update_loop')({ id: 'loop-1', remove_target_labels: ['Cadence'] })
					expect(patches[0]?.metadata).toEqual({ targets: [] })
				})
			})

			describe('targets on a flow that has target objects', () => {
				const targetObject = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
					id,
					type: 'target',
					status: 'open',
					title,
					workspaceId: 'ws-default-123',
					metadata: {},
					...extra,
				})

				function mockFlow(objects: Array<Record<string, unknown>>) {
					const writes: Array<{ url: string; body: Record<string, unknown> }> = []
					vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
						const u = String(url)
						const method = (init as RequestInit | undefined)?.method ?? 'GET'
						if (u.endsWith('/api/objects/loop-1') && method === 'GET')
							return okJson({
								id: 'loop-1',
								type: 'loop',
								workspaceId: 'ws-default-123',
								metadata: {},
							})
						if (u.includes('/api/relationships?target_id=loop-1&type=target_of'))
							return okJson(objects.map((o) => ({ sourceId: o.id })))
						const obj = objects.find((o) => u.endsWith(`/api/objects/${o.id}`))
						if (obj && method === 'GET') return okJson(obj)
						if (method === 'PATCH') {
							writes.push({ url: u, body: JSON.parse((init as RequestInit).body as string) })
							return okJson({ id: 'loop-1', type: 'loop', workspaceId: 'ws-default-123' })
						}
						throw new Error(`Unexpected fetch: ${method} ${u}`)
					})
					return writes
				}

				it('saves actual and source on the target object with the same label, not on the flow', async () => {
					const writes = mockFlow([
						targetObject('tgt-1', 'Cadence'),
						targetObject('tgt-2', 'Routing'),
					])

					const result = (await getHandler('update_loop')({
						id: 'loop-1',
						targets: [
							{ label: 'Routing', source: 'Week of 30 Nov: 85 of 80', actual: 85, target: 80 },
						],
					})) as { content: Array<{ text: string }> }

					expect(writes).toEqual([
						{
							url: expect.stringMatching(/\/api\/objects\/tgt-2$/),
							body: { metadata: { source: 'Week of 30 Nov: 85 of 80', actual: 85, target: 80 } },
						},
					])
					expect(JSON.parse(result.content[0].text).targets_saved_on_objects).toEqual([
						{ id: 'tgt-2', label: 'Routing' },
					])
				})

				it('sets the owner as the target object driver when ownerActorId is sent', async () => {
					const writes = mockFlow([targetObject('tgt-1', 'Cadence')])
					const owner = '11111111-1111-4111-8111-111111111111'

					await getHandler('update_loop')({
						id: 'loop-1',
						targets: [{ label: 'Cadence', source: 'x', actual: 3, target: 4, ownerActorId: owner }],
					})

					expect(writes[0]?.body.driver).toBe(owner)
				})

				it('refuses a label that matches no target object and writes nothing', async () => {
					const writes = mockFlow([targetObject('tgt-1', 'Cadence')])

					await expect(
						getHandler('update_loop')({
							id: 'loop-1',
							targets: [
								{ label: 'Cadence', source: 'x', actual: 3, target: 4 },
								{ label: 'Nope', source: 'x', actual: 1, target: 2 },
							],
						}),
					).rejects.toThrow(/Nothing was written.*no target on this flow is called "Nope"/)
					expect(writes).toEqual([])
				})

				it('refuses [] and pace_policy instead of accepting them and ignoring them', async () => {
					const writes = mockFlow([targetObject('tgt-1', 'Cadence')])

					await expect(getHandler('update_loop')({ id: 'loop-1', targets: [] })).rejects.toThrow(
						/cannot clear them.*dropped/,
					)
					await expect(
						getHandler('update_loop')({
							id: 'loop-1',
							targets: [
								{ label: 'Cadence', source: 'x', actual: 3, target: 4, pace_policy: 'strict' },
							],
						}),
					).rejects.toThrow(/pace_policy cannot be saved/)
					expect(writes).toEqual([])
				})

				it('ignores dropped target objects, so the rows fall back to metadata.targets', async () => {
					const writes = mockFlow([targetObject('tgt-1', 'Cadence', { status: 'dropped' })])
					const rows = [{ label: 'Cadence', source: 'x', actual: 3, target: 4 }]

					await getHandler('update_loop')({ id: 'loop-1', targets: rows })

					expect(writes).toHaveLength(1)
					expect(writes[0]?.url).toMatch(/\/api\/objects\/loop-1$/)
					expect(writes[0]?.body.metadata).toEqual({ targets: rows })
				})
			})

			it('read-modify-writes trigger_ids and adds/removes in_loop membership edges', async () => {
				const relationshipDeletes: string[] = []
				let patchBody: Record<string, unknown> | undefined
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
					const u = String(url)
					const method = (init as RequestInit | undefined)?.method
					if (u.endsWith('/api/objects/loop-1') && method === 'GET')
						return okJson({
							id: 'loop-1',
							type: 'loop',
							workspaceId: 'ws-default-123',
							metadata: { trigger_ids: ['trig-old'] },
						})
					if (u.endsWith('/api/objects/loop-1') && method === 'PATCH') {
						patchBody = JSON.parse((init as RequestInit).body as string)
						return okJson({
							id: 'loop-1',
							type: 'loop',
							workspaceId: 'ws-default-123',
							metadata: patchBody?.metadata,
						})
					}
					if (u.endsWith('/api/objects/obj-new') && method === 'GET')
						return okJson({ id: 'obj-new', workspaceId: 'ws-default-123', type: 'lead' })
					if (u.endsWith('/api/triggers') && (method === 'GET' || method === undefined))
						return okJson([{ id: 'trig-add' }])
					if (u.endsWith('/api/relationships') && method === 'POST')
						return okJson({ id: 'rel-new' })
					if (u.includes('/api/relationships?source_id=loop-1'))
						return okJson([{ id: 'rel-old', targetId: 'obj-gone' }])
					if (u.endsWith('/api/relationships/rel-old') && method === 'DELETE') {
						relationshipDeletes.push('rel-old')
						return okJson({ deleted: true })
					}
					throw new Error(`Unexpected fetch: ${method ?? 'GET'} ${u}`)
				})

				const handler = getHandler('update_loop')
				const result = (await handler({
					id: 'loop-1',
					add_trigger_ids: ['trig-add'],
					add_object_ids: ['obj-new'],
					remove_object_ids: ['obj-gone'],
				})) as { content: Array<{ text: string }> }

				expect(patchBody?.metadata).toEqual({ trigger_ids: ['trig-old', 'trig-add'] })

				const relPost = vi
					.mocked(fetch)
					.mock.calls.find(
						(c) =>
							String(c[0]).endsWith('/api/relationships') &&
							(c[1] as RequestInit | undefined)?.method === 'POST',
					)
				expect(relPost).toBeDefined()
				const relBody = JSON.parse((relPost?.[1] as RequestInit).body as string)
				expect(relBody).toMatchObject({
					source_id: 'loop-1',
					target_id: 'obj-new',
					type: 'in_loop',
				})
				expect(relationshipDeletes).toEqual(['rel-old'])

				const parsed = JSON.parse(result.content[0].text)
				expect(parsed.added_object_ids).toEqual(['obj-new'])
				expect(parsed.removed_object_ids).toEqual(['obj-gone'])
				expect(Array.isArray(parsed.steps)).toBe(true)
			})
		})

		describe('get_loop', () => {
			it('GETs /api/loops?id= and returns the single loop', async () => {
				mockFetchSuccess({
					loops: [{ id: 'loop-1', workspaceId: 'ws-default-123', name: 'Lead loop' }],
				})

				const handler = getHandler('get_loop')
				const result = (await handler({ id: 'loop-1' })) as { content: Array<{ text: string }> }

				expect(fetch).toHaveBeenCalledWith(
					'http://localhost:3000/api/loops?id=loop-1',
					expect.objectContaining({
						method: 'GET',
						headers: expect.objectContaining({ 'X-Workspace-Id': 'ws-default-123' }),
					}),
				)
				const parsed = JSON.parse(result.content[0].text)
				expect(parsed.loop.id).toBe('loop-1')
			})

			it('returns a structured not-found error when the loops array is empty', async () => {
				mockFetchSuccess({ loops: [] })

				const handler = getHandler('get_loop')
				const result = (await handler({ id: 'missing-loop' })) as {
					isError?: boolean
					structuredContent?: {
						error?: { tool: string; reason: string; next: { tool: string; hint: string } }
					}
				}
				expect(result.isError).toBe(true)
				expect(result.structuredContent?.error).toMatchObject({
					tool: 'get_loop',
					reason: expect.stringMatching(/not found/i),
					next: { tool: 'list_loops', hint: expect.stringContaining('list_loops') },
				})
			})

			it('nests each trigger with its resolved agent (id/name/description) under `steps`', async () => {
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
					const u = String(url)
					if (u.includes('/api/loops?id=loop-1')) {
						return okJson({
							loops: [
								{
									id: 'loop-1',
									workspaceId: 'ws-default-123',
									name: 'Lead loop',
									triggerIds: ['trig-a', 'trig-b'],
								},
							],
						})
					}
					if (u.includes('/api/triggers')) {
						return okJson([
							{ id: 'trig-a', name: 'Qualify', targetActorId: 'agent-a' },
							{ id: 'trig-b', name: 'Capture', targetActorId: null },
						])
					}
					if (u.includes('/api/actors')) {
						return okJson([
							{ id: 'agent-a', name: 'Qualifier', description: 'Qualifies inbound leads.' },
						])
					}
					throw new Error(`Unexpected fetch: ${u}`)
				})

				const handler = getHandler('get_loop')
				const result = (await handler({ id: 'loop-1' })) as { content: Array<{ text: string }> }
				const parsed = JSON.parse(result.content[0].text)

				expect(parsed.loop.id).toBe('loop-1')
				const steps = parsed.steps as Array<{
					triggerId: string
					agent: { id: string; name: string; description: string } | null
				}>
				expect(steps).toHaveLength(2)
				expect(steps[0].triggerId).toBe('trig-a')
				expect(steps[0].agent).toEqual({
					id: 'agent-a',
					name: 'Qualifier',
					description: 'Qualifies inbound leads.',
				})
				expect(steps[1].triggerId).toBe('trig-b')
				expect(steps[1].agent).toBeNull()
			})
		})

		describe('fork_loop', () => {
			const install = {
				id: 'inst-1',
				objectId: 'loop-1',
				isLocked: true,
				forkedAt: null,
				loopName: 'Development',
			}

			function mockInstalls(installs: unknown[], forkCalls: string[] = []) {
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
					const u = String(url)
					const method = (init as RequestInit | undefined)?.method ?? 'GET'
					if (method === 'GET' && u.includes('/api/installed-loops?workspaceId=')) {
						return okJson({ installs })
					}
					if (method === 'POST' && u.endsWith('/api/installed-loops/inst-1/fork')) {
						forkCalls.push(u)
						return okJson({
							id: 'inst-1',
							objectId: 'loop-1',
							installedVersion: '1.4.0',
							forkedAt: '2026-11-20T10:00:00.000Z',
							detached: { actors: 3, triggers: 5, skills: 2, integrations: 0 },
						})
					}
					throw new Error(`Unexpected fetch: ${method} ${u}`)
				})
			}

			it('forks the install that matches the loop object id', async () => {
				const forkCalls: string[] = []
				mockInstalls([install], forkCalls)

				const result = (await getHandler('fork_loop')({ id: 'loop-1' })) as {
					content: Array<{ text: string }>
				}
				const parsed = JSON.parse(result.content[0].text)

				expect(forkCalls).toHaveLength(1)
				expect(parsed.forked).toBe(true)
				expect(parsed.loop).toBe('Development')
				expect(parsed.forked_from_version).toBe('1.4.0')
				expect(parsed.detached).toEqual({ actors: 3, triggers: 5, skills: 2, integrations: 0 })
			})

			it('accepts the installed-loop id too', async () => {
				const forkCalls: string[] = []
				mockInstalls([install], forkCalls)

				await getHandler('fork_loop')({ id: 'inst-1' })

				expect(forkCalls).toHaveLength(1)
			})

			it('does not call the fork endpoint when the loop is already forked', async () => {
				const forkCalls: string[] = []
				mockInstalls(
					[{ ...install, isLocked: false, forkedAt: '2026-11-01T00:00:00.000Z' }],
					forkCalls,
				)

				const result = (await getHandler('fork_loop')({ id: 'loop-1' })) as {
					content: Array<{ text: string }>
				}
				const parsed = JSON.parse(result.content[0].text)

				expect(forkCalls).toEqual([])
				expect(parsed.forked).toBe(false)
				expect(parsed.already_forked).toBe(true)
			})

			it('explains when the loop was not installed from the marketplace', async () => {
				const forkCalls: string[] = []
				mockInstalls([install], forkCalls)

				const result = (await getHandler('fork_loop')({ id: 'loop-handmade' })) as {
					content: Array<{ text: string }>
				}
				const parsed = JSON.parse(result.content[0].text)

				expect(forkCalls).toEqual([])
				expect(parsed.forked).toBe(false)
				expect(parsed.reason).toMatch(/not installed from the marketplace/)
			})
		})

		describe('delete_loop', () => {
			it('rejects objects that are not loops', async () => {
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
					const u = String(url)
					if (u.includes('/api/objects/'))
						return okJson({ id: 'obj-7', type: 'bet', workspaceId: 'ws-default-123' })
					throw new Error(`Unexpected fetch: ${u}`)
				})

				const handler = getHandler('delete_loop')
				await expect(handler({ id: 'obj-7' })).rejects.toThrow(/not 'loop'/)
			})

			it('deletes the loop object and returns the member ids the API detached', async () => {
				let objectDeleted = false
				const methodCalls: string[] = []
				// The API delete route now captures the loop's in_loop edges for the trash and
				// removes them itself, returning the detached member ids. The tool makes one
				// DELETE and does no per-relationship cleanup.
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
					const u = String(url)
					const method = (init as RequestInit | undefined)?.method
					methodCalls.push(`${method ?? 'GET'} ${u}`)
					if (u.endsWith('/api/objects/loop-1') && method === 'GET')
						return okJson({ id: 'loop-1', type: 'loop', workspaceId: 'ws-default-123' })
					if (u.endsWith('/api/objects/loop-1') && method === 'DELETE') {
						objectDeleted = true
						return okJson({ deleted: true, removed_member_object_ids: ['obj-a', 'obj-b'] })
					}
					throw new Error(`Unexpected fetch: ${method ?? 'GET'} ${u}`)
				})

				const handler = getHandler('delete_loop')
				const result = (await handler({ id: 'loop-1' })) as { content: Array<{ text: string }> }

				expect(objectDeleted).toBe(true)
				expect(
					methodCalls.some(
						(call) => call.startsWith('DELETE ') && call.includes('/api/relationships/'),
					),
				).toBe(false)

				const parsed = JSON.parse(result.content[0].text)
				expect(parsed.deleted).toBe(true)
				expect(parsed.removed_member_object_ids.sort()).toEqual(['obj-a', 'obj-b'])
			})
		})
	})

	describe('create_sub_chat handler', () => {
		const postedBody = (spy: { mock: { calls: unknown[][] } }) =>
			JSON.parse(((spy.mock.calls[0] as [string, { body: string }])[1] as { body: string }).body)

		it('POSTs to /api/sessions and returns at once, with no polling', async () => {
			mockFetchSuccess({ id: 'session-1', status: 'pending' })

			await getHandler('create_sub_chat')({ actor_id: 'actor-1', action_prompt: 'Fix bugs' })

			expect(fetch).toHaveBeenCalledTimes(1)
			expect(fetch).toHaveBeenCalledWith(
				'http://localhost:3000/api/sessions',
				expect.objectContaining({ method: 'POST' }),
			)
		})

		it.each([[{}], [{ notify_on_complete: true }], [{ notify_on_complete: false }]])(
			'always asks for the result to come back, whatever the caller passes (%j)',
			async (extra) => {
				mockFetchSuccess({ id: 'session-1', status: 'pending' })
				await getHandler('create_sub_chat')({
					actor_id: 'actor-1',
					action_prompt: 'Fix bugs',
					...extra,
				})
				expect(postedBody(vi.mocked(fetch)).notify_on_complete).toBe(true)
			},
		)

		it('keeps wait off the create route, even when a caller still sends it', async () => {
			mockFetchSuccess({ id: 'session-1', status: 'pending' })
			await getHandler('create_sub_chat')({
				actor_id: 'actor-1',
				action_prompt: 'Fix bugs',
				wait: true,
			})
			expect(postedBody(vi.mocked(fetch))).not.toHaveProperty('wait')
			expect(fetch).toHaveBeenCalledTimes(1)
		})

		it('forwards spawned_by_message_id to the create route', async () => {
			mockFetchSuccess({ id: 'session-1', status: 'pending' })
			await getHandler('create_sub_chat')({
				actor_id: 'actor-1',
				action_prompt: 'Fix bugs',
				spawned_by_message_id: 42,
			})
			expect(postedBody(vi.mocked(fetch)).spawned_by_message_id).toBe(42)
		})

		it('with no web app url the note still carries no session id', async () => {
			mockFetchSuccess({ id: 'session-1', status: 'queued' })
			const result = (await getHandler('create_sub_chat')({
				actor_id: 'actor-1',
				action_prompt: 'Fix bugs',
			})) as { content: Array<{ text: string }> }
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.handoff).toContain('is queued')
			expect(parsed.handoff).not.toContain('session-1')
		})

		it('a failed start says nothing was handed over', async () => {
			mockFetchError(500, 'boom')
			const result = (await getHandler('create_sub_chat')({
				actor_id: 'actor-1',
				action_prompt: 'Fix bugs',
			})) as { isError?: boolean; content: Array<{ text: string }> }
			expect(result.isError).toBe(true)
			expect(result.content[0].text).toContain('Not started')
			expect(result.content[0].text).toContain('Nothing was handed over')
		})
	})

	describe('get_session wait: the 2 hour limit', () => {
		it('a session still running after 2 hours: stops waiting and says it is not finished', async () => {
			vi.useFakeTimers()
			vi.spyOn(globalThis, 'fetch').mockResolvedValue({
				ok: true,
				json: () => Promise.resolve({ id: 'sess-long', status: 'running' }),
			} as Response)

			const resultPromise = getHandler('get_session')({ id: 'sess-long', wait: true })
			await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000 + 60_000)

			const result = (await resultPromise) as { content: Array<{ text: string }> }
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.settled).toBe(false)
			expect(parsed.stopped_because).toBe('wait_limit')
			expect(parsed.message).toContain('has not finished after waiting 2 hours')
			expect(parsed.message).toContain('get_session')
		})
	})

	describe('talking to and carrying on with a session', () => {
		type Reply = { status?: number; body?: unknown }
		type Routes = Record<string, (init?: RequestInit) => Reply>

		const keyOf = (url: string, init?: RequestInit) =>
			`${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`

		// Answers by "METHOD /path", so a test states which routes the tool may touch.
		function routeFetch(routes: Routes) {
			return vi.spyOn(globalThis, 'fetch').mockImplementation((async (
				url: string,
				init?: RequestInit,
			) => {
				const route = routes[keyOf(url, init)]
				if (!route) throw new Error(`unexpected request: ${keyOf(url, init)}`)
				const { status = 200, body = {} } = route(init)
				return status < 400
					? ({ ok: true, status, json: () => Promise.resolve(body) } as Response)
					: ({
							ok: false,
							status,
							text: () => Promise.resolve(JSON.stringify(body)),
						} as Response)
			}) as typeof fetch)
		}
		const sent = (spy: { mock: { calls: unknown[][] } }, key: string) =>
			(spy.mock.calls as Array<[string, RequestInit | undefined]>).filter(
				([url, init]) => keyOf(url, init) === key,
			)
		const textOf = (result: unknown) =>
			JSON.parse((result as { content: Array<{ text: string }> }).content[0].text)

		describe('resume_session', () => {
			it('resumes a paused session from its snapshot and does not start a new one', async () => {
				const spy = routeFetch({
					'GET /api/sessions/s1': () => ({ body: { id: 's1', actorId: 'a1', status: 'paused' } }),
					'POST /api/sessions/s1/resume': () => ({
						body: { id: 's1', actorId: 'a1', status: 'running' },
					}),
				})

				const parsed = textOf(await getHandler('resume_session')({ id: 's1' }))

				expect(parsed.id).toBe('s1')
				expect(parsed.status).toBe('running')
				expect(sent(spy, 'POST /api/sessions/s1/resume')).toHaveLength(1)
				expect(sent(spy, 'POST /api/sessions/s1/continue')).toHaveLength(0)
			})

			it.each(['failed', 'timeout', 'completed', 'user_stopped'])(
				'continues a session that is %s in the same thread, telling it to carry on when no message is given',
				async (status) => {
					const spy = routeFetch({
						'GET /api/sessions/s1': () => ({ body: { id: 's1', actorId: 'a1', status } }),
						'POST /api/sessions/s1/continue': () => ({ status: 201, body: { session_id: 's2' } }),
						'GET /api/sessions/s2': () => ({
							body: { id: 's2', actorId: 'a1', status: 'pending' },
						}),
					})

					const parsed = textOf(await getHandler('resume_session')({ id: 's1' }))

					expect(parsed.id).toBe('s2')
					expect(parsed.continued_from_session_id).toBe('s1')
					const [call] = sent(spy, 'POST /api/sessions/s1/continue')
					expect(JSON.parse(call[1]?.body as string).content).toEqual(expect.any(String))
					expect(sent(spy, 'POST /api/sessions/s1/resume')).toHaveLength(0)
				},
			)

			it('starts the follow-up from the message it is given', async () => {
				const spy = routeFetch({
					'GET /api/sessions/s1': () => ({ body: { id: 's1', actorId: 'a1', status: 'failed' } }),
					'POST /api/sessions/s1/continue': () => ({ status: 201, body: { session_id: 's2' } }),
					'GET /api/sessions/s2': () => ({ body: { id: 's2', actorId: 'a1', status: 'pending' } }),
				})

				await getHandler('resume_session')({ id: 's1', message: 'Push the branch you wrote' })

				const [call] = sent(spy, 'POST /api/sessions/s1/continue')
				expect(JSON.parse(call[1]?.body as string)).toEqual({
					content: 'Push the branch you wrote',
				})
			})

			it('refuses a running session and points to send_session_message', async () => {
				const spy = routeFetch({
					'GET /api/sessions/s1': () => ({ body: { id: 's1', actorId: 'a1', status: 'running' } }),
				})

				expect(await errorReason(getHandler('resume_session')({ id: 's1' }))).toMatch(
					/send_session_message/,
				)
				expect(sent(spy, 'POST /api/sessions/s1/resume')).toHaveLength(0)
				expect(sent(spy, 'POST /api/sessions/s1/continue')).toHaveLength(0)
			})

			it('delivers a message to a paused session once it is running again', async () => {
				let reads = 0
				const spy = routeFetch({
					// First read says paused; the poll after the resume says running.
					'GET /api/sessions/s1': () => ({
						body: { id: 's1', actorId: 'a1', status: reads++ === 0 ? 'paused' : 'running' },
					}),
					'POST /api/sessions/s1/resume': () => ({
						body: { id: 's1', actorId: 'a1', status: 'running' },
					}),
					'POST /api/sessions/s1/input': () => ({ body: { ok: true } }),
				})

				await getHandler('resume_session')({ id: 's1', message: 'Use the new API' })

				const [call] = sent(spy, 'POST /api/sessions/s1/input')
				expect(JSON.parse(call[1]?.body as string)).toEqual({ content: 'Use the new API' })
			})

			it('with wait: follows the follow-up session until it finishes', async () => {
				vi.useFakeTimers()
				let reads = 0
				routeFetch({
					'GET /api/sessions/s1': () => ({ body: { id: 's1', actorId: 'a1', status: 'timeout' } }),
					'POST /api/sessions/s1/continue': () => ({ status: 201, body: { session_id: 's2' } }),
					'GET /api/sessions/s2': () => ({
						body: { id: 's2', actorId: 'a1', status: reads++ < 3 ? 'running' : 'completed' },
					}),
					'GET /api/sessions/s2/logs': () => ({ body: [] }),
				})

				const resultPromise = getHandler('resume_session')({ id: 's1', wait: true })
				await vi.advanceTimersByTimeAsync(600_000)
				const parsed = textOf(await resultPromise)

				expect(parsed.session_id).toBe('s2')
				expect(parsed.settled).toBe(true)
				expect(parsed.session.status).toBe('completed')
			})
		})

		describe('send_session_message', () => {
			it('sends the message to the running session', async () => {
				const spy = routeFetch({
					'POST /api/sessions/s1/input': () => ({ body: { ok: true } }),
				})

				const parsed = textOf(
					await getHandler('send_session_message')({ id: 's1', content: 'Go with option B' }),
				)

				expect(parsed).toEqual({ delivered: true, session_id: 's1' })
				const [call] = sent(spy, 'POST /api/sessions/s1/input')
				expect(JSON.parse(call[1]?.body as string)).toEqual({ content: 'Go with option B' })
			})

			it('tells the caller to use resume_session when the session is not running', async () => {
				routeFetch({
					'POST /api/sessions/s1/input': () => ({
						status: 409,
						body: {
							error: { code: 'CONFLICT', message: 'Session is not running (status: completed)' },
						},
					}),
				})

				expect(
					await errorReason(
						getHandler('send_session_message')({ id: 's1', content: 'Hello again' }),
					),
				).toMatch(/resume_session/)
			})

			it('with wait: holds until a session that ends after replying has finished', async () => {
				vi.useFakeTimers()
				let reads = 0
				routeFetch({
					'GET /api/sessions/s1': () => ({
						body: {
							id: 's1',
							status: reads++ < 2 ? 'running' : 'completed',
							config: { stop_on_result: true },
						},
					}),
					'POST /api/sessions/s1/input': () => ({ body: { ok: true } }),
					'GET /api/sessions/s1/logs': () => ({ body: [] }),
				})

				const resultPromise = getHandler('send_session_message')({
					id: 's1',
					content: 'One more thing',
					wait: true,
				})
				await vi.advanceTimersByTimeAsync(600_000)
				const parsed = textOf(await resultPromise)

				expect(parsed.settled).toBe(true)
				expect(parsed.session.status).toBe('completed')
			})

			it('with wait: delivers but does not wait on a session that stays open', async () => {
				const spy = routeFetch({
					'GET /api/sessions/s1': () => ({ body: { id: 's1', status: 'running', config: {} } }),
					'POST /api/sessions/s1/input': () => ({ body: { ok: true } }),
				})

				const parsed = textOf(
					await getHandler('send_session_message')({ id: 's1', content: 'Hi', wait: true }),
				)

				expect(parsed.delivered).toBe(true)
				expect(parsed.waited).toBe(false)
				expect(sent(spy, 'POST /api/sessions/s1/input')).toHaveLength(1)
			})
		})

		describe('get_session with wait', () => {
			it('returns at once, settled, for a session that has already ended', async () => {
				routeFetch({
					'GET /api/sessions/s1': () => ({ body: { id: 's1', actorId: 'a1', status: 'failed' } }),
					'GET /api/sessions/s1/logs': () => ({ body: [] }),
				})

				const parsed = textOf(await getHandler('get_session')({ id: 's1', wait: true }))

				expect(parsed.settled).toBe(true)
				expect(parsed.session.status).toBe('failed')
			})

			it('keeps waiting while the session runs and returns when it ends', async () => {
				vi.useFakeTimers()
				let reads = 0
				routeFetch({
					'GET /api/sessions/s1': () => ({
						body: { id: 's1', actorId: 'a1', status: reads++ < 5 ? 'running' : 'completed' },
					}),
					'GET /api/sessions/s1/logs': () => ({ body: [] }),
				})

				const resultPromise = getHandler('get_session')({ id: 's1', wait: true })
				await vi.advanceTimersByTimeAsync(600_000)
				const parsed = textOf(await resultPromise)

				expect(parsed.settled).toBe(true)
				expect(parsed.session.status).toBe('completed')
			})
		})
	})

	describe('list_marketplace handler', () => {
		// These cases model an account with no default workspace configured, so a
		// call with no workspace_id means "no id at all".
		beforeEach(() => {
			createMcpServer({ ...config, defaultWorkspaceId: '' })
		})

		const workspace = { id: 'ws-1', name: 'My Workspace' }
		const loops = [
			{
				id: 'loop-dev-1',
				name: 'Development',
				slug: 'development-loop',
				description: 'Product team shipping software',
				use_case: 'development',
				item_types: ['actor', 'trigger'],
			},
			{
				id: 'loop-growth-1',
				name: 'Growth',
				slug: 'growth-loop',
				description: 'Founder running a launch pipeline',
				use_case: 'growth',
				item_types: ['actor'],
			},
		]

		it('lists marketplace loops when no loop_id is given', async () => {
			vi.spyOn(globalThis, 'fetch')
				.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([workspace]) } as Response)
				.mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve({ loops }),
				} as Response)

			const handler = getHandler('list_marketplace')
			const result = (await handler({})) as { content: Array<{ text: string }> }
			const text = result.content[0].text

			expect(text).toContain('My Workspace')
			expect(text).toContain('Development')
			expect(text).toContain('Growth')
			expect(text).toContain('loop-dev-1')
			expect(text).toContain('slug: development-loop')
			expect(text).toContain('loop_id')
			expect(text).toContain('install_loop')
		})

		it('returns empty-marketplace message when marketplace has no loops', async () => {
			vi.spyOn(globalThis, 'fetch')
				.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([workspace]) } as Response)
				.mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve({ loops: [] }),
				} as Response)

			const handler = getHandler('list_marketplace')
			const result = (await handler({})) as { content: Array<{ text: string }> }
			const text = result.content[0].text

			expect(text).toContain('marketplace')
			expect(text).not.toContain('loop_id')
		})

		it('installs loop when loop_id is provided', async () => {
			const fetchSpy = vi
				.spyOn(globalThis, 'fetch')
				.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([workspace]) } as Response)
				.mockResolvedValueOnce({
					ok: true,
					json: () =>
						Promise.resolve({
							objectId: 'loop-obj-1',
							provisioned: { actors: 3, triggers: 5, skills: 2 },
						}),
				} as Response)
				.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([]) } as Response)
				.mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve({ connected: false }),
				} as Response)

			const handler = getHandler('install_loop')
			const result = (await handler({
				loop_id: 'loop-dev-1',
			})) as { content: Array<{ text: string }> }
			const text = result.content[0].text

			expect(text).toContain('installed')
			expect(text).toContain('My Workspace')
			expect(text).toContain('/ws-1/loops/loop-obj-1')

			const installCall = fetchSpy.mock.calls.find(
				([u, opts]) =>
					(opts as RequestInit)?.method === 'POST' &&
					(u as string).includes('/api/installed-loops'),
			)
			if (!installCall) throw new Error('install call not found')
			const installBody = JSON.parse((installCall[1] as RequestInit).body as string)
			expect(installBody.loopId).toBe('loop-dev-1')
			expect(installBody.workspaceId).toBe('ws-1')
		})

		it('renames workspace before installing when workspace_name is provided', async () => {
			const fetchSpy = vi
				.spyOn(globalThis, 'fetch')
				.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([workspace]) } as Response)
				.mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve({ id: 'ws-1', name: 'Acme' }),
				} as Response)
				.mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve({ provisioned: { actors: 2, triggers: 3, skills: 0 } }),
				} as Response)
				.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([]) } as Response)
				.mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve({ connected: false }),
				} as Response)

			const handler = getHandler('install_loop')
			await handler({ loop_id: 'loop-dev-1', workspace_name: 'Acme' })

			const patchCall = fetchSpy.mock.calls.find(
				([u, opts]) =>
					(opts as RequestInit)?.method === 'PATCH' &&
					(u as string).includes('/api/workspaces/ws-1'),
			)
			if (!patchCall) throw new Error('patch call not found')
			const patchBody = JSON.parse((patchCall[1] as RequestInit).body as string)
			expect(patchBody).toEqual({ name: 'Acme' })
		})

		it('degrades gracefully when workspaces fetch fails', async () => {
			vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network error'))

			const handler = getHandler('list_marketplace')
			const result = (await handler({})) as { content: Array<{ text: string }> }
			const text = result.content[0].text

			expect(text).toContain("can't reach your workspace")
			expect(text).toContain('create_actor')
		})

		describe('workspace selection', () => {
			const three = [
				{ id: 'ws-a', name: 'Alpha' },
				{ id: 'ws-b', name: 'Beta' },
				{ id: 'ws-c', name: 'Gamma' },
			]

			function mockGetStartedApi(workspaces: Array<{ id: string; name: string }>) {
				return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
					const url = String(input)
					let body: unknown = {}
					if (url.endsWith('/api/workspaces')) body = workspaces
					else if (url.includes('/api/marketplace/loops')) body = { loops }
					else if (url.includes('/api/installed-loops'))
						body = { objectId: 'loop-obj-1', provisioned: { actors: 1, triggers: 1, skills: 0 } }
					else if (url.includes('/members')) body = []
					else if (url.includes('/api/claude-oauth/status')) body = { connected: false }
					return { ok: true, headers: new Headers(), json: () => Promise.resolve(body) } as Response
				})
			}

			const installCalls = (spy: { mock: { calls: unknown[][] } }) =>
				spy.mock.calls.filter(([u]) => String(u).includes('/api/installed-loops'))

			type ErrorResult = {
				isError?: boolean
				content: Array<{ text: string }>
				structuredContent?: { error?: { reason: string; next: { tool: string } } }
			}

			it('returns a not_found error naming the id, not the sign-in steps, for an unknown workspace_id', async () => {
				mockGetStartedApi(three)

				const result = (await getHandler('list_marketplace')({
					workspace_id: 'ws-missing',
				})) as ErrorResult

				expect(result.isError).toBe(true)
				expect(result.structuredContent?.error?.reason).toContain('ws-missing')
				expect(result.structuredContent?.error?.reason).toMatch(/not found/i)
				expect(result.structuredContent?.error?.next.tool).toBe('list_workspaces')
				expect(JSON.stringify(result)).not.toContain("can't reach your workspace")
			})

			it('returns the same error when the default workspace is not in the list', async () => {
				mockGetStartedApi(three)
				createMcpServer({ ...config, defaultWorkspaceId: 'ws-gone' })

				const result = (await getHandler('list_marketplace')({})) as ErrorResult

				expect(result.isError).toBe(true)
				expect(result.structuredContent?.error?.reason).toContain('ws-gone')
				expect(JSON.stringify(result)).not.toContain("can't reach your workspace")
			})

			it('uses the requested workspace when the id is in the list', async () => {
				mockGetStartedApi(three)

				const result = (await getHandler('list_marketplace')({
					workspace_id: 'ws-b',
				})) as ErrorResult

				expect(result.isError).toBeUndefined()
				expect(result.content[0].text).toContain('"Beta"')
			})

			it('still picks the first workspace for the preview when no id is given', async () => {
				mockGetStartedApi(three)

				const result = (await getHandler('list_marketplace')({})) as ErrorResult

				expect(result.content[0].text).toContain('"Alpha"')
				expect(result.content[0].text).toContain('loop-dev-1')
			})

			it('install with no id and several workspaces installs nothing and lists each as name plus id', async () => {
				const fetchSpy = mockGetStartedApi(three)

				const result = (await getHandler('install_loop')({
					loop_id: 'loop-dev-1',
				})) as ErrorResult
				const text = result.content[0].text

				expect(installCalls(fetchSpy)).toHaveLength(0)
				expect(text).toContain('Pass workspace_id to choose where to install.')
				for (const w of three) {
					expect(text).toContain(w.name)
					expect(text).toContain(w.id)
				}
				// Only the workspace list was fetched: no extra API call, no write.
				expect(fetchSpy).toHaveBeenCalledTimes(1)
			})

			it('install with no id and exactly one workspace installs into it', async () => {
				const fetchSpy = mockGetStartedApi([three[1]])

				await getHandler('install_loop')({ loop_id: 'loop-dev-1' })

				const calls = installCalls(fetchSpy)
				expect(calls).toHaveLength(1)
				expect(JSON.parse((calls[0][1] as RequestInit).body as string).workspaceId).toBe('ws-b')
			})

			it('install with a valid id and several workspaces installs into that one', async () => {
				const fetchSpy = mockGetStartedApi(three)

				await getHandler('install_loop')({
					loop_id: 'loop-dev-1',
					workspace_id: 'ws-c',
				})

				const calls = installCalls(fetchSpy)
				expect(calls).toHaveLength(1)
				expect(JSON.parse((calls[0][1] as RequestInit).body as string).workspaceId).toBe('ws-c')
			})

			it('install with no workspaces returns the no-workspace reply', async () => {
				const fetchSpy = mockGetStartedApi([])

				const result = (await getHandler('install_loop')({
					loop_id: 'loop-dev-1',
				})) as ErrorResult

				expect(result.content[0].text).toContain('No workspace found')
				expect(installCalls(fetchSpy)).toHaveLength(0)
			})
		})
	})

	describe('get_workspace_schema handler (workspace lookup)', () => {
		const workspaces = [
			{ id: 'ws-a', name: 'Alpha', settings: { statuses: { bet: ['active'] } } },
			{ id: 'ws-b', name: 'Beta', settings: { statuses: { bet: ['opportunity'] } } },
		]

		type SchemaResult = {
			isError?: boolean
			content: Array<{ text: string }>
			structuredContent?: { error?: { reason: string; next: { tool: string } } }
		}

		it('returns a not_found error naming the id, with list_workspaces as the next step', async () => {
			mockFetchSuccess(workspaces)

			const result = (await getHandler('get_workspace_schema')({
				workspace_id: 'ws-missing',
			})) as SchemaResult

			expect(result.isError).toBe(true)
			expect(result.structuredContent?.error?.reason).toContain('ws-missing')
			expect(result.structuredContent?.error?.reason).toMatch(/not found/i)
			expect(result.structuredContent?.error?.next.tool).toBe('list_workspaces')
		})

		it('returns the same error when the default workspace is not in the list', async () => {
			mockFetchSuccess(workspaces)
			// The shared config's default workspace (ws-default-123) is not in the list.
			const result = (await getHandler('get_workspace_schema')({})) as SchemaResult

			expect(result.isError).toBe(true)
			expect(result.structuredContent?.error?.reason).toContain('ws-default-123')
		})

		it('returns the requested workspace when the id is in the list', async () => {
			mockFetchSuccess(workspaces)

			const result = (await getHandler('get_workspace_schema')({
				workspace_id: 'ws-b',
			})) as SchemaResult

			expect(result.isError).toBeUndefined()
			expect(JSON.parse(result.content[0].text).workspace_id).toBe('ws-b')
		})

		it('still picks the first workspace when no id exists at all', async () => {
			mockFetchSuccess(workspaces)
			const handlersNoDefault = new Map<
				string,
				(args: Record<string, unknown>) => Promise<unknown>
			>()
			vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
				handlersNoDefault.set(
					name as string,
					handler as (args: Record<string, unknown>) => Promise<unknown>,
				)
			})
			createMcpServer({ ...config, defaultWorkspaceId: '' })
			const handler = handlersNoDefault.get('get_workspace_schema')
			if (!handler) throw new Error('Handler get_workspace_schema not registered')

			const result = (await handler({})) as SchemaResult

			expect(result.isError).toBeUndefined()
			expect(JSON.parse(result.content[0].text).workspace_id).toBe('ws-a')
		})
	})

	describe('event history paging (get_events, get_comments)', () => {
		type EventRow = { id: number; createdAt: string; entityId: string }
		const base = Date.now() - 10_000_000
		const commentEntity = '11111111-1111-4111-8111-111111111111'

		// Ids 1..count, two rows per timestamp so equal createdAt rows are common.
		function seed(count: number, entityId = commentEntity): EventRow[] {
			return Array.from({ length: count }, (_v, i) => ({
				id: i + 1,
				createdAt: new Date(base + Math.floor(i / 2) * 1000).toISOString(),
				entityId,
			}))
		}

		// Mirrors GET /api/events/history: filter, newest first (createdAt desc, id desc), offset, limit.
		function mockHistoryApi(rows: EventRow[]) {
			return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
				const url = new URL(String(input))
				const q = url.searchParams
				const before = q.get('before')
				const entityId = q.get('entity_id')
				const result = rows
					.filter((r) => (before ? r.createdAt < before : true))
					.filter((r) => (entityId ? r.entityId === entityId : true))
					.sort((a, b) =>
						a.createdAt === b.createdAt ? b.id - a.id : a.createdAt < b.createdAt ? 1 : -1,
					)
					.slice(
						Number(q.get('offset') ?? 0),
						Number(q.get('offset') ?? 0) + Number(q.get('limit')),
					)
				return {
					ok: true,
					headers: new Headers(),
					json: () => Promise.resolve(result),
				} as Response
			})
		}

		type PageResult = {
			structuredContent: {
				events?: EventRow[]
				comments?: EventRow[]
				next_cursor?: string
			}
		}

		async function walk(tool: 'get_events' | 'get_comments', args: Record<string, unknown>) {
			const pages: EventRow[][] = []
			let cursor: string | undefined
			for (let hop = 0; hop < 20; hop++) {
				const res = (await getHandler(tool)({ ...args, cursor })) as PageResult
				const sc = res.structuredContent
				pages.push((tool === 'get_events' ? sc.events : sc.comments) as EventRow[])
				cursor = sc.next_cursor
				if (!cursor) return pages
			}
			throw new Error('walk did not terminate')
		}

		const newestFirst = (rows: EventRow[]) =>
			[...rows].sort((a, b) =>
				a.createdAt === b.createdAt ? b.id - a.id : a.createdAt < b.createdAt ? 1 : -1,
			)

		it.each([50, 99])(
			'get_events walks 250 events at limit %i with no gaps or duplicates',
			async (limit) => {
				const rows = seed(250)
				mockHistoryApi(rows)

				const pages = await walk('get_events', { limit })

				const ids = pages.flat().map((r) => r.id)
				expect(ids).toEqual(newestFirst(rows).map((r) => r.id))
				expect(new Set(ids).size).toBe(250)
				expect(pages.slice(0, -1).every((p) => p.length === limit)).toBe(true)
				expect(pages.length).toBe(Math.ceil(250 / limit))
			},
		)

		it('get_events content carries the same page as structuredContent', async () => {
			mockHistoryApi(seed(30))

			const res = (await getHandler('get_events')({ limit: 10 })) as PageResult & {
				content: Array<{ text: string }>
			}

			const text = JSON.parse(res.content[0].text)
			expect(text.events).toEqual(res.structuredContent.events)
			expect(res.structuredContent.events).toHaveLength(10)
			expect(text.next_cursor).toEqual(res.structuredContent.next_cursor)
			expect(text.next_cursor).toBeTruthy()
		})

		it('a workspace-wide walk at limit 99 returns 297 distinct ids over three pages', async () => {
			mockHistoryApi(seed(297))

			const pages = await walk('get_events', { limit: 99 })

			expect(pages).toHaveLength(3)
			const ids = pages.flat().map((r) => r.id)
			expect(new Set(ids).size).toBe(297)
			const page1 = new Set(pages[0].map((r) => r.id))
			expect(pages[1].some((r) => page1.has(r.id))).toBe(false)
		})

		it('the last page has no next_cursor when the history ends exactly on a page boundary', async () => {
			mockHistoryApi(seed(100))

			const pages = await walk('get_events', { limit: 50 })

			expect(pages.map((p) => p.length)).toEqual([50, 50])
		})

		it('asks the API for limit+1 rows, the offset and a frozen before on every hop', async () => {
			const fetchSpy = mockHistoryApi(seed(250))

			await walk('get_events', { limit: 99 })

			const urls = fetchSpy.mock.calls.map(([u]) => new URL(String(u)))
			expect(urls).toHaveLength(3)
			expect(urls.map((u) => u.searchParams.get('limit'))).toEqual(['100', '100', '100'])
			expect(urls.map((u) => u.searchParams.get('offset'))).toEqual(['0', '99', '198'])
			const before = urls.map((u) => u.searchParams.get('before'))
			expect(before[0]).toBeTruthy()
			expect(new Set(before).size).toBe(1)
		})

		it('new events during a walk do not shift the offsets', async () => {
			const rows = seed(120)
			mockHistoryApi(rows)

			const first = (await getHandler('get_events')({ limit: 50 })) as PageResult
			// An event lands after the walk started.
			rows.push({ id: 999, createdAt: new Date().toISOString(), entityId: commentEntity })
			const second = (await getHandler('get_events')({
				limit: 50,
				cursor: first.structuredContent.next_cursor,
			})) as PageResult

			const firstIds = first.structuredContent.events?.map((r) => r.id) ?? []
			const secondIds = second.structuredContent.events?.map((r) => r.id) ?? []
			expect(secondIds).not.toContain(999)
			expect(secondIds.some((id) => firstIds.includes(id))).toBe(false)
		})

		it('get_comments walks 12 comments at limit 5 over three pages with 12 distinct ids', async () => {
			const rows = [...seed(12), ...seed(7, '22222222-2222-4222-8222-222222222222')].map((r, i) =>
				i >= 12 ? { ...r, id: r.id + 100 } : r,
			)
			const fetchSpy = mockHistoryApi(rows)

			const pages = await walk('get_comments', { entity_id: commentEntity, limit: 5 })

			expect(pages.map((p) => p.length)).toEqual([5, 5, 2])
			const ids = pages.flat().map((r) => r.id)
			expect(new Set(ids).size).toBe(12)
			expect(ids).toEqual(newestFirst(seed(12)).map((r) => r.id))
			const first = new URL(String(fetchSpy.mock.calls[0][0]))
			expect(first.searchParams.get('limit')).toBe('6')
			expect(first.searchParams.get('offset')).toBe('0')
			expect(first.searchParams.get('before')).toBeTruthy()
			expect(first.searchParams.get('action')).toBe('commented')
		})
	})

	describe('error handling (read-side structured errors, T2)', () => {
		// Read-side handlers convert thrown API errors into a structured
		// `{ error: { tool, reason, next: { tool, hint } } }` response so the
		// caller sees the failing tool, why it failed, and which tool to try
		// next — instead of a bare transport-level throw.
		it('returns invalid_param error and echoes the API detail in reason', async () => {
			mockFetchError(
				400,
				JSON.stringify({
					error: {
						message: 'Validation failed',
						details: [{ field: 'name', message: 'Required' }],
					},
				}),
			)

			const handler = getHandler('list_objects')
			const result = (await handler({})) as {
				isError?: boolean
				structuredContent?: {
					error?: { tool: string; reason: string; next: { tool: string; hint: string } }
				}
			}
			expect(result.isError).toBe(true)
			const err = result.structuredContent?.error
			expect(err?.tool).toBe('list_objects')
			expect(err?.reason).toMatch(/invalid argument/i)
			expect(err?.reason).toContain('Validation failed')
			// Invalid-param → same tool with a corrective example.
			expect(err?.next.tool).toBe('list_objects')
			expect(err?.next.hint).toContain('list_objects')
		})

		it('returns permission error with the API suggestion preserved in reason', async () => {
			mockFetchError(
				401,
				JSON.stringify({
					error: { message: 'Unauthorized', suggestion: 'Check your API key' },
				}),
			)

			const handler = getHandler('list_objects')
			const result = (await handler({})) as {
				structuredContent?: {
					error?: { tool: string; reason: string; next: { tool: string; hint: string } }
				}
			}
			const err = result.structuredContent?.error
			expect(err?.tool).toBe('list_objects')
			expect(err?.reason).toMatch(/permission denied/i)
			expect(err?.reason).toContain('Hint: Check your API key')
			// Auth failure → point at list_workspaces so the caller can confirm access.
			expect(err?.next.tool).toBe('list_workspaces')
		})

		it('returns server error for 5xx and echoes the raw response body', async () => {
			mockFetchError(500, 'Internal Server Error')

			const handler = getHandler('list_objects')
			const result = (await handler({})) as {
				structuredContent?: {
					error?: { tool: string; reason: string; next: { tool: string; hint: string } }
				}
			}
			const err = result.structuredContent?.error
			expect(err?.reason).toContain('Internal Server Error')
			expect(err?.next.tool).toBe('list_objects')
		})
	})

	describe('auth validation', () => {
		it('returns a structured permission error when no API key configured', async () => {
			const noKeyHandlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()
			vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
				noKeyHandlers.set(
					name as string,
					handler as (args: Record<string, unknown>) => Promise<unknown>,
				)
			})
			createMcpServer({ ...config, apiKey: '' })

			const handler = noKeyHandlers.get('list_objects')
			if (!handler) throw new Error('Handler list_objects not registered')
			const result = (await handler({})) as {
				isError?: boolean
				structuredContent?: {
					error?: { tool: string; reason: string; next: { tool: string; hint: string } }
				}
			}
			expect(result.isError).toBe(true)
			const err = result.structuredContent?.error
			expect(err?.tool).toBe('list_objects')
			expect(err?.reason).toContain('Not authenticated')
			expect(err?.next.tool).toBe('list_workspaces')
		})

		it('hosted-MCP setup hint mentions the Authorization header, not env vars', async () => {
			const httpHandlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()
			vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
				httpHandlers.set(
					name as string,
					handler as (args: Record<string, unknown>) => Promise<unknown>,
				)
			})
			createMcpServer({ ...config, apiKey: '', transport: 'http' })

			const handler = httpHandlers.get('list_objects')
			if (!handler) throw new Error('Handler list_objects not registered')
			const result = (await handler({})) as {
				structuredContent?: { error?: { reason: string } }
			}
			expect(result.structuredContent?.error?.reason).toMatch(/Authorization: Bearer/)
		})

		it('hosted-MCP missing-workspace hint mentions the X-Workspace-Id header', async () => {
			const httpHandlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()
			vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
				httpHandlers.set(
					name as string,
					handler as (args: Record<string, unknown>) => Promise<unknown>,
				)
			})
			createMcpServer({ ...config, defaultWorkspaceId: '', transport: 'http' })

			const handler = httpHandlers.get('list_objects')
			if (!handler) throw new Error('Handler list_objects not registered')
			const result = (await handler({})) as {
				structuredContent?: { error?: { reason: string } }
			}
			expect(result.structuredContent?.error?.reason).toMatch(/X-Workspace-Id/)
		})
	})

	// create_notification is registered again (the Chief of Staff writes the For You list).
	describe('create_notification handler', () => {
		it('passes native array metadata.actions through unchanged', async () => {
			const mockResult = { id: 'notif-1' }
			mockFetchSuccess(mockResult)

			const handler = getHandler('create_notification')
			const actions = [{ label: 'Approve', response: 'approved' }]
			await handler({
				type: 'needs_input',
				title: 'Test',
				source_actor_id: '00000000-0000-0000-0000-000000000001',
				metadata: { actions },
			})

			const fetchCall = vi.mocked(fetch).mock.calls[0]
			const body = JSON.parse(fetchCall[1]?.body as string)
			expect(body.metadata.actions).toEqual(actions)
		})

		it('auto-parses JSON string metadata.actions into an array', async () => {
			const mockResult = { id: 'notif-1' }
			mockFetchSuccess(mockResult)

			const handler = getHandler('create_notification')
			const actions = [{ label: 'Approve', response: 'approved' }]
			await handler({
				type: 'needs_input',
				title: 'Test',
				source_actor_id: '00000000-0000-0000-0000-000000000001',
				metadata: { actions: JSON.stringify(actions) },
			})

			const fetchCall = vi.mocked(fetch).mock.calls[0]
			const body = JSON.parse(fetchCall[1]?.body as string)
			expect(body.metadata.actions).toEqual(actions)
		})

		it('refuses when metadata.actions is an invalid JSON string', async () => {
			const handler = getHandler('create_notification')
			const reason = await errorReason(
				handler({
					type: 'needs_input',
					title: 'Test',
					source_actor_id: '00000000-0000-0000-0000-000000000001',
					metadata: { actions: 'not valid json' },
				}),
			)
			expect(reason).toMatch('metadata.actions must be a valid JSON array or native array')
		})

		it('refuses when metadata.actions is a JSON string of a non-array', async () => {
			const handler = getHandler('create_notification')
			const reason = await errorReason(
				handler({
					type: 'needs_input',
					title: 'Test',
					source_actor_id: '00000000-0000-0000-0000-000000000001',
					metadata: { actions: '{"label": "test"}' },
				}),
			)
			expect(reason).toMatch('metadata.actions must be an array')
		})

		it('refuses when metadata.actions is a non-array non-string', async () => {
			const handler = getHandler('create_notification')
			const reason = await errorReason(
				handler({
					type: 'needs_input',
					title: 'Test',
					source_actor_id: '00000000-0000-0000-0000-000000000001',
					metadata: { actions: 42 },
				}),
			)
			expect(reason).toMatch('metadata.actions must be an array')
		})

		it('works when metadata has no actions field', async () => {
			const mockResult = { id: 'notif-1' }
			mockFetchSuccess(mockResult)

			const handler = getHandler('create_notification')
			await handler({
				type: 'needs_input',
				title: 'Test',
				source_actor_id: '00000000-0000-0000-0000-000000000001',
				metadata: { urgency_label: 'high' },
			})

			expect(fetch).toHaveBeenCalledTimes(1)
		})
	})

	describe('workspace skills handlers', () => {
		describe('list_workspace_skills handler', () => {
			it('GETs /api/workspaces/:id/skills with the default workspace', async () => {
				mockFetchSuccess([
					{ id: 's1', name: 'bug-fix', description: 'Bug-fix skill', sizeBytes: 42 },
				])

				const handler = getHandler('list_workspace_skills')
				const result = (await handler({})) as { content: Array<{ text: string }> }

				const call = vi.mocked(fetch).mock.calls[0]
				const calledUrl = call[0] as string
				// No limit on the wire: the route returns every skill and the page is cut here.
				expect(calledUrl).toBe('http://localhost:3000/api/workspaces/ws-default-123/skills')
				expect(call[1]).toEqual(
					expect.objectContaining({
						method: 'GET',
						headers: expect.objectContaining({
							Authorization: 'Bearer ank_testkey123',
							'X-Workspace-Id': 'ws-default-123',
						}),
					}),
				)

				const parsed = JSON.parse(result.content[0].text)
				expect(parsed.skills).toHaveLength(1)
				expect(parsed.skills[0].name).toBe('bug-fix')
				expect(parsed.page).toEqual({ limit: 25, returned: 1, total: 1, has_more: false })
			})

			it('filters by q on the name or the description and counts only the matches', async () => {
				mockFetchSuccess([
					{
						id: 's1',
						name: 'bug-fix',
						description: 'Fix a bug',
						createdAt: '2026-01-01T00:00:00.000Z',
					},
					{
						id: 's2',
						name: 'release',
						description: 'Cut a BUG-free release',
						createdAt: '2026-01-02T00:00:00.000Z',
					},
					{
						id: 's3',
						name: 'voice',
						description: 'Write copy',
						createdAt: '2026-01-03T00:00:00.000Z',
					},
				])
				const handler = getHandler('list_workspace_skills')
				const result = (await handler({ q: 'BUG' })) as { content: Array<{ text: string }> }

				const parsed = JSON.parse(result.content[0].text)
				expect(parsed.skills.map((r: { id: string }) => r.id)).toEqual(['s2', 's1'])
				expect(parsed.page).toEqual({ limit: 25, returned: 2, total: 2, has_more: false })
			})

			it('uses workspace_id from args over default', async () => {
				mockFetchSuccess([])
				const handler = getHandler('list_workspace_skills')
				await handler({ workspace_id: 'ws-custom' })

				const call = vi.mocked(fetch).mock.calls[0]
				const calledUrl = call[0] as string
				expect(calledUrl).toBe('http://localhost:3000/api/workspaces/ws-custom/skills')
				expect(call[1]).toEqual(
					expect.objectContaining({
						headers: expect.objectContaining({ 'X-Workspace-Id': 'ws-custom' }),
					}),
				)
			})
		})

		describe('get_workspace_skill handler', () => {
			it('GETs /api/workspaces/:id/skills/:name with the full skill', async () => {
				mockFetchSuccess({ id: 's1', name: 'bug-fix', content: '# Bug fix skill' })

				const handler = getHandler('get_workspace_skill')
				const result = (await handler({ name: 'bug-fix' })) as {
					content: Array<{ text: string }>
				}

				expect(fetch).toHaveBeenCalledWith(
					'http://localhost:3000/api/workspaces/ws-default-123/skills/bug-fix',
					expect.objectContaining({ method: 'GET' }),
				)
				const parsed = JSON.parse(result.content[0].text)
				expect(parsed.content).toBe('# Bug fix skill')
			})

			it('url-encodes the name segment', async () => {
				mockFetchSuccess({})
				const handler = getHandler('get_workspace_skill')
				// skillNameSchema rejects non-[a-z0-9-] names, so this is defense-in-depth
				// for a name with characters that still need escaping as a path segment.
				await handler({ name: 'a-b' })
				expect(fetch).toHaveBeenCalledWith(
					'http://localhost:3000/api/workspaces/ws-default-123/skills/a-b',
					expect.anything(),
				)
			})
		})

		describe('create_workspace_skill handler', () => {
			it('POSTs /api/workspaces/:id/skills with name and content', async () => {
				mockFetchSuccess({ id: 's1', name: 'bug-fix', content: '# body' })

				const handler = getHandler('create_workspace_skill')
				const result = (await handler({ name: 'bug-fix', content: '# body' })) as {
					content: Array<{ text: string }>
				}

				expect(fetch).toHaveBeenCalledWith(
					'http://localhost:3000/api/workspaces/ws-default-123/skills',
					expect.objectContaining({ method: 'POST' }),
				)
				const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1]?.body as string)
				expect(body).toEqual({ name: 'bug-fix', content: '# body' })
				expect(JSON.parse(result.content[0].text).name).toBe('bug-fix')
			})

			it('uses workspace_id from args when provided', async () => {
				mockFetchSuccess({})
				const handler = getHandler('create_workspace_skill')
				await handler({ workspace_id: 'ws-custom', name: 'my-skill', content: '# x' })

				expect(fetch).toHaveBeenCalledWith(
					'http://localhost:3000/api/workspaces/ws-custom/skills',
					expect.objectContaining({ method: 'POST' }),
				)
			})
		})

		describe('update_workspace_skill handler', () => {
			it('PUTs /api/workspaces/:id/skills/:name with content only', async () => {
				mockFetchSuccess({ id: 's1', name: 'bug-fix', content: '# updated' })

				const handler = getHandler('update_workspace_skill')
				await handler({ name: 'bug-fix', content: '# updated' })

				expect(fetch).toHaveBeenCalledWith(
					'http://localhost:3000/api/workspaces/ws-default-123/skills/bug-fix',
					expect.objectContaining({ method: 'PUT' }),
				)
				const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1]?.body as string)
				expect(body).toEqual({ content: '# updated' })
			})
		})

		describe('delete_workspace_skill handler', () => {
			it('DELETEs /api/workspaces/:id/skills/:name', async () => {
				mockFetchSuccess({ deleted: true })

				const handler = getHandler('delete_workspace_skill')
				const result = (await handler({ name: 'bug-fix' })) as {
					content: Array<{ text: string }>
				}

				expect(fetch).toHaveBeenCalledWith(
					'http://localhost:3000/api/workspaces/ws-default-123/skills/bug-fix',
					expect.objectContaining({ method: 'DELETE' }),
				)
				expect(JSON.parse(result.content[0].text)).toEqual({ deleted: true })
			})
		})

		it('returns structured invalid_param error when no workspace is configured and none provided', async () => {
			vi.clearAllMocks()
			const handlersNoWs = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()
			vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
				handlersNoWs.set(
					name as string,
					handler as (args: Record<string, unknown>) => Promise<unknown>,
				)
			})
			createMcpServer({ ...config, defaultWorkspaceId: '' })

			const handler = handlersNoWs.get('list_workspace_skills')
			if (!handler) throw new Error('handler missing')
			const result = (await handler({})) as {
				structuredContent?: { error?: { reason: string; next: { tool: string } } }
			}
			expect(result.structuredContent?.error?.reason).toMatch(/No workspace specified/)
			expect(result.structuredContent?.error?.next.tool).toBe('list_workspace_skills')
		})
	})

	describe('get_comments handler', () => {
		const objectId = '550e8400-e29b-41d4-a716-446655440000'

		it('GETs /api/events/history with comment filters pinned', async () => {
			mockFetchSuccess([])

			const handler = getHandler('get_comments')
			await handler({ entity_id: objectId, limit: 25 })

			const call = vi.mocked(fetch).mock.calls[0]
			const url = call[0] as string
			expect(url).toContain('/api/events/history?')
			expect(url).toContain('entity_type=object')
			expect(url).toContain(`entity_id=${objectId}`)
			expect(url).toContain('action=commented')
			expect(url).toContain('limit=26')
			expect(url).toContain('offset=0')
			expect(url).toContain('before=')
			expect((call[1] as RequestInit).method).toBe('GET')
		})

		it('uses workspace_id from args over default', async () => {
			mockFetchSuccess([])

			const handler = getHandler('get_comments')
			await handler({ entity_id: objectId, workspace_id: 'ws-custom', limit: 50 })

			expect(fetch).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({
					headers: expect.objectContaining({ 'X-Workspace-Id': 'ws-custom' }),
				}),
			)
		})
	})

	describe('create_comment handler', () => {
		const objectId = '550e8400-e29b-41d4-a716-446655440000'
		const agentId = '660e8400-e29b-41d4-a716-446655440000'

		it('POSTs to /api/events with body', async () => {
			const mockResult = { id: 1, action: 'commented' }
			mockFetchSuccess(mockResult)

			const handler = getHandler('create_comment')
			const result = (await handler({
				entity_id: objectId,
				content: 'hi from mcp',
				mentions: [agentId],
				parent_event_id: 42,
			})) as { content: Array<{ text: string }> }

			expect(fetch).toHaveBeenCalledWith(
				'http://localhost:3000/api/events',
				expect.objectContaining({
					method: 'POST',
					headers: expect.objectContaining({
						Authorization: 'Bearer ank_testkey123',
						'X-Workspace-Id': 'ws-default-123',
					}),
				}),
			)

			const call = vi.mocked(fetch).mock.calls[0]
			const body = JSON.parse((call[1] as RequestInit).body as string)
			expect(body).toEqual({
				entity_id: objectId,
				content: 'hi from mcp',
				mentions: [agentId],
				parent_event_id: 42,
			})

			expect(JSON.parse(result.content[0].text)).toEqual(mockResult)
		})

		it('strips workspace_id from the POST body', async () => {
			mockFetchSuccess({})

			const handler = getHandler('create_comment')
			await handler({
				workspace_id: 'ws-custom',
				entity_id: objectId,
				content: 'hello',
			})

			const call = vi.mocked(fetch).mock.calls[0]
			const body = JSON.parse((call[1] as RequestInit).body as string)
			expect(body).not.toHaveProperty('workspace_id')
			expect(body.entity_id).toBe(objectId)
			expect(body.content).toBe('hello')

			expect(call[1]).toMatchObject({
				headers: expect.objectContaining({ 'X-Workspace-Id': 'ws-custom' }),
			})
		})

		it('strips no_thread from the POST body', async () => {
			mockFetchSuccess({})

			const handler = getHandler('create_comment')
			await handler({
				entity_id: objectId,
				content: 'top-level on purpose',
				no_thread: true,
			})

			const call = vi.mocked(fetch).mock.calls[0]
			const body = JSON.parse((call[1] as RequestInit).body as string)
			expect(body).not.toHaveProperty('no_thread')
			expect(body.entity_id).toBe(objectId)
			expect(body.content).toBe('top-level on purpose')
		})
	})

	// Thread defaulting lives on a server built with `triggeringEventId` set,
	// which mirrors what `routes/mcp.ts` does when the caller carries the
	// `X-Maskin-Triggering-Event-Id` header. A separate handler map is built
	// here so the default doesn't leak into the other create_comment tests.
	describe('create_comment thread defaulting', () => {
		const objectId = '550e8400-e29b-41d4-a716-446655440000'
		let threadedHandlers: Map<string, (args: Record<string, unknown>) => Promise<unknown>>

		beforeEach(() => {
			vi.clearAllMocks()
			threadedHandlers = new Map()
			vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
				threadedHandlers.set(
					name as string,
					handler as (args: Record<string, unknown>) => Promise<unknown>,
				)
			})
			createMcpServer({ ...config, triggeringEventId: 4242 })
		})

		function getThreadedHandler(name: string) {
			const h = threadedHandlers.get(name)
			if (!h) throw new Error(`Handler ${name} not registered`)
			return h
		}

		function mockOk() {
			vi.spyOn(globalThis, 'fetch').mockResolvedValue({
				ok: true,
				headers: new Headers(),
				json: () => Promise.resolve({ id: 1 }),
			} as Response)
		}

		it('defaults parent_event_id to the triggering event id when the caller omits it', async () => {
			mockOk()
			const handler = getThreadedHandler('create_comment')
			await handler({ entity_id: objectId, content: 'ack' })

			const body = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string)
			expect(body.parent_event_id).toBe(4242)
		})

		it('honours an explicit parent_event_id — a different comment always wins over the default', async () => {
			mockOk()
			const handler = getThreadedHandler('create_comment')
			await handler({
				entity_id: objectId,
				content: 'reply to another thread',
				parent_event_id: 99,
			})

			const body = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string)
			expect(body.parent_event_id).toBe(99)
		})

		it('opts out of threading when no_thread: true', async () => {
			mockOk()
			const handler = getThreadedHandler('create_comment')
			await handler({ entity_id: objectId, content: 'new topic', no_thread: true })

			const body = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string)
			expect(body).not.toHaveProperty('parent_event_id')
			expect(body).not.toHaveProperty('no_thread')
		})

		it('does not inject a default when the server was built without a triggeringEventId', async () => {
			// Independent server without triggeringEventId — mirrors a session
			// dispatched from something other than a comment (cron, chat, etc.).
			const isolated = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()
			vi.clearAllMocks()
			vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
				isolated.set(name as string, handler as (args: Record<string, unknown>) => Promise<unknown>)
			})
			createMcpServer(config)

			mockOk()
			const handler = isolated.get('create_comment')
			if (!handler) throw new Error('create_comment not registered')
			await handler({ entity_id: objectId, content: 'standalone' })

			const body = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string)
			expect(body).not.toHaveProperty('parent_event_id')
		})
	})

	describe('workspace schema handlers', () => {
		// Each tool runs read-modify-write on settings.field_definitions plus a
		// post-PATCH verify re-read. So every successful call mocks three fetches:
		//   1. GET  /api/workspaces        — read current state
		//   2. PATCH /api/workspaces/:id   — write merged state
		//   3. GET  /api/workspaces        — verify the change landed
		type FieldDef = {
			name: string
			type: 'text' | 'number' | 'date' | 'enum' | 'boolean'
			required?: boolean
			values?: string[]
		}
		const wsId = 'ws-default-123'
		const buildWorkspace = (fields: Record<string, FieldDef[]>) => ({
			id: wsId,
			name: 'My Workspace',
			settings: { field_definitions: fields },
		})

		function mockRmwSequence(
			initial: Record<string, FieldDef[]>,
			after: Record<string, FieldDef[]>,
		) {
			vi.spyOn(globalThis, 'fetch')
				.mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve([buildWorkspace(initial)]),
				} as Response)
				.mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve(buildWorkspace(after)),
				} as Response)
				.mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve([buildWorkspace(after)]),
				} as Response)
		}

		function lastPatchBody(): { settings: { field_definitions: Record<string, FieldDef[]> } } {
			const calls = vi.mocked(fetch).mock.calls
			const patch = [...calls].reverse().find((c) => (c[1] as RequestInit)?.method === 'PATCH')
			if (!patch) throw new Error('no PATCH call')
			return JSON.parse((patch[1] as RequestInit).body as string)
		}

		describe('create_workspace_field', () => {
			it('appends a new text field and PATCHes the merged field_definitions', async () => {
				mockRmwSequence(
					{ task: [{ name: 'priority', type: 'text' }] },
					{
						task: [
							{ name: 'priority', type: 'text' },
							{ name: 'tag', type: 'text', required: true },
						],
					},
				)

				const handler = getHandler('create_workspace_field')
				const result = (await handler({
					type: 'task',
					name: 'tag',
					field_type: 'text',
					required: true,
				})) as { content: Array<{ text: string }> }

				const body = lastPatchBody()
				expect(body.settings.field_definitions.task).toEqual([
					{ name: 'priority', type: 'text' },
					{ name: 'tag', type: 'text', required: true },
				])
				const parsed = JSON.parse(result.content[0].text)
				expect(parsed.field).toEqual({ name: 'tag', type: 'text', required: true })
			})

			it('sends an Idempotency-Key header on the PATCH', async () => {
				mockRmwSequence({ task: [] }, { task: [{ name: 'tag', type: 'text' }] })
				const handler = getHandler('create_workspace_field')
				await handler({ type: 'task', name: 'tag', field_type: 'text' })

				const calls = vi.mocked(fetch).mock.calls
				const patch = calls.find((c) => (c[1] as RequestInit)?.method === 'PATCH')
				if (!patch) throw new Error('no PATCH call')
				const headers = (patch[1] as RequestInit).headers as Record<string, string>
				expect(headers['Idempotency-Key']).toMatch(/^mcp-schema-ws-default-123-/)
			})

			it('throws when enum is created without values', async () => {
				const fetchSpy = vi.spyOn(globalThis, 'fetch')
				const handler = getHandler('create_workspace_field')
				await expect(
					handler({ type: 'task', name: 'priority', field_type: 'enum' }),
				).rejects.toThrow(/Enum fields require at least one value/)
				expect(fetchSpy).not.toHaveBeenCalled()
			})

			it('throws when the field name already exists on the type', async () => {
				vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve([buildWorkspace({ task: [{ name: 'tag', type: 'text' }] })]),
				} as Response)

				const handler = getHandler('create_workspace_field')
				await expect(handler({ type: 'task', name: 'tag', field_type: 'text' })).rejects.toThrow(
					/already exists on type "task"/,
				)
			})

			it('retries when post-PATCH verify shows the change was clobbered', async () => {
				const desired: FieldDef[] = [{ name: 'tag', type: 'text' }]
				vi.spyOn(globalThis, 'fetch')
					// Attempt 1: read empty, PATCH, verify shows it was clobbered (still empty)
					.mockResolvedValueOnce({
						ok: true,
						json: () => Promise.resolve([buildWorkspace({ task: [] })]),
					} as Response)
					.mockResolvedValueOnce({
						ok: true,
						json: () => Promise.resolve(buildWorkspace({ task: [] })),
					} as Response)
					.mockResolvedValueOnce({
						ok: true,
						json: () => Promise.resolve([buildWorkspace({ task: [] })]),
					} as Response)
					// Attempt 2: read, PATCH, verify succeeds
					.mockResolvedValueOnce({
						ok: true,
						json: () => Promise.resolve([buildWorkspace({ task: [] })]),
					} as Response)
					.mockResolvedValueOnce({
						ok: true,
						json: () => Promise.resolve(buildWorkspace({ task: desired })),
					} as Response)
					.mockResolvedValueOnce({
						ok: true,
						json: () => Promise.resolve([buildWorkspace({ task: desired })]),
					} as Response)

				const handler = getHandler('create_workspace_field')
				const result = (await handler({
					type: 'task',
					name: 'tag',
					field_type: 'text',
				})) as { content: Array<{ text: string }> }

				expect(JSON.parse(result.content[0].text).field).toEqual({ name: 'tag', type: 'text' })
				const patches = vi
					.mocked(fetch)
					.mock.calls.filter((c) => (c[1] as RequestInit)?.method === 'PATCH')
				expect(patches.length).toBe(2)
			})

			it('gives up after 3 attempts when verify never agrees', async () => {
				const stuck = buildWorkspace({ task: [] })
				vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
					if ((init as RequestInit | undefined)?.method === 'PATCH') {
						return Promise.resolve({ ok: true, json: () => Promise.resolve(stuck) } as Response)
					}
					return Promise.resolve({
						ok: true,
						json: () => Promise.resolve([stuck]),
					} as Response)
				})

				const handler = getHandler('create_workspace_field')
				await expect(handler({ type: 'task', name: 'tag', field_type: 'text' })).rejects.toThrow(
					/Concurrent edit detected/,
				)
			})
		})

		describe('update_workspace_field', () => {
			it('renames a field and rejects collisions with another field on the same type', async () => {
				vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
					ok: true,
					json: () =>
						Promise.resolve([
							buildWorkspace({
								task: [
									{ name: 'tag', type: 'text' },
									{ name: 'label', type: 'text' },
								],
							}),
						]),
				} as Response)

				const handler = getHandler('update_workspace_field')
				await expect(handler({ type: 'task', name: 'tag', new_name: 'label' })).rejects.toThrow(
					/already exists on type "task"/,
				)
			})

			it('switches type from enum to text and drops stale values on PATCH', async () => {
				const before: Record<string, FieldDef[]> = {
					task: [{ name: 'priority', type: 'enum', values: ['low', 'high'] }],
				}
				const after: Record<string, FieldDef[]> = {
					task: [{ name: 'priority', type: 'text' }],
				}
				mockRmwSequence(before, after)

				const handler = getHandler('update_workspace_field')
				await handler({ type: 'task', name: 'priority', field_type: 'text' })

				const body = lastPatchBody()
				expect(body.settings.field_definitions.task).toEqual([{ name: 'priority', type: 'text' }])
			})

			it('throws when switching to enum with no available values', async () => {
				vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve([buildWorkspace({ task: [{ name: 'tag', type: 'text' }] })]),
				} as Response)

				const handler = getHandler('update_workspace_field')
				await expect(handler({ type: 'task', name: 'tag', field_type: 'enum' })).rejects.toThrow(
					/Enum fields require at least one value/,
				)
			})

			it('appends a value to an enum field via add_values', async () => {
				const before: Record<string, FieldDef[]> = {
					task: [{ name: 'priority', type: 'enum', values: ['low'] }],
				}
				const after: Record<string, FieldDef[]> = {
					task: [{ name: 'priority', type: 'enum', values: ['low', 'high'] }],
				}
				mockRmwSequence(before, after)

				const handler = getHandler('update_workspace_field')
				await handler({ type: 'task', name: 'priority', add_values: ['high'] })

				expect(lastPatchBody().settings.field_definitions.task[0]?.values).toEqual(['low', 'high'])
			})

			it('is a no-op when an added value is already present', async () => {
				const same: Record<string, FieldDef[]> = {
					task: [{ name: 'priority', type: 'enum', values: ['low'] }],
				}
				mockRmwSequence(same, same)

				const handler = getHandler('update_workspace_field')
				await handler({ type: 'task', name: 'priority', add_values: ['low'] })

				expect(lastPatchBody().settings.field_definitions.task[0]?.values).toEqual(['low'])
			})

			it('removes a value from an enum field via remove_values', async () => {
				const before: Record<string, FieldDef[]> = {
					task: [{ name: 'priority', type: 'enum', values: ['low', 'high'] }],
				}
				const after: Record<string, FieldDef[]> = {
					task: [{ name: 'priority', type: 'enum', values: ['low'] }],
				}
				mockRmwSequence(before, after)

				const handler = getHandler('update_workspace_field')
				await handler({ type: 'task', name: 'priority', remove_values: ['high'] })

				expect(lastPatchBody().settings.field_definitions.task[0]?.values).toEqual(['low'])
			})

			it('is a no-op when a removed value is already absent', async () => {
				const same: Record<string, FieldDef[]> = {
					task: [{ name: 'priority', type: 'enum', values: ['low'] }],
				}
				mockRmwSequence(same, same)

				const handler = getHandler('update_workspace_field')
				await handler({ type: 'task', name: 'priority', remove_values: ['high'] })

				expect(lastPatchBody().settings.field_definitions.task[0]?.values).toEqual(['low'])
			})

			it('applies add_values before remove_values in the same call', async () => {
				const before: Record<string, FieldDef[]> = {
					task: [{ name: 'priority', type: 'enum', values: ['low'] }],
				}
				const after: Record<string, FieldDef[]> = {
					task: [{ name: 'priority', type: 'enum', values: ['medium'] }],
				}
				mockRmwSequence(before, after)

				const handler = getHandler('update_workspace_field')
				await handler({
					type: 'task',
					name: 'priority',
					add_values: ['medium'],
					remove_values: ['low'],
				})

				expect(lastPatchBody().settings.field_definitions.task[0]?.values).toEqual(['medium'])
			})

			it('applies add_values/remove_values on top of a values replacement in the same call', async () => {
				const before: Record<string, FieldDef[]> = {
					task: [{ name: 'priority', type: 'enum', values: ['low'] }],
				}
				const after: Record<string, FieldDef[]> = {
					task: [{ name: 'priority', type: 'enum', values: ['medium', 'high'] }],
				}
				mockRmwSequence(before, after)

				const handler = getHandler('update_workspace_field')
				await handler({
					type: 'task',
					name: 'priority',
					values: ['medium', 'urgent'],
					add_values: ['high'],
					remove_values: ['urgent'],
				})

				expect(lastPatchBody().settings.field_definitions.task[0]?.values).toEqual([
					'medium',
					'high',
				])
			})

			it('populates a missing values list via add_values instead of throwing', async () => {
				const before: Record<string, FieldDef[]> = {
					task: [{ name: 'priority', type: 'enum' }],
				}
				const after: Record<string, FieldDef[]> = {
					task: [{ name: 'priority', type: 'enum', values: ['low'] }],
				}
				mockRmwSequence(before, after)

				const handler = getHandler('update_workspace_field')
				await handler({ type: 'task', name: 'priority', add_values: ['low'] })

				expect(lastPatchBody().settings.field_definitions.task[0]?.values).toEqual(['low'])
			})

			it('throws when add_values/remove_values are used on a non-enum field', async () => {
				vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve([buildWorkspace({ task: [{ name: 'tag', type: 'text' }] })]),
				} as Response)

				const handler = getHandler('update_workspace_field')
				await expect(handler({ type: 'task', name: 'tag', add_values: ['x'] })).rejects.toThrow(
					/not "enum"/,
				)
			})

			it('throws when clearing all values via remove_values leaves the enum empty', async () => {
				vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
					ok: true,
					json: () =>
						Promise.resolve([
							buildWorkspace({ task: [{ name: 'priority', type: 'enum', values: ['low'] }] }),
						]),
				} as Response)

				const handler = getHandler('update_workspace_field')
				await expect(
					handler({ type: 'task', name: 'priority', remove_values: ['low'] }),
				).rejects.toThrow(/Enum fields require at least one value/)
			})
		})

		describe('delete_workspace_field', () => {
			it('removes the named field from the type', async () => {
				const before: Record<string, FieldDef[]> = {
					task: [
						{ name: 'tag', type: 'text' },
						{ name: 'priority', type: 'enum', values: ['low'] },
					],
				}
				const after: Record<string, FieldDef[]> = {
					task: [{ name: 'priority', type: 'enum', values: ['low'] }],
				}
				mockRmwSequence(before, after)

				const handler = getHandler('delete_workspace_field')
				const result = (await handler({ type: 'task', name: 'tag' })) as {
					content: Array<{ text: string }>
				}

				expect(lastPatchBody().settings.field_definitions.task).toEqual(after.task)
				const parsed = JSON.parse(result.content[0].text)
				expect(parsed).toMatchObject({ deleted: 'tag', success: true })
			})
		})

		describe('cross-type concurrency', () => {
			it('detects a concurrent edit on a different type and retries', async () => {
				// Attempt 1: read sees only `task`. Our PATCH would replace
				// field_definitions wholesale and clobber a concurrent edit on `note`.
				// Verify reads back the post-PATCH workspace and finds `note: [n]` —
				// proof another writer landed between our GET and PATCH — so we retry.
				// Attempt 2: read includes `note`, PATCH preserves it, verify agrees.
				const taskAfter: FieldDef[] = [{ name: 'tag', type: 'text' }]
				const noteFromOther: FieldDef[] = [{ name: 'n', type: 'text' }]
				vi.spyOn(globalThis, 'fetch')
					// Attempt 1
					.mockResolvedValueOnce({
						ok: true,
						json: () => Promise.resolve([buildWorkspace({ task: [] })]),
					} as Response)
					.mockResolvedValueOnce({
						ok: true,
						json: () => Promise.resolve(buildWorkspace({ task: taskAfter })),
					} as Response)
					.mockResolvedValueOnce({
						ok: true,
						json: () => Promise.resolve([buildWorkspace({ task: taskAfter, note: noteFromOther })]),
					} as Response)
					// Attempt 2 — read now includes note, so our PATCH preserves it
					.mockResolvedValueOnce({
						ok: true,
						json: () => Promise.resolve([buildWorkspace({ task: [], note: noteFromOther })]),
					} as Response)
					.mockResolvedValueOnce({
						ok: true,
						json: () => Promise.resolve(buildWorkspace({ task: taskAfter, note: noteFromOther })),
					} as Response)
					.mockResolvedValueOnce({
						ok: true,
						json: () => Promise.resolve([buildWorkspace({ task: taskAfter, note: noteFromOther })]),
					} as Response)

				const handler = getHandler('create_workspace_field')
				await handler({ type: 'task', name: 'tag', field_type: 'text' })

				const patches = vi
					.mocked(fetch)
					.mock.calls.filter((c) => (c[1] as RequestInit)?.method === 'PATCH')
				expect(patches.length).toBe(2)
				const finalBody = JSON.parse((patches[1]?.[1] as RequestInit).body as string) as {
					settings: { field_definitions: Record<string, FieldDef[]> }
				}
				expect(finalBody.settings.field_definitions.note).toEqual(noteFromOther)
				expect(finalBody.settings.field_definitions.task).toEqual(taskAfter)
			})
		})
	})

	describe('Hero Card structuredContent + per-response swap', () => {
		it('populates structuredContent.heroCard and swaps to hero-card resource when the response is a single bet', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/objects/bet-9/graph')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({
								object: {
									id: 'bet-9',
									type: 'bet',
									title: 'Test bet',
									status: 'active',
									driver: 'actor-1',
									createdAt: new Date().toISOString(),
								},
							}),
					} as Response
				}
				if (urlStr.includes('/api/actors')) {
					return {
						ok: true,
						json: () => Promise.resolve([{ id: 'actor-1', name: 'Sebastian' }]),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve({}) } as Response
			})

			const handler = getHandler('get_objects')
			const result = (await handler({ ids: ['bet-9'] })) as {
				_meta: { ui?: { resourceUri?: string } }
				structuredContent: { heroCard: { kind: string; object?: { driver?: unknown } } }
			}

			expect(result.structuredContent.heroCard.kind).toBe('single')
			expect(result.structuredContent.heroCard.object?.driver).toEqual({
				id: 'actor-1',
				name: 'Sebastian',
				type: null,
			})
			expect(result._meta.ui?.resourceUri).toBe('ui://maskin/hero-card')
		})

		it('routes a single task result through the hero-card resource with a task-shaped context line', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/objects/task-9/graph')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({
								object: {
									id: 'task-9',
									type: 'task',
									title: 'Test task',
									status: 'in_progress',
									driver: 'actor-2',
								},
							}),
					} as Response
				}
				if (urlStr.includes('/api/actors')) {
					return {
						ok: true,
						json: () => Promise.resolve([{ id: 'actor-2', name: 'Magnus' }]),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})

			const handler = getHandler('get_objects')
			const result = (await handler({ ids: ['task-9'] })) as {
				_meta: { ui?: { resourceUri?: string } }
				structuredContent: {
					heroCard: { kind: string; object?: { contextLine?: string; driver?: unknown } }
				}
			}

			expect(result.structuredContent.heroCard.kind).toBe('single')
			expect(result._meta.ui?.resourceUri).toBe('ui://maskin/hero-card')
			expect(result.structuredContent.heroCard.object?.contextLine).toBe(
				'in_progress · driver Magnus',
			)
		})

		it('routes a single insight result through the hero-card resource with an anchor + cluster context line', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/objects/insight-7/graph')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({
								object: {
									id: 'insight-7',
									type: 'insight',
									title: 'Pricing pain',
									status: 'clustered',
									driver: null,
									metadata: { anchors: ['#3', '#6'], cluster_size: 4 },
								},
							}),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})

			const handler = getHandler('get_objects')
			const result = (await handler({ ids: ['insight-7'] })) as {
				_meta: { ui?: { resourceUri?: string } }
				structuredContent: {
					heroCard: { kind: string; object?: { contextLine?: string } }
				}
			}

			expect(result.structuredContent.heroCard.kind).toBe('single')
			expect(result._meta.ui?.resourceUri).toBe('ui://maskin/hero-card')
			expect(result.structuredContent.heroCard.object?.contextLine).toBe(
				'clustered · anchor #3+#6 · 4 sources',
			)
		})

		it('keeps the objects resource for single results of an unknown type (default fallback)', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/objects/customer-1/graph')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({
								object: {
									id: 'customer-1',
									type: 'customer',
									title: 'Acme Inc.',
									status: 'engaged',
									driver: null,
								},
							}),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})

			const handler = getHandler('get_objects')
			const result = (await handler({ ids: ['customer-1'] })) as {
				_meta: { ui?: { resourceUri?: string } }
				structuredContent: { heroCard: { kind: string } }
			}

			expect(result.structuredContent.heroCard.kind).toBe('single')
			expect(result._meta.ui?.resourceUri).toBe('ui://maskin/objects')
		})

		it('resolves hero-card driver names via a batched ?ids= lookup, not the full actor list', async () => {
			const calls: string[] = []
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				calls.push(urlStr)
				if (urlStr.includes('/api/objects/search')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve([
								{ id: 'bet-1', type: 'bet', title: 'Bet One', status: 'active', driver: 'actor-1' },
								{ id: 'bet-2', type: 'bet', title: 'Bet Two', status: 'active', driver: 'actor-2' },
								{
									id: 'bet-3',
									type: 'bet',
									title: 'Bet Three',
									status: 'active',
									driver: 'actor-1',
								},
							]),
					} as Response
				}
				if (urlStr.includes('/api/actors')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve([
								{ id: 'actor-1', name: 'Alice' },
								{ id: 'actor-2', name: 'Bob' },
							]),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve({}) } as Response
			})

			const handler = getHandler('search_objects')
			const result = (await handler({ q: 'bet' })) as {
				structuredContent: {
					heroCard: {
						kind: string
						objects?: Array<{ driver?: { id: string; name: string | null; type: string | null } }>
					}
				}
			}

			const actorCall = calls.find((u) => u.includes('/api/actors'))
			expect(actorCall).toBeDefined()
			// Single batched request, not the unbounded full-workspace fetch.
			expect(calls.filter((u) => u.includes('/api/actors'))).toHaveLength(1)
			expect(actorCall).toContain('?ids=')
			// Driver IDs are deduped — actor-1 appears twice in the result rows.
			const idsParam = new URL(actorCall as string).searchParams.get('ids') ?? ''
			const ids = idsParam.split(',').filter(Boolean)
			expect(ids.sort()).toEqual(['actor-1', 'actor-2'])

			expect(result.structuredContent.heroCard.kind).toBe('list')
			const drivers = result.structuredContent.heroCard.objects?.map((o) => o.driver)
			expect(drivers).toEqual([
				{ id: 'actor-1', name: 'Alice', type: null },
				{ id: 'actor-2', name: 'Bob', type: null },
				{ id: 'actor-1', name: 'Alice', type: null },
			])
		})

		it('falls back to { id, name: null } when the batched lookup misses an actor', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/objects/search')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve([
								{ id: 'bet-1', type: 'bet', title: 'Bet One', status: 'active', driver: 'actor-1' },
								{ id: 'bet-2', type: 'bet', title: 'Bet Two', status: 'active', driver: 'actor-2' },
							]),
					} as Response
				}
				if (urlStr.includes('/api/actors')) {
					return {
						ok: true,
						json: () => Promise.resolve([{ id: 'actor-1', name: 'Alice' }]),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve({}) } as Response
			})

			const handler = getHandler('search_objects')
			const result = (await handler({ q: 'bet' })) as {
				structuredContent: {
					heroCard: {
						objects?: Array<{ driver?: { id: string; name: string | null; type: string | null } }>
					}
				}
			}
			const drivers = result.structuredContent.heroCard.objects?.map((o) => o.driver)
			expect(drivers).toEqual([
				{ id: 'actor-1', name: 'Alice', type: null },
				{ id: 'actor-2', name: null, type: null },
			])
		})

		it('emits an empty heroCard for list_objects with no rows', async () => {
			mockFetchSuccess([])
			const handler = getHandler('list_objects')
			const result = (await handler({ type: 'bet', limit: 50, offset: 0 })) as {
				_meta: { ui?: { resourceUri?: string } }
				structuredContent: { heroCard: { kind: string; tool: string } }
			}
			expect(result.structuredContent.heroCard.kind).toBe('empty')
			expect(result.structuredContent.heroCard.tool).toBe('list_objects')
			// Collection tools always route through the Hero Card bundle so the
			// 0/1/N branches render through a single widget; T6 broadened the
			// predicate from single-bet to every list/search response.
			expect(result._meta.ui?.resourceUri).toBe('ui://maskin/hero-card')
		})

		it('emits a list heroCard and uses the hero-card resource for multi-row list_objects', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/objects?')) {
					return {
						ok: true,
						headers: new Headers(),
						json: () =>
							Promise.resolve([
								{ id: 'bet-1', type: 'bet', title: 'Bet 1', status: 'active' },
								{ id: 'bet-2', type: 'bet', title: 'Bet 2', status: 'shaping' },
							]),
					} as Response
				}
				if (urlStr.endsWith('/api/actors')) {
					return { ok: true, json: () => Promise.resolve([]) } as Response
				}
				return { ok: true, json: () => Promise.resolve({}) } as Response
			})
			const handler = getHandler('list_objects')
			const result = (await handler({ type: 'bet', limit: 50, offset: 0 })) as {
				_meta: { ui?: { resourceUri?: string } }
				structuredContent: {
					heroCard: { kind: string; tool: string; totalCount?: number }
				}
			}
			expect(result.structuredContent.heroCard.kind).toBe('list')
			expect(result.structuredContent.heroCard.totalCount).toBe(2)
			expect(result._meta.ui?.resourceUri).toBe('ui://maskin/hero-card')
		})

		it('caps the list_objects heroCard at 25 rows while exposing all returned objects', async () => {
			const rows = Array.from({ length: 100 }, (_, i) => ({
				id: `bet-${i + 1}`,
				type: 'bet',
				title: `Bet ${i + 1}`,
				status: 'active',
				createdAt: '2026-01-01T00:00:00.000Z',
			}))
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/objects?')) {
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': '250' }),
						json: () => Promise.resolve(rows),
					} as Response
				}
				if (urlStr.endsWith('/api/actors')) {
					return { ok: true, json: () => Promise.resolve([]) } as Response
				}
				return { ok: true, json: () => Promise.resolve({}) } as Response
			})

			const handler = getHandler('list_objects')
			const result = (await handler({ type: 'bet', limit: 100, offset: 0 })) as {
				structuredContent: {
					heroCard: {
						objects?: unknown[]
						totalCount?: number
						page?: { limit: number; hasMore: boolean }
					}
					objects: unknown[]
				}
			}

			expect(result.structuredContent.heroCard.objects).toHaveLength(25)
			// limit=100 is honoured in full, and totalCount is the API's X-Total-Count
			// rather than the number of rows on the page.
			expect(result.structuredContent.heroCard.totalCount).toBe(250)
			expect(result.structuredContent.heroCard.page).toMatchObject({
				limit: 25,
				hasMore: true,
			})
			expect(result.structuredContent.objects).toHaveLength(100)
		})

		describe('list_objects paging contract', () => {
			const makeRows = (n: number, from = 0) =>
				Array.from({ length: n }, (_, i) => ({
					id: `obj-${from + i + 1}`,
					type: 'task',
					title: `Task ${from + i + 1}`,
					status: 'todo',
					createdAt: '2026-01-01T00:00:00.123Z',
				}))

			type PagedResult = {
				structuredContent: {
					heroCard: { kind: string; totalCount?: number; page?: { hasMore: boolean } }
					objects: unknown[]
					page: { limit: number; returned: number; next_cursor?: string }
					next_cursor?: string
				}
			}

			function mockObjects(pages: unknown[][], total: number) {
				const urls: string[] = []
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
					const urlStr = url as string
					if (urlStr.includes('/api/objects?')) {
						urls.push(urlStr)
						return {
							ok: true,
							headers: new Headers({ 'X-Total-Count': String(total) }),
							json: () => Promise.resolve(pages.shift() ?? []),
						} as Response
					}
					return { ok: true, headers: new Headers(), json: () => Promise.resolve([]) } as Response
				})
				return urls
			}

			it('reports the real totalCount and the requested limit, with hasMore agreeing with next_cursor', async () => {
				// limit=2: the API hands back the +1 sentinel row.
				mockObjects([makeRows(3)], 120)
				const result = (await getHandler('list_objects')({ type: 'task', limit: 2 })) as PagedResult
				const { heroCard, objects, page, next_cursor } = result.structuredContent
				expect(heroCard.totalCount).toBe(120)
				expect(heroCard.page?.hasMore).toBe(true)
				expect(next_cursor).toBeTruthy()
				expect(page).toMatchObject({ limit: 2, returned: 2, next_cursor })
				expect(objects).toHaveLength(2)
			})

			it('has no next_cursor and hasMore false on the last page', async () => {
				mockObjects([makeRows(2)], 2)
				const result = (await getHandler('list_objects')({ type: 'task', limit: 5 })) as PagedResult
				const { heroCard, page, next_cursor } = result.structuredContent
				expect(heroCard.totalCount).toBe(2)
				expect(heroCard.page?.hasMore).toBe(false)
				expect(next_cursor).toBeUndefined()
				expect(page).toMatchObject({ limit: 5, returned: 2 })
			})

			it('keeps a one-row page a list when more rows match', async () => {
				mockObjects([makeRows(2)], 40)
				const result = (await getHandler('list_objects')({ type: 'task', limit: 1 })) as PagedResult
				expect(result.structuredContent.heroCard.kind).toBe('list')
				expect(result.structuredContent.heroCard.totalCount).toBe(40)
			})

			it('honours limit=100 and probes one row past a full page for has-more', async () => {
				const urls = mockObjects([makeRows(100), makeRows(1, 100)], 101)
				const result = (await getHandler('list_objects')({
					type: 'task',
					limit: 100,
				})) as PagedResult
				const { heroCard, objects, page, next_cursor } = result.structuredContent
				expect(new URL(urls[0], 'http://x').searchParams.get('limit')).toBe('100')
				const probe = new URL(urls[1], 'http://x').searchParams
				expect(probe.get('limit')).toBe('1')
				expect(probe.get('cursor_id')).toBe('obj-100')
				expect(objects).toHaveLength(100)
				expect(page).toMatchObject({ limit: 100, returned: 100 })
				expect(next_cursor).toBeTruthy()
				expect(heroCard.page?.hasMore).toBe(true)
			})

			it('ends the walk when the probe past a full limit=100 page finds nothing', async () => {
				mockObjects([makeRows(100), []], 100)
				const result = (await getHandler('list_objects')({
					type: 'task',
					limit: 100,
				})) as PagedResult
				const { heroCard, page, next_cursor } = result.structuredContent
				expect(page).toMatchObject({ limit: 100, returned: 100 })
				expect(next_cursor).toBeUndefined()
				expect(heroCard.page?.hasMore).toBe(false)
			})
		})

		it('emits a list heroCard for list_actors with type=actor rows', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/actors')) {
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': '2' }),
						json: () =>
							Promise.resolve([
								{ id: 'a-1', type: 'human', name: 'Sebastian', email: 's@x.test' },
								{ id: 'a-2', type: 'agent', name: 'Workspace Coach', role: 'admin' },
							]),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('list_actors')
			const result = (await handler({ workspace_id: 'ws-1' })) as {
				_meta: { ui?: { resourceUri?: string } }
				structuredContent: {
					heroCard: {
						kind: string
						tool: string
						totalCount?: number
						objects?: Array<{ type: string; title: string | null; contextLine: string }>
					}
				}
			}
			expect(result._meta.ui?.resourceUri).toBe('ui://maskin/hero-card')
			expect(result.structuredContent.heroCard.kind).toBe('list')
			expect(result.structuredContent.heroCard.tool).toBe('list_actors')
			expect(result.structuredContent.heroCard.totalCount).toBe(2)
			expect(result.structuredContent.heroCard.objects?.[0]?.type).toBe('actor')
			expect(result.structuredContent.heroCard.objects?.[0]?.title).toBe('Sebastian')
		})

		it('list_actors includes the short one-liner description and omits driver', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/actors')) {
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': '1' }),
						json: () =>
							Promise.resolve([
								{
									id: 'a-1',
									type: 'agent',
									name: 'Architect',
									description:
										'Owns technical architecture; route architecture decision tasks here.',
								},
							]),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('list_actors')
			const result = (await handler({ workspace_id: 'ws-1' })) as {
				structuredContent: {
					heroCard: { kind: string; object?: { description?: string; driver?: unknown } }
				}
			}
			// totalCount is 2 from the X-Total-Count header check above; here it's 1
			// so a single actor + totalCount 1 collapses to the 'single' shape.
			const obj = result.structuredContent.heroCard.object
			expect(obj?.description).toBe(
				'Owns technical architecture; route architecture decision tasks here.',
			)
			expect(obj && 'driver' in obj).toBe(false)
		})

		it('list_actors resolves connectedTriggers/connectedLoops with include=triggers,loops (no url — webAppBaseUrl unset in this suite)', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/actors')) {
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': '1' }),
						json: () => Promise.resolve([{ id: 'a-1', type: 'agent', name: 'Architect' }]),
					} as Response
				}
				if (urlStr.includes('/api/triggers')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve([
								{ id: 't-1', name: 'On new bet', targetActorId: 'a-1' },
								{ id: 't-2', name: 'Unrelated', targetActorId: 'a-2' },
							]),
					} as Response
				}
				if (urlStr.includes('/api/loops')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({
								loops: [{ id: 'l-1', name: 'Architecture review', agentIds: ['a-1', 'a-2'] }],
							}),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('list_actors')
			const result = (await handler({ workspace_id: 'ws-1', include: 'triggers,loops' })) as {
				structuredContent: {
					heroCard: {
						object?: {
							connectedTriggers?: Array<{ name: string; url?: string }>
							connectedLoops?: Array<{ name: string; url?: string }>
						}
					}
				}
			}
			const obj = result.structuredContent.heroCard.object
			expect(obj?.connectedTriggers).toEqual([{ name: 'On new bet' }])
			expect(obj?.connectedLoops).toEqual([{ name: 'Architecture review' }])
		})

		describe('list_actors slim default and include flag', () => {
			const mockActorsWithLinks = (calls: string[]) =>
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
					const urlStr = url as string
					calls.push(urlStr)
					if (urlStr.includes('/api/actors')) {
						return {
							ok: true,
							headers: new Headers({ 'X-Total-Count': '1' }),
							json: () =>
								Promise.resolve([
									{
										id: 'a-1',
										type: 'agent',
										name: 'Architect',
										description: 'Owns architecture.',
									},
								]),
						} as Response
					}
					if (urlStr.includes('/api/triggers')) {
						return {
							ok: true,
							json: () =>
								Promise.resolve([{ id: 't-1', name: 'On new bet', targetActorId: 'a-1' }]),
						} as Response
					}
					if (urlStr.includes('/api/loops')) {
						return {
							ok: true,
							json: () =>
								Promise.resolve({
									loops: [{ id: 'l-1', name: 'Architecture review', agentIds: ['a-1'] }],
								}),
						} as Response
					}
					return { ok: true, json: () => Promise.resolve([]) } as Response
				})

			type SlimResult = {
				structuredContent: { heroCard: { object?: Record<string, unknown> } }
			}

			it('returns no connectedTriggers/connectedLoops by default and never fetches triggers or loops', async () => {
				const calls: string[] = []
				mockActorsWithLinks(calls)
				const result = (await getHandler('list_actors')({ workspace_id: 'ws-1' })) as SlimResult
				const obj = result.structuredContent.heroCard.object
				expect(obj && 'connectedTriggers' in obj).toBe(false)
				expect(obj && 'connectedLoops' in obj).toBe(false)
				expect(calls.some((u) => u.includes('/api/triggers') || u.includes('/api/loops'))).toBe(
					false,
				)
			})

			it('keeps the slim row to the directory keys', async () => {
				mockActorsWithLinks([])
				const result = (await getHandler('list_actors')({ workspace_id: 'ws-1' })) as SlimResult
				const keys = Object.keys(result.structuredContent.heroCard.object ?? {})
				const allowed = new Set([
					'id',
					'type',
					'title',
					'status',
					'role',
					'description',
					'url',
					'connectedTriggers',
					'connectedLoops',
				])
				expect(keys.filter((k) => !allowed.has(k))).toEqual([])
				expect(keys).not.toContain('systemPrompt')
				expect(keys).not.toContain('tools')
			})

			it('include=triggers returns connectedTriggers only and fetches no loops', async () => {
				const calls: string[] = []
				mockActorsWithLinks(calls)
				const result = (await getHandler('list_actors')({
					workspace_id: 'ws-1',
					include: 'triggers',
				})) as SlimResult
				const obj = result.structuredContent.heroCard.object
				expect(obj?.connectedTriggers).toEqual([{ name: 'On new bet' }])
				expect(obj && 'connectedLoops' in obj).toBe(false)
			})

			it('include=loops returns connectedLoops only', async () => {
				mockActorsWithLinks([])
				const result = (await getHandler('list_actors')({
					workspace_id: 'ws-1',
					include: 'loops',
				})) as SlimResult
				const obj = result.structuredContent.heroCard.object
				expect(obj?.connectedLoops).toEqual([{ name: 'Architecture review' }])
				expect(obj && 'connectedTriggers' in obj).toBe(false)
			})

			it('defaults to a 25-row page (fetches 26 for the has-more sentinel)', async () => {
				const calls: string[] = []
				mockActorsWithLinks(calls)
				await getHandler('list_actors')({ workspace_id: 'ws-1' })
				const actorsCall = calls.find((u) => u.includes('/api/actors'))
				expect(new URL(actorsCall as string, 'http://x').searchParams.get('limit')).toBe('26')
			})

			it('ignores include for the cross-workspace listing', async () => {
				const calls: string[] = []
				mockActorsWithLinks(calls)
				const result = (await getHandler('list_actors')({
					include: 'triggers,loops',
				})) as SlimResult
				const obj = result.structuredContent.heroCard.object
				expect(obj && 'connectedTriggers' in obj).toBe(false)
				expect(obj && 'connectedLoops' in obj).toBe(false)
				expect(calls.some((u) => u.includes('/api/triggers') || u.includes('/api/loops'))).toBe(
					false,
				)
			})
		})

		it('list_actors omits connectedTriggers/connectedLoops for the cross-workspace listing even with include', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/actors')) {
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': '1' }),
						json: () => Promise.resolve([{ id: 'a-1', type: 'agent', name: 'Architect' }]),
					} as Response
				}
				// If list_actors called /api/triggers or /api/loops here, that would be
				// a bug — there's no single workspace to scope them to.
				throw new Error(`unexpected fetch: ${urlStr}`)
			})
			const handler = getHandler('list_actors')
			const result = (await handler({ include: 'triggers,loops' })) as {
				structuredContent: {
					heroCard: { object?: { connectedTriggers?: unknown; connectedLoops?: unknown } }
				}
			}
			const obj = result.structuredContent.heroCard.object
			expect(obj && 'connectedTriggers' in obj).toBe(false)
			expect(obj && 'connectedLoops' in obj).toBe(false)
		})

		it('list_actors caps connectedTriggers/connectedLoops at 20 per actor (MAX_CONNECTED_LINKS_PER_ACTOR)', async () => {
			const manyTriggers = Array.from({ length: 25 }, (_, i) => ({
				id: `t-${i}`,
				name: `Trigger ${i}`,
				targetActorId: 'a-1',
			}))
			const manyLoops = Array.from({ length: 25 }, (_, i) => ({
				id: `l-${i}`,
				name: `Loop ${i}`,
				agentIds: ['a-1'],
			}))
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/actors')) {
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': '1' }),
						json: () => Promise.resolve([{ id: 'a-1', type: 'agent', name: 'Architect' }]),
					} as Response
				}
				if (urlStr.includes('/api/triggers')) {
					return { ok: true, json: () => Promise.resolve(manyTriggers) } as Response
				}
				if (urlStr.includes('/api/loops')) {
					return { ok: true, json: () => Promise.resolve({ loops: manyLoops }) } as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('list_actors')
			const result = (await handler({ workspace_id: 'ws-1', include: 'triggers,loops' })) as {
				structuredContent: {
					heroCard: {
						object?: { connectedTriggers?: unknown[]; connectedLoops?: unknown[] }
					}
				}
			}
			const obj = result.structuredContent.heroCard.object
			expect(obj?.connectedTriggers).toHaveLength(20)
			expect(obj?.connectedLoops).toHaveLength(20)
		})

		it('list_actors still succeeds with links omitted when /api/triggers and /api/loops fail independently (include=triggers,loops)', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/actors')) {
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': '1' }),
						json: () => Promise.resolve([{ id: 'a-1', type: 'agent', name: 'Architect' }]),
					} as Response
				}
				// Triggers lookup fails outright...
				if (urlStr.includes('/api/triggers')) {
					throw new Error('triggers service unavailable')
				}
				// ...while loops resolves fine, proving one failing doesn't affect the other.
				if (urlStr.includes('/api/loops')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({
								loops: [{ id: 'l-1', name: 'Architecture review', agentIds: ['a-1'] }],
							}),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('list_actors')
			const result = (await handler({ workspace_id: 'ws-1', include: 'triggers,loops' })) as {
				structuredContent: {
					heroCard: {
						object?: { connectedTriggers?: unknown; connectedLoops?: Array<{ name: string }> }
					}
				}
			}
			const obj = result.structuredContent.heroCard.object
			expect(obj && 'connectedTriggers' in obj).toBe(false)
			expect(obj?.connectedLoops).toEqual([{ name: 'Architecture review' }])
		})

		it('emits a single heroCard for get_actor', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/actors/a-1')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({
								id: 'a-1',
								type: 'agent',
								name: 'Designer',
								email: null,
								role: 'running',
							}),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('get_actor')
			const result = (await handler({ id: 'a-1', workspace_id: 'ws-1' })) as {
				_meta: { ui?: { resourceUri?: string } }
				structuredContent: {
					heroCard: {
						kind: string
						tool: string
						object?: { type: string; title: string | null; status: string | null }
					}
				}
			}
			expect(result._meta.ui?.resourceUri).toBe('ui://maskin/hero-card')
			expect(result.structuredContent.heroCard.kind).toBe('single')
			expect(result.structuredContent.heroCard.tool).toBe('get_actor')
			expect(result.structuredContent.heroCard.object).toMatchObject({
				type: 'actor',
				title: 'Designer',
				status: 'running',
			})
		})

		it('get_actor returns the full record under `actor`, not only the heroCard', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/actors/a-1')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({
								id: 'a-1',
								type: 'agent',
								name: 'Designer',
								email: null,
								role: 'member',
								system_prompt: 'You are the Designer.',
								skills: [{ id: 's-1', name: 'write-knowledge' }],
							}),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('get_actor')
			const result = (await handler({ id: 'a-1', workspace_id: 'ws-1' })) as {
				content: Array<{ text: string }>
				structuredContent: { heroCard: unknown; actor?: Record<string, unknown> }
			}
			// The record must be reachable from structuredContent under its
			// documented snake_case name — a caller that only sees the heroCard
			// reads the response as having lost fields.
			expect(result.structuredContent.actor).toMatchObject({
				id: 'a-1',
				system_prompt: 'You are the Designer.',
				skills: [{ id: 's-1', name: 'write-knowledge' }],
			})
			// Both channels describe the same record.
			expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent.actor)
		})

		it('get_actor includes connectedTriggers/connectedLoops when workspace_id is given', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/actors/a-1')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({ id: 'a-1', type: 'agent', name: 'Designer', email: null }),
					} as Response
				}
				if (urlStr.includes('/api/triggers')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve([{ id: 't-1', name: 'Nightly review', targetActorId: 'a-1' }]),
					} as Response
				}
				if (urlStr.includes('/api/loops')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({
								loops: [{ id: 'l-1', name: 'Architecture review', agentIds: ['a-1'] }],
							}),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('get_actor')
			const result = (await handler({ id: 'a-1', workspace_id: 'ws-1' })) as {
				content: Array<{ text: string }>
				structuredContent: {
					heroCard: {
						object?: {
							connectedTriggers?: Array<{ name: string }>
							connectedLoops?: Array<{ name: string }>
						}
					}
				}
			}
			const obj = result.structuredContent.heroCard.object
			expect(obj?.connectedTriggers).toEqual([{ name: 'Nightly review' }])
			expect(obj?.connectedLoops).toEqual([{ name: 'Architecture review' }])
			// The text content channel carries the same links as the raw record.
			const parsed = JSON.parse(result.content[0].text) as {
				connectedTriggers?: Array<{ name: string }>
				connectedLoops?: Array<{ name: string }>
			}
			expect(parsed.connectedTriggers).toEqual([{ name: 'Nightly review' }])
			expect(parsed.connectedLoops).toEqual([{ name: 'Architecture review' }])
		})

		it('get_actor omits connectedTriggers/connectedLoops when the actor has no links', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/actors/a-1')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({ id: 'a-1', type: 'agent', name: 'Designer', email: null }),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('get_actor')
			const result = (await handler({ id: 'a-1' })) as {
				structuredContent: {
					heroCard: { object?: { connectedTriggers?: unknown; connectedLoops?: unknown } }
				}
			}
			const obj = result.structuredContent.heroCard.object
			expect(obj && 'connectedTriggers' in obj).toBe(false)
			expect(obj && 'connectedLoops' in obj).toBe(false)
		})

		it('emits a list heroCard for list_workspaces with type=workspace rows', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/workspaces')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve([
								{
									id: 'ws-1',
									name: 'Maskin',
									role: 'owner',
									createdAt: '2026-02-01T00:00:00.000Z',
								},
								{
									id: 'ws-2',
									name: 'Reflect Studio',
									role: 'member',
									createdAt: '2026-01-01T00:00:00.000Z',
								},
							]),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('list_workspaces')
			const result = (await handler({})) as {
				_meta: { ui?: { resourceUri?: string } }
				structuredContent: {
					heroCard: {
						kind: string
						tool: string
						totalCount?: number
						objects?: Array<{ type: string; title: string | null; status: string | null }>
					}
				}
			}
			expect(result._meta.ui?.resourceUri).toBe('ui://maskin/hero-card')
			expect(result.structuredContent.heroCard.kind).toBe('list')
			expect(result.structuredContent.heroCard.tool).toBe('list_workspaces')
			expect(result.structuredContent.heroCard.totalCount).toBe(2)
			expect(result.structuredContent.heroCard.objects?.[0]).toMatchObject({
				type: 'workspace',
				title: 'Maskin',
				status: 'owner',
			})
		})

		it('list_workspaces shows which workspace is the default', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				if ((url as string).includes('/api/workspaces')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve([
								{ id: 'ws-1', name: 'Maskin', role: 'owner', isDefault: false },
								{ id: 'ws-2', name: 'Reflect Studio', role: 'member', isDefault: true },
							]),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('list_workspaces')
			const result = (await handler({})) as {
				structuredContent: {
					workspaces: Array<{ id: string; isDefault: boolean }>
					heroCard: { objects?: Array<{ title: string | null; contextLine?: string }> }
				}
			}

			expect(
				Object.fromEntries(result.structuredContent.workspaces.map((w) => [w.id, w.isDefault])),
			).toEqual({ 'ws-1': false, 'ws-2': true })
			const cards = result.structuredContent.heroCard.objects ?? []
			expect(cards.find((o) => o.title === 'Reflect Studio')?.contextLine).toContain('default')
			expect(cards.find((o) => o.title === 'Maskin')?.contextLine).not.toContain('default')
		})

		it('list_workspaces strips credentials and billing from settings, keeping the schema', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/workspaces')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve([
								{
									id: 'ws-1',
									name: 'Mesh Firm',
									role: 'owner',
									createdAt: '2026-02-01T00:00:00.000Z',
									settings: {
										billing: { plan: 'pro', stripe_customer_id: 'cus_X' },
										llm_keys: { openai: 'sk-secret' },
										claude_oauth: { primary: { encryptedAccessToken: 'nope' } },
										custom_llm: { model: 'gpt', api_key: 'sk-also-secret', enabled: false },
										statuses: { bet: ['opportunity', 'active'] },
										display_names: { bet: 'Bet' },
										// A schema container whose own keys must survive verbatim,
										// including one that reads like a secret word.
										field_definitions: { monkey: [{ name: 'key', type: 'text' }] },
									},
								},
							]),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('list_workspaces')
			const result = (await handler({ include_settings: true })) as {
				content: Array<{ text: string }>
				structuredContent: { workspaces: Array<{ settings: Record<string, unknown> }> }
			}
			const settings = result.structuredContent.workspaces[0].settings
			expect(settings.billing).toBeUndefined()
			expect(settings.llm_keys).toBeUndefined()
			expect(settings.claude_oauth).toBeUndefined()
			expect(settings.custom_llm).toEqual({ model: 'gpt', enabled: false })
			expect(settings.statuses).toEqual({ bet: ['opportunity', 'active'] })
			expect(settings.display_names).toEqual({ bet: 'Bet' })
			expect(settings.field_definitions).toEqual({ monkey: [{ name: 'key', type: 'text' }] })
			// The text channel must not leak what structuredContent redacted.
			expect(result.content[0].text).not.toContain('sk-secret')
			expect(result.content[0].text).not.toContain('sk-also-secret')
			expect(result.content[0].text).not.toContain('cus_X')
		})

		describe('list_workspaces default (slim) rows', () => {
			const apiRows = [
				{
					id: 'ws-1',
					name: 'Mesh Firm',
					role: 'owner',
					createdAt: '2026-02-02T00:00:00.000Z',
					updatedAt: '2026-03-02T00:00:00.000Z',
					onboardingEnabled: true,
					enterprise: false,
					memberCount: 3,
					billingOwnerId: 'actor-1',
					createdBy: 'actor-1',
					settings: {
						llm_keys: { openai: 'sk-secret' },
						statuses: { bet: ['opportunity', 'active'] },
					},
				},
				{
					id: 'ws-2',
					name: 'Side Project',
					role: 'member',
					createdAt: '2026-02-01T00:00:00.000Z',
					updatedAt: '2026-03-01T00:00:00.000Z',
					onboardingEnabled: false,
					settings: { statuses: { bet: ['opportunity'] } },
				},
			]

			function stubWorkspaces() {
				vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
					if ((url as string).includes('/api/workspaces')) {
						return { ok: true, json: () => Promise.resolve(apiRows) } as Response
					}
					return { ok: true, json: () => Promise.resolve([]) } as Response
				})
			}

			type SlimResult = {
				content: Array<{ text: string }>
				structuredContent: { workspaces: Array<Record<string, unknown>> }
			}

			it('returns exactly seven keys per row, including the onboarding and default flags', async () => {
				stubWorkspaces()
				const result = (await getHandler('list_workspaces')({})) as SlimResult
				const expectedKeys = [
					'createdAt',
					'id',
					'isDefault',
					'name',
					'onboardingEnabled',
					'role',
					'updatedAt',
				]
				for (const row of result.structuredContent.workspaces) {
					// Each stored time also carries a Copenhagen sibling; copenhagen-times.test.ts covers those.
					expect(
						Object.keys(row)
							.filter((key) => !key.endsWith('_copenhagen'))
							.sort(),
					).toEqual(expectedKeys)
				}
				expect(result.structuredContent.workspaces.map((r) => r.onboardingEnabled)).toEqual([
					true,
					false,
				])
				expect(result.structuredContent.workspaces[0]).toMatchObject({
					id: 'ws-1',
					name: 'Mesh Firm',
					role: 'owner',
					createdAt: '2026-02-02T00:00:00.000Z',
					updatedAt: '2026-03-02T00:00:00.000Z',
				})
			})

			it('carries the same rows in the content and structuredContent channels', async () => {
				stubWorkspaces()
				const result = (await getHandler('list_workspaces')({})) as SlimResult
				const parsed = JSON.parse(result.content[0].text)
				expect(parsed.workspaces).toEqual(result.structuredContent.workspaces)
				expect(result.content[0].text).not.toContain('sk-secret')
				expect(result.content[0].text).not.toContain('settings')
			})

			it('keeps the heroCard rendering from the same five fields', async () => {
				stubWorkspaces()
				const result = (await getHandler('list_workspaces')({})) as {
					structuredContent: { heroCard: { objects?: Array<Record<string, unknown>> } }
				}
				expect(result.structuredContent.heroCard.objects?.[0]).toMatchObject({
					id: 'ws-1',
					type: 'workspace',
					title: 'Mesh Firm',
					status: 'owner',
				})
			})

			it('fills a missing field with null so the row still has seven keys', async () => {
				vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
					return { ok: true, json: () => Promise.resolve([{ id: 'ws-3' }]) } as Response
				})
				const result = (await getHandler('list_workspaces')({})) as SlimResult
				expect(result.structuredContent.workspaces[0]).toEqual({
					id: 'ws-3',
					name: null,
					role: null,
					createdAt: null,
					updatedAt: null,
					onboardingEnabled: null,
					isDefault: false,
				})
			})

			it('include_settings false behaves like the default', async () => {
				stubWorkspaces()
				const result = (await getHandler('list_workspaces')({
					include_settings: false,
				})) as SlimResult
				expect(
					Object.keys(result.structuredContent.workspaces[0]).filter(
						(key) => !key.endsWith('_copenhagen'),
					),
				).toHaveLength(7)
			})

			it('include_settings true returns the full rows with secrets redacted in both channels', async () => {
				stubWorkspaces()
				const result = (await getHandler('list_workspaces')({
					include_settings: true,
				})) as SlimResult
				const row = result.structuredContent.workspaces[0] as {
					settings: Record<string, unknown>
					memberCount: number
				}
				expect(row.memberCount).toBe(3)
				expect(row.settings.statuses).toEqual({ bet: ['opportunity', 'active'] })
				expect(row.settings.llm_keys).toBeUndefined()
				expect(JSON.parse(result.content[0].text).workspaces).toEqual(
					result.structuredContent.workspaces,
				)
				expect(result.content[0].text).not.toContain('sk-secret')
			})
		})

		it('passes limit/offset to /api/actors and uses X-Total-Count for the +N more footer', async () => {
			const calls: string[] = []
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				calls.push(urlStr)
				if (urlStr.includes('/api/actors')) {
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': '1234' }),
						json: () =>
							Promise.resolve([{ id: 'a-1', type: 'human', name: 'Alice', email: 'a@x.test' }]),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('list_actors')
			const result = (await handler({ workspace_id: 'ws-1', limit: 1, offset: 0 })) as {
				structuredContent: {
					heroCard: { kind: string; totalCount?: number }
				}
			}
			// The cursor walk fetches one extra row (the "has more" sentinel), so
			// the requested limit of 1 becomes 2 on the wire.
			expect(calls.some((u) => u.includes('limit=2') && u.includes('offset=0'))).toBe(true)
			expect(result.structuredContent.heroCard.kind).toBe('list')
			expect(result.structuredContent.heroCard.totalCount).toBe(1234)
		})

		it('collapses list_actors to single heroCard when total is exactly 1', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
				return {
					ok: true,
					headers: new Headers({ 'X-Total-Count': '1' }),
					json: () =>
						Promise.resolve([{ id: 'a-1', type: 'human', name: 'Solo', email: 's@x.test' }]),
				} as Response
			})
			const handler = getHandler('list_actors')
			const result = (await handler({ workspace_id: 'ws-1' })) as {
				structuredContent: { heroCard: { kind: string } }
			}
			expect(result.structuredContent.heroCard.kind).toBe('single')
		})

		// Regression: `heroCard.objects` used to slice at 25 while `page.returned`
		// / next_cursor advanced by the full fetched row count. That silently
		// dropped rows 26–limit on every hop of a `limit > 25` walk. Now every
		// row the API returned ships in `heroCard.objects`, so shipped-rows,
		// `page.returned`, and the cursor advance count all agree.
		it('list_actors returns every row when paged with limit > 25 (no silent 25-row clamp)', async () => {
			const totalRows = 60
			const requestedLimit = 50
			const seen = new Set<string>()
			// Assemble a fake table indexed by (createdAt, id) so the mock can
			// respond to a cursor by returning the slice after the cursor's row.
			const table = Array.from({ length: totalRows }, (_, i) => ({
				id: `a-${String(i).padStart(3, '0')}`,
				createdAt: new Date(2026, 0, 1, 0, 0, totalRows - i).toISOString(),
				type: 'agent' as const,
				name: `Actor ${String(i).padStart(3, '0')}`,
			}))
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/actors')) {
					const parsed = new URL(urlStr, 'http://x')
					const limitParam = Number(parsed.searchParams.get('limit'))
					const cursorCreatedAt = parsed.searchParams.get('cursor_created_at')
					const cursorId = parsed.searchParams.get('cursor_id')
					let start = 0
					if (cursorCreatedAt && cursorId) {
						start = table.findIndex((r) => r.createdAt === cursorCreatedAt && r.id === cursorId) + 1
					}
					const slice = table.slice(start, start + limitParam)
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': String(totalRows) }),
						json: () => Promise.resolve(slice),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('list_actors')
			let cursor: string | undefined
			let hops = 0
			// Walk until the tool stops handing back a cursor. Bound the loop so
			// a regression that never emits a null cursor can't hang the suite.
			while (hops < 10) {
				hops++
				const result = (await handler({
					workspace_id: 'ws-1',
					limit: requestedLimit,
					cursor,
				})) as {
					structuredContent: {
						heroCard: { objects?: Array<{ id: string }> }
						next_cursor?: string
						page?: { returned?: number }
					}
				}
				const shipped = result.structuredContent.heroCard.objects ?? []
				for (const row of shipped) {
					// A duplicate would mean the cursor did not advance past the
					// last shipped row; a skip surfaces below by the size check.
					expect(seen.has(row.id)).toBe(false)
					seen.add(row.id)
				}
				if (result.structuredContent.page) {
					expect(result.structuredContent.page.returned).toBe(shipped.length)
				}
				cursor = result.structuredContent.next_cursor
				if (!cursor) break
			}
			// Every seeded row shows up exactly once across the walk.
			expect(seen.size).toBe(totalRows)
		})

		it('emits a list heroCard for list_triggers with type=trigger rows + resolved target actor', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/triggers')) {
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': '2' }),
						json: () =>
							Promise.resolve([
								{
									id: 't-1',
									type: 'cron',
									name: 'Daily sweep',
									enabled: true,
									targetActorId: 'actor-1',
								},
								{
									id: 't-2',
									type: 'event',
									name: 'On comment',
									enabled: false,
									targetActorId: null,
								},
							]),
					} as Response
				}
				if (urlStr.includes('/api/actors')) {
					return {
						ok: true,
						json: () => Promise.resolve([{ id: 'actor-1', name: 'Workspace Coach' }]),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve({}) } as Response
			})
			const handler = getHandler('list_triggers')
			const result = (await handler({ workspace_id: 'ws-1' })) as {
				_meta: { ui?: { resourceUri?: string } }
				structuredContent: {
					heroCard: {
						kind: string
						tool: string
						totalCount?: number
						objects?: Array<{
							type: string
							status: string | null
							driver: { name: string | null } | null
						}>
					}
				}
			}
			expect(result._meta.ui?.resourceUri).toBe('ui://maskin/hero-card')
			expect(result.structuredContent.heroCard.kind).toBe('list')
			expect(result.structuredContent.heroCard.tool).toBe('list_triggers')
			expect(result.structuredContent.heroCard.totalCount).toBe(2)
			expect(result.structuredContent.heroCard.objects?.[0]?.type).toBe('trigger')
			expect(result.structuredContent.heroCard.objects?.[0]?.status).toBe('enabled')
			expect(result.structuredContent.heroCard.objects?.[0]?.driver?.name).toBe('Workspace Coach')
			expect(result.structuredContent.heroCard.objects?.[1]?.status).toBe('disabled')
		})

		it('passes limit/offset to /api/triggers and uses X-Total-Count for the +N more footer', async () => {
			const calls: string[] = []
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				calls.push(urlStr)
				if (urlStr.includes('/api/triggers')) {
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': '987' }),
						json: () =>
							Promise.resolve([
								{
									id: 't-1',
									type: 'cron',
									name: 'Daily sweep',
									enabled: true,
									targetActorId: null,
								},
							]),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('list_triggers')
			const result = (await handler({ workspace_id: 'ws-1', limit: 1, offset: 0 })) as {
				structuredContent: { heroCard: { kind: string; totalCount?: number } }
			}
			const triggersCalls = calls.filter((u) => u.includes('/api/triggers'))
			// The cursor walk fetches one extra row (the "has more" sentinel), so
			// the requested limit of 1 becomes 2 on the wire.
			expect(triggersCalls.some((u) => u.includes('limit=2') && u.includes('offset=0'))).toBe(true)
			expect(result.structuredContent.heroCard.kind).toBe('list')
			expect(result.structuredContent.heroCard.totalCount).toBe(987)
		})

		it('list_triggers sends agent_id, status and q as API filters and keeps them on the next page', async () => {
			const agentId = '11111111-1111-4111-8111-111111111111'
			const calls: string[] = []
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				calls.push(urlStr)
				if (urlStr.includes('/api/triggers')) {
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': '3' }),
						json: () =>
							Promise.resolve(
								['t-1', 't-2'].map((id, i) => ({
									id,
									type: 'cron',
									name: `PR merge sweep ${id}`,
									enabled: true,
									targetActorId: agentId,
									createdAt: new Date(2026, 0, 1, 0, 0, 10 - i).toISOString(),
								})),
							),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('list_triggers')
			const first = (await handler({
				workspace_id: 'ws-1',
				limit: 1,
				agent_id: agentId,
				status: 'disabled',
				q: 'merge sweep',
			})) as { structuredContent: { next_cursor?: string } }
			const next = first.structuredContent.next_cursor
			expect(next).toBeDefined()
			await handler({
				workspace_id: 'ws-1',
				limit: 1,
				cursor: next,
				agent_id: agentId,
				status: 'disabled',
				q: 'merge sweep',
			})
			const triggerCalls = calls.filter((u) => u.includes('/api/triggers'))
			expect(triggerCalls).toHaveLength(2)
			for (const u of triggerCalls) {
				const params = new URL(u, 'http://x').searchParams
				expect(params.get('target_actor_id')).toBe(agentId)
				expect(params.get('enabled')).toBe('false')
				expect(params.get('q')).toBe('merge sweep')
			}
			expect(new URL(triggerCalls[1], 'http://x').searchParams.get('cursor_id')).toBe('t-1')
		})

		it('list_triggers sends no filter params when none are given', async () => {
			const calls: string[] = []
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				calls.push(url as string)
				return {
					ok: true,
					headers: new Headers({ 'X-Total-Count': '0' }),
					json: () => Promise.resolve([]),
				} as Response
			})
			await getHandler('list_triggers')({ workspace_id: 'ws-1' })
			const params = new URL(calls.find((u) => u.includes('/api/triggers')) as string, 'http://x')
				.searchParams
			for (const key of ['target_actor_id', 'enabled', 'q']) expect(params.has(key)).toBe(false)
		})

		it('list_triggers leaves the action prompt out of the rows and the card unless compact is false', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				if ((url as string).includes('/api/triggers')) {
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': '2' }),
						json: () =>
							Promise.resolve(
								['t-1', 't-2'].map((id) => ({
									id,
									type: 'cron',
									name: `Trigger ${id}`,
									enabled: true,
									targetActorId: null,
									actionPrompt: 'Sweep the board\nA very long prompt',
								})),
							),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('list_triggers')
			type Result = {
				content: Array<{ text: string }>
				structuredContent: { heroCard: { objects: Array<Record<string, unknown>> } }
			}
			const full = (await handler({ workspace_id: 'ws-1', compact: false })) as Result
			expect(full.content[0].text).toContain('A very long prompt')
			expect(full.structuredContent.heroCard.objects[0].actionPrompt).toBe(
				'Sweep the board\nA very long prompt',
			)

			// Compact is the default: no argument, no prompt.
			const compact = (await handler({ workspace_id: 'ws-1' })) as Result
			expect(compact.content[0].text).not.toContain('A very long prompt')
			expect(compact.content[0].text).toContain('t-1')
			for (const object of compact.structuredContent.heroCard.objects) {
				expect(object).not.toHaveProperty('actionPrompt')
			}
		})

		// Regression: same bug as `list_actors returns every row…` above. See
		// that test for the fuller comment; both tools share the fix.
		it('list_triggers returns every row when paged with limit > 25 (no silent 25-row clamp)', async () => {
			const totalRows = 60
			const requestedLimit = 50
			const seen = new Set<string>()
			const table = Array.from({ length: totalRows }, (_, i) => ({
				id: `t-${String(i).padStart(3, '0')}`,
				createdAt: new Date(2026, 0, 1, 0, 0, totalRows - i).toISOString(),
				type: 'cron' as const,
				name: `Trigger ${String(i).padStart(3, '0')}`,
				enabled: true,
				targetActorId: null,
			}))
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/triggers')) {
					const parsed = new URL(urlStr, 'http://x')
					const limitParam = Number(parsed.searchParams.get('limit'))
					const cursorCreatedAt = parsed.searchParams.get('cursor_created_at')
					const cursorId = parsed.searchParams.get('cursor_id')
					let start = 0
					if (cursorCreatedAt && cursorId) {
						start = table.findIndex((r) => r.createdAt === cursorCreatedAt && r.id === cursorId) + 1
					}
					const slice = table.slice(start, start + limitParam)
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': String(totalRows) }),
						json: () => Promise.resolve(slice),
					} as Response
				}
				if (urlStr.includes('/api/actors')) {
					return { ok: true, json: () => Promise.resolve([]) } as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			const handler = getHandler('list_triggers')
			let cursor: string | undefined
			let hops = 0
			while (hops < 10) {
				hops++
				const result = (await handler({
					workspace_id: 'ws-1',
					limit: requestedLimit,
					cursor,
				})) as {
					structuredContent: {
						heroCard: { objects?: Array<{ id: string }> }
						next_cursor?: string
						page?: { returned?: number }
					}
				}
				const shipped = result.structuredContent.heroCard.objects ?? []
				for (const row of shipped) {
					expect(seen.has(row.id)).toBe(false)
					seen.add(row.id)
				}
				if (result.structuredContent.page) {
					expect(result.structuredContent.page.returned).toBe(shipped.length)
				}
				cursor = result.structuredContent.next_cursor
				if (!cursor) break
			}
			expect(seen.size).toBe(totalRows)
		})

		it('swaps to the hero-card resource for a single organization (customer variant)', async () => {
			const updatedAt = new Date(Date.now() - 3 * 86_400_000).toISOString()
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/objects/org-1/graph')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({
								object: {
									id: 'org-1',
									type: 'organization',
									title: 'Acme Co',
									status: 'qualifying',
									driver: 'actor-1',
									updatedAt,
								},
							}),
					} as Response
				}
				if (urlStr.includes('/api/actors')) {
					return {
						ok: true,
						json: () => Promise.resolve([{ id: 'actor-1', name: 'Sebastian' }]),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve({}) } as Response
			})

			const handler = getHandler('get_objects')
			const result = (await handler({ ids: ['org-1'] })) as {
				_meta: { ui?: { resourceUri?: string } }
				structuredContent: {
					heroCard: {
						kind: string
						object?: { type: string; contextLine: string; driver?: unknown }
					}
				}
			}

			expect(result._meta.ui?.resourceUri).toBe('ui://maskin/hero-card')
			expect(result.structuredContent.heroCard.kind).toBe('single')
			expect(result.structuredContent.heroCard.object?.type).toBe('organization')
			expect(result.structuredContent.heroCard.object?.contextLine).toBe(
				'last touch 3d ago · qualifying',
			)
		})

		it('swaps to the hero-card resource for a single person (customer variant)', async () => {
			const updatedAt = new Date(Date.now() - 1 * 86_400_000).toISOString()
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/objects/person-1/graph')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({
								object: {
									id: 'person-1',
									type: 'person',
									title: 'Jane Doe',
									status: 'engaged',
									driver: null,
									updatedAt,
								},
							}),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})

			const handler = getHandler('get_objects')
			const result = (await handler({ ids: ['person-1'] })) as {
				_meta: { ui?: { resourceUri?: string } }
				structuredContent: { heroCard: { kind: string; object?: { contextLine: string } } }
			}

			expect(result._meta.ui?.resourceUri).toBe('ui://maskin/hero-card')
			expect(result.structuredContent.heroCard.object?.contextLine).toBe(
				'last touch 1d ago · engaged',
			)
		})
	})

	describe('Hero Card schema-driven type annotations', () => {
		it('exposes hero_card annotations for organization and person in get_workspace_schema', async () => {
			vi.spyOn(globalThis, 'fetch').mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						{
							id: 'ws-1',
							name: 'Test Workspace',
							settings: {
								statuses: {
									organization: ['prospect', 'qualifying'],
									person: ['new', 'engaged'],
									bet: ['active'],
								},
							},
						},
					]),
			} as Response)
			const handler = getHandler('get_workspace_schema')
			const result = (await handler({ workspace_id: 'ws-1' })) as {
				content: Array<{ text: string }>
			}
			const parsed = JSON.parse(result.content[0].text) as {
				types: Record<string, { hero_card?: HeroCardTypeAnnotation }>
			}
			expect(parsed.types.organization?.hero_card?.hero_card_context).toBe('last touch + stage')
			expect(parsed.types.person?.hero_card?.hero_card_context).toBe('last touch + stage')
			// bet has no built-in annotation — schema-driven path is opt-in per type.
			expect(parsed.types.bet?.hero_card).toBeUndefined()
		})

		it('lets workspace settings override the built-in hero_card annotation', async () => {
			vi.spyOn(globalThis, 'fetch').mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						{
							id: 'ws-2',
							name: 'Override',
							settings: {
								statuses: { organization: ['prospect'] },
								hero_card: {
									organization: {
										hero_card_context: 'custom strategy',
										primary_action: { label: 'View account', kind: 'open_object' },
									},
								},
							},
						},
					]),
			} as Response)
			const handler = getHandler('get_workspace_schema')
			const result = (await handler({ workspace_id: 'ws-2' })) as {
				content: Array<{ text: string }>
			}
			const parsed = JSON.parse(result.content[0].text) as {
				types: Record<string, { hero_card?: HeroCardTypeAnnotation }>
			}
			expect(parsed.types.organization?.hero_card?.hero_card_context).toBe('custom strategy')
			expect(parsed.types.organization?.hero_card?.primary_action?.label).toBe('View account')
		})

		it('renders a hypothetical new object type identically when given the same annotation', () => {
			// Proves the template is generic: an annotated type with no widget code,
			// no predicate edit, and no new constant entry renders the same Hero Card
			// surface as organization/person.
			const annotations: Record<string, HeroCardTypeAnnotation> = {
				...HERO_CARD_TYPE_DEFAULTS,
				account: HERO_CARD_TYPE_DEFAULTS.organization,
			}
			const updatedAt = new Date(Date.now() - 5 * 86_400_000).toISOString()
			const accountObj = {
				id: 'acct-1',
				type: 'account',
				title: 'Hypothetical Co',
				status: 'qualifying',
				updatedAt,
			}
			const orgObj = { ...accountObj, id: 'org-1', type: 'organization' }
			const accountHero = buildHeroCardObject(accountObj, null, Date.now(), annotations)
			const orgHero = buildHeroCardObject(orgObj, null, Date.now(), annotations)
			// Same context line, same owner shape — render path is type-agnostic.
			expect(accountHero.contextLine).toBe(orgHero.contextLine)
			expect(accountHero.contextLine).toBe('last touch 5d ago · qualifying')

			// Resource swap fires identically for the new type.
			const accountPayload = { kind: 'single' as const, tool: 't', object: accountHero }
			const orgPayload = { kind: 'single' as const, tool: 't', object: orgHero }
			expect(pickResourceUri(accountPayload, annotations)).toBe('ui://maskin/hero-card')
			expect(pickResourceUri(orgPayload, annotations)).toBe(
				pickResourceUri(accountPayload, annotations),
			)
		})

		it('falls back to type · status for an unannotated unknown type', () => {
			const obj = {
				id: 'x-1',
				type: 'something-new',
				title: 'X',
				status: 'open',
				createdAt: null,
			}
			expect(buildContextLine(obj, null)).toBe('something-new · open')
		})
	})

	describe('update_actor handler', () => {
		const actorId = '550e8400-e29b-41d4-a716-446655440000'
		const skillId1 = '660e8400-e29b-41d4-a716-446655440001'
		const skillId2 = '660e8400-e29b-41d4-a716-446655440002'
		const mockActor = { id: actorId, name: 'Test Actor' }
		const mockSkill = { id: skillId1, name: 'My Skill' }

		it('returns actor directly when no skill ops are requested', async () => {
			mockFetchSuccess(mockActor)

			const handler = getHandler('update_actor')
			const result = (await handler({ id: actorId, name: 'Updated' })) as {
				content: Array<{ text: string }>
			}

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed).toMatchObject(mockActor)
			expect(parsed.setup).toBeDefined()
		})

		it('splits the merged llm_config into llm_provider + llm_config on the PATCH body', async () => {
			let patchedBody: unknown
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
				patchedBody = JSON.parse(init?.body as string)
				return {
					ok: true,
					headers: new Headers(),
					json: async () => ({
						id: actorId,
						llm_provider: 'openai',
						llm_config: { model: 'gpt-4o' },
					}),
				} as Response
			})

			const handler = getHandler('update_actor')
			const result = (await handler({
				id: actorId,
				llm_config: { provider: 'openai', model: 'gpt-4o' },
			})) as { content: Array<{ text: string }> }

			expect(patchedBody).toMatchObject({
				llm_provider: 'openai',
				llm_config: { model: 'gpt-4o' },
			})
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.llm_config).toEqual({ provider: 'openai', model: 'gpt-4o' })
			expect(parsed.llm_provider).toBeUndefined()
		})

		it('strips api_key from llm_config — per-agent API key overrides are not a supported path', async () => {
			let patchedBody: unknown
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
				patchedBody = JSON.parse(init?.body as string)
				return {
					ok: true,
					headers: new Headers(),
					json: async () => ({ id: actorId, llm_provider: 'openai' }),
				} as Response
			})

			const handler = getHandler('update_actor')
			const result = (await handler({
				id: actorId,
				llm_config: { provider: 'openai', api_key: 'sk-test' },
			})) as { content: Array<{ text: string }> }

			expect(patchedBody).toMatchObject({ llm_provider: 'openai' })
			expect((patchedBody as Record<string, unknown>).llm_config).toBeUndefined()
			// mergeLlmConfig reconstitutes { provider } from llm_provider on the way
			// back out — api_key never made it into either the request or response.
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.llm_config).toEqual({ provider: 'openai' })
		})

		it('sends starter_prompts on the PATCH body', async () => {
			let patchedBody: unknown
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
				patchedBody = JSON.parse(init?.body as string)
				return {
					ok: true,
					headers: new Headers(),
					json: async () => ({ id: actorId, starter_prompts: ['What needs me today?'] }),
				} as Response
			})

			const handler = getHandler('update_actor')
			await handler({ id: actorId, starter_prompts: ['What needs me today?'] })

			expect(patchedBody).toMatchObject({ starter_prompts: ['What needs me today?'] })
		})

		it('adds the actor to a workspace when workspace_id is provided', async () => {
			const workspaceId = '770e8400-e29b-41d4-a716-446655440003'
			// A fresh object per test — the handler mutates the actor in place to
			// attach workspace_id/role, and mockActor is shared across this describe
			// block, so reusing it here would leak state into later tests.
			const freshActor = { id: actorId, name: 'Test Actor' }
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const u = String(url)
				if (u.endsWith(`/api/actors/${actorId}`)) {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve(freshActor),
					} as Response
				}
				if (u.endsWith(`/api/workspaces/${workspaceId}/members`)) {
					// The membership pre-check lists members (GET); the actor is not
					// one yet, so the add-member POST that follows succeeds.
					const body = init?.method === 'GET' ? [] : { actorId, workspaceId, role: 'admin' }
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve(body),
					} as Response
				}
				return { ok: true, headers: new Headers(), json: () => Promise.resolve([]) } as Response
			})

			const handler = getHandler('update_actor')
			// getHandler bypasses the MCP SDK's zod parsing layer, so the schema's
			// role default('member') never applies here — pass it explicitly, as a
			// real client's parsed call would.
			const result = (await handler({
				id: actorId,
				workspace_id: workspaceId,
				role: 'admin',
			})) as { content: Array<{ text: string }> }

			expect(fetch).toHaveBeenCalledWith(
				`http://localhost:3000/api/workspaces/${workspaceId}/members`,
				expect.objectContaining({ method: 'POST' }),
			)
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.workspace_id).toBe(workspaceId)
			expect(parsed.role).toBe('admin')
			expect(parsed.workspace_membership_error).toBeUndefined()
		})

		it('records workspace_membership_error without throwing when add-member fails', async () => {
			const workspaceId = '770e8400-e29b-41d4-a716-446655440003'
			const freshActor = { id: actorId, name: 'Test Actor' }
			let memberLookups = 0
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const u = String(url)
				if (u.endsWith(`/api/actors/${actorId}`)) {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve(freshActor),
					} as Response
				}
				if (u.endsWith(`/api/workspaces/${workspaceId}/members`)) {
					if (init?.method === 'GET') {
						// Not a member before or after the failed add — an honest error.
						memberLookups += 1
						return {
							ok: true,
							headers: new Headers(),
							json: () => Promise.resolve([]),
						} as Response
					}
					throw new Error('workspace not found')
				}
				return { ok: true, headers: new Headers(), json: () => Promise.resolve([]) } as Response
			})

			const handler = getHandler('update_actor')
			const result = (await handler({
				id: actorId,
				workspace_id: workspaceId,
				role: 'member',
			})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.workspace_membership_error).toContain('workspace not found')
			expect(parsed.workspace_id).toBeUndefined()
			expect(memberLookups).toBe(2)
		})

		it('folds a membership failure into partial_failure when combined with skill ops', async () => {
			const workspaceId = '770e8400-e29b-41d4-a716-446655440003'
			const freshActor = { id: actorId, name: 'Test Actor' }
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const u = String(url)
				if (u.endsWith(`/api/actors/${actorId}`)) {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve(freshActor),
					} as Response
				}
				if (u.endsWith(`/api/workspaces/${workspaceId}/members`)) {
					if (init?.method === 'GET') {
						return { ok: true, headers: new Headers(), json: () => Promise.resolve([]) } as Response
					}
					throw new Error('workspace not found')
				}
				if (u.endsWith('/workspace-skills/batch')) {
					return {
						ok: true,
						headers: new Headers(),
						json: () =>
							Promise.resolve([{ workspaceSkillId: skillId1, success: true, skill: mockSkill }]),
					} as Response
				}
				return { ok: true, headers: new Headers(), json: () => Promise.resolve([]) } as Response
			})

			const handler = getHandler('update_actor')
			const result = (await handler({
				id: actorId,
				workspace_id: workspaceId,
				role: 'member',
				attach_skill_ids: [skillId1],
			})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.partial_failure).toBe(true)
			expect(parsed.actor.workspace_membership_error).toContain('workspace not found')
			expect(parsed.attached_skills).toHaveLength(1)
		})

		it('skips the add-member call when the actor is already a member', async () => {
			const workspaceId = '770e8400-e29b-41d4-a716-446655440003'
			const freshActor = { id: actorId, name: 'Test Actor' }
			const memberWrites: string[] = []
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const u = String(url)
				if (u.endsWith(`/api/actors/${actorId}`)) {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve(freshActor),
					} as Response
				}
				if (u.endsWith(`/api/workspaces/${workspaceId}/members`)) {
					if (init?.method === 'POST') memberWrites.push(u)
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve([{ actorId, role: 'member' }]),
					} as Response
				}
				if (u.endsWith('/workspace-skills/batch')) {
					return {
						ok: true,
						headers: new Headers(),
						json: () =>
							Promise.resolve([{ workspaceSkillId: skillId1, success: true, skill: mockSkill }]),
					} as Response
				}
				return { ok: true, headers: new Headers(), json: () => Promise.resolve([]) } as Response
			})

			const handler = getHandler('update_actor')
			const result = (await handler({
				id: actorId,
				workspace_id: workspaceId,
				attach_skill_ids: [skillId1],
			})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text)
			// An existing membership needs no invite, and asking for one only ever
			// gets a 403 from an agent caller — the bug this fixes.
			expect(memberWrites).toHaveLength(0)
			expect(parsed.partial_failure).toBeUndefined()
			expect(parsed.actor.workspace_membership_error).toBeUndefined()
			expect(parsed.actor.workspace_id).toBe(workspaceId)
			expect(parsed.actor.role).toBe('member')
			expect(parsed.attached_skills).toHaveLength(1)
		})

		it('treats a refused add-member as success when the actor is already a member', async () => {
			const workspaceId = '770e8400-e29b-41d4-a716-446655440003'
			const freshActor = { id: actorId, name: 'Test Actor' }
			let memberLookups = 0
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const u = String(url)
				if (u.endsWith(`/api/actors/${actorId}`)) {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve(freshActor),
					} as Response
				}
				if (u.endsWith(`/api/workspaces/${workspaceId}/members`)) {
					if (init?.method === 'GET') {
						memberLookups += 1
						// Not visible before the attempt, already a member after it.
						const body = memberLookups === 1 ? [] : [{ actorId, role: 'member' }]
						return {
							ok: true,
							headers: new Headers(),
							json: () => Promise.resolve(body),
						} as Response
					}
					return {
						ok: false,
						status: 403,
						text: () =>
							Promise.resolve(
								JSON.stringify({
									error: {
										code: 'FORBIDDEN',
										message: 'Only a human admin or owner can add workspace members',
									},
								}),
							),
					} as Response
				}
				if (u.endsWith('/workspace-skills/batch')) {
					return {
						ok: true,
						headers: new Headers(),
						json: () =>
							Promise.resolve([{ workspaceSkillId: skillId1, success: true, skill: mockSkill }]),
					} as Response
				}
				return { ok: true, headers: new Headers(), json: () => Promise.resolve([]) } as Response
			})

			const handler = getHandler('update_actor')
			const result = (await handler({
				id: actorId,
				workspace_id: workspaceId,
				attach_skill_ids: [skillId1],
			})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.actor.workspace_membership_error).toBeUndefined()
			expect(parsed.actor.workspace_id).toBe(workspaceId)
			expect(parsed.actor.role).toBe('member')
			expect(parsed.partial_failure).toBeUndefined()
			expect(parsed.attached_skills).toHaveLength(1)
		})

		it('attaches skills via one batched call and wraps response under actor key', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const u = String(url)
				if (u.endsWith(`/api/actors/${actorId}`)) {
					return {
						ok: true,
						headers: new Headers(),
						json: () => Promise.resolve(mockActor),
					} as Response
				}
				if (u.endsWith('/workspace-skills/batch')) {
					return {
						ok: true,
						headers: new Headers(),
						json: () =>
							Promise.resolve([{ workspaceSkillId: skillId1, success: true, skill: mockSkill }]),
					} as Response
				}
				return { ok: true, headers: new Headers(), json: () => Promise.resolve([]) } as Response
			})

			const handler = getHandler('update_actor')
			const result = (await handler({
				id: actorId,
				attach_skill_ids: [skillId1],
			})) as { content: Array<{ text: string }> }

			expect(fetch).toHaveBeenCalledWith(
				`http://localhost:3000/api/actors/${actorId}/workspace-skills/batch`,
				expect.objectContaining({ method: 'POST' }),
			)
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.actor).toEqual(mockActor)
			expect(parsed.attached_skills).toHaveLength(1)
			expect(parsed.attached_skills[0]).toEqual(mockSkill)
			expect(parsed.detached_skills).toBeUndefined()
			expect(parsed.partial_failure).toBeUndefined()
		})

		it('detaches skills and includes detached_skills in response', async () => {
			vi.spyOn(globalThis, 'fetch')
				.mockResolvedValueOnce({
					ok: true,
					headers: new Headers(),
					json: () => Promise.resolve(mockActor),
				} as Response)
				.mockResolvedValueOnce({
					ok: true,
					headers: new Headers(),
					json: () => Promise.resolve({ deleted: true }),
				} as Response)

			const handler = getHandler('update_actor')
			const result = (await handler({
				id: actorId,
				detach_skill_ids: [skillId1],
			})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.actor).toEqual(mockActor)
			expect(parsed.detached_skills).toHaveLength(1)
			expect(parsed.detached_skills[0]).toEqual({ skill_id: skillId1, deleted: true })
			expect(parsed.attached_skills).toBeUndefined()
		})

		it('handles attach and detach simultaneously', async () => {
			vi.spyOn(globalThis, 'fetch')
				.mockResolvedValueOnce({
					ok: true,
					headers: new Headers(),
					json: () => Promise.resolve(mockActor),
				} as Response)
				.mockResolvedValueOnce({
					ok: true,
					headers: new Headers(),
					json: () =>
						Promise.resolve([{ workspaceSkillId: skillId1, success: true, skill: mockSkill }]),
				} as Response)
				.mockResolvedValueOnce({
					ok: true,
					headers: new Headers(),
					json: () => Promise.resolve({ deleted: true }),
				} as Response)

			const handler = getHandler('update_actor')
			const result = (await handler({
				id: actorId,
				attach_skill_ids: [skillId1],
				detach_skill_ids: [skillId2],
			})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.actor).toEqual(mockActor)
			expect(parsed.attached_skills).toHaveLength(1)
			expect(parsed.detached_skills).toHaveLength(1)
			expect(parsed.detached_skills[0]).toEqual({ skill_id: skillId2, deleted: true })
			expect(parsed.partial_failure).toBeUndefined()
		})

		it('sets partial_failure and records error string when a skill op fails', async () => {
			vi.spyOn(globalThis, 'fetch')
				.mockResolvedValueOnce({
					ok: true,
					headers: new Headers(),
					json: () => Promise.resolve(mockActor),
				} as Response)
				.mockResolvedValueOnce({
					ok: true,
					headers: new Headers(),
					json: () =>
						Promise.resolve([
							{ workspaceSkillId: skillId1, success: false, error: 'Workspace skill not found' },
						]),
				} as Response)

			const handler = getHandler('update_actor')
			const result = (await handler({
				id: actorId,
				attach_skill_ids: [skillId1],
			})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.partial_failure).toBe(true)
			expect(parsed.attached_skills[0].skill_id).toBe(skillId1)
			expect(typeof parsed.attached_skills[0].error).toBe('string')
			expect(parsed.attached_skills[0].error).not.toBe('')
		})

		it('surfaces a non-Error rejection as a string rather than undefined', async () => {
			vi.spyOn(globalThis, 'fetch')
				.mockResolvedValueOnce({
					ok: true,
					headers: new Headers(),
					json: () => Promise.resolve(mockActor),
				} as Response)
				.mockRejectedValueOnce('plain string rejection')

			const handler = getHandler('update_actor')
			const result = (await handler({
				id: actorId,
				attach_skill_ids: [skillId1],
			})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.partial_failure).toBe(true)
			expect(parsed.attached_skills[0].error).toBe('plain string rejection')
		})

		it('throws when the same skill ID appears in both attach and detach arrays', async () => {
			const handler = getHandler('update_actor')
			await expect(
				handler({ id: actorId, attach_skill_ids: [skillId1], detach_skill_ids: [skillId1] }),
			).rejects.toThrow(/attach_skill_ids and detach_skill_ids/)
		})
	})

	describe('list_for_you handler', () => {
		const person = '9f3a1c52-7d0e-4b8a-a1b2-3c4d5e6f7a8b'
		const bigDraft = 'x'.repeat(20_000)
		const route = (n: number) => ({
			notification_id: n === 3 ? null : `n-${n}`,
			source: n === 3 ? 'decision' : 'curated',
			rank: n,
			latest_event_id: n,
			headline: `Card ${n}`,
			rationale: 'why',
			due_at: n === 1 ? '2026-10-26T08:00:00.000Z' : null,
			created_at: null,
			entity_type: n === 2 ? null : 'object',
			entity_id: n === 2 ? null : `obj-${n}`,
			session_id: null,
			object:
				n === 2
					? undefined
					: {
							id: `obj-${n}`,
							title: `Obj ${n}`,
							type: 'bet',
							status: 'proposed',
							content: bigDraft,
						},
			latest_mention: {
				event_id: 100 + n,
				content: `${'ask '.repeat(100)}`,
				decision: { draft: { body: bigDraft } },
			},
		})

		it('asks the For You route for that person and returns a slim card per item', async () => {
			mockFetchSuccess({ items: [1, 2, 3].map(route) })

			const result = (await getHandler('list_for_you')({ actor_id: person, limit: 10 })) as {
				content: Array<{ text: string }>
				structuredContent: { total: number; items: Array<Record<string, unknown>> }
			}

			expect(fetch).toHaveBeenCalledWith(
				`http://localhost:3000/api/for-you?for_actor_id=${person}`,
				expect.objectContaining({ method: 'GET' }),
			)
			const { items, total } = result.structuredContent
			expect(total).toBe(3)
			expect(items.map((i) => i.rank)).toEqual([1, 2, 3])
			expect(items[0]).toMatchObject({
				source: 'curated',
				headline: 'Card 1',
				notification_id: 'n-1',
				comment_id: 101,
				object_id: 'obj-1',
				title: 'Obj 1',
				type: 'bet',
				status: 'proposed',
				due_at: '2026-10-26T08:00:00.000Z',
			})
			expect((items[0].ask as string).length).toBe(200)
			// A decision card has no notification; a card with no object keeps its headline.
			expect(items[2]).toMatchObject({ source: 'decision', notification_id: null })
			expect(items[1]).toMatchObject({
				headline: 'Card 2',
				object_id: null,
				title: null,
				type: null,
			})
			// content and structuredContent carry the same payload.
			expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent)
		})

		it('returns only the limit, counts the whole list and stays under the Live call cap', async () => {
			mockFetchSuccess({ items: Array.from({ length: 40 }, (_, i) => route(i + 1)) })

			const result = (await getHandler('list_for_you')({ actor_id: person, limit: 15 })) as {
				content: Array<{ text: string }>
				structuredContent: { total: number; items: unknown[] }
			}

			expect(result.structuredContent.items).toHaveLength(15)
			expect(result.structuredContent.total).toBe(40)
			expect(result.content[0].text.length).toBeLessThan(20_000)
		})

		type Page = { total: number; items: Array<{ rank: number; notification_id: string | null }> }
		const readPage = async (args: { limit: number; offset?: number }) =>
			(
				(await getHandler('list_for_you')({ actor_id: person, ...args })) as {
					structuredContent: Page
				}
			).structuredContent

		it('pages through 76 cards with offset, each once and in web order', async () => {
			const cards = Array.from({ length: 76 }, (_, i) => route(i + 1))
			mockFetchSuccess({ items: cards })
			const first = await readPage({ limit: 50, offset: 0 })
			mockFetchSuccess({ items: cards })
			const second = await readPage({ limit: 50, offset: 50 })

			expect(first.items).toHaveLength(50)
			expect(second.items).toHaveLength(26)
			expect(first.total).toBe(76)
			expect(second.total).toBe(76)
			const ranks = [...first.items, ...second.items].map((i) => i.rank)
			expect(ranks).toEqual(Array.from({ length: 76 }, (_, i) => i + 1))
		})

		it('pages through 120 cards by following next_offset, no gaps or repeats', async () => {
			const cards = Array.from({ length: 120 }, (_, i) => route(i + 1))
			const ranks: number[] = []
			const nextOffsets: Array<number | null> = []
			let offset: number | null = 0
			while (offset !== null) {
				mockFetchSuccess({ items: cards })
				const page: Page & { next_offset: number | null } = (await readPage({
					limit: 50,
					offset,
				})) as Page & { next_offset: number | null }
				ranks.push(...page.items.map((i) => i.rank))
				nextOffsets.push(page.next_offset)
				offset = page.next_offset
			}

			expect(ranks).toEqual(Array.from({ length: 120 }, (_, i) => i + 1))
			expect(nextOffsets).toEqual([50, 100, null])
		})

		it('gives no next_offset when the page ends exactly at the end of the list', async () => {
			mockFetchSuccess({ items: Array.from({ length: 50 }, (_, i) => route(i + 1)) })
			const page = (await readPage({ limit: 50 })) as Page & { next_offset: number | null }
			expect(page.items).toHaveLength(50)
			expect(page.next_offset).toBeNull()
		})

		it('treats a missing offset as 0', async () => {
			mockFetchSuccess({ items: [1, 2, 3].map(route) })
			const page = await readPage({ limit: 2 })
			expect(page.items.map((i) => i.rank)).toEqual([1, 2])
		})

		it('returns an empty page and the true total when the offset is past the end', async () => {
			mockFetchSuccess({ items: Array.from({ length: 76 }, (_, i) => route(i + 1)) })
			const page = await readPage({ limit: 50, offset: 100 })
			expect(page.items).toEqual([])
			expect(page.total).toBe(76)
		})

		it('keeps a default-size page of cards with long text under the Live call cap', async () => {
			const long = (n: number) => ({
				...route(n),
				headline: 'h'.repeat(200),
				rationale: 'r'.repeat(300),
				object: { id: `obj-${n}`, title: 't'.repeat(80), type: 'bet', status: 'proposed' },
			})
			mockFetchSuccess({ items: Array.from({ length: 76 }, (_, i) => long(i + 1)) })
			const result = (await getHandler('list_for_you')({
				actor_id: person,
				limit: 10,
				offset: 10,
			})) as { content: Array<{ text: string }> }
			expect(result.content[0].text.length).toBeLessThan(20_000)
		})
	})

	describe('withdraw_decision_card handler', () => {
		it('posts the comment id and reason to the withdrawals route and returns its answer', async () => {
			mockFetchSuccess({ ok: true, comment_id: 4242, reason: 'Deadline passed' })

			const result = (await getHandler('withdraw_decision_card')({
				comment_id: 4242,
				reason: 'Deadline passed',
			})) as { content: Array<{ text: string }> }

			expect(fetch).toHaveBeenCalledWith(
				'http://localhost:3000/api/for-you/withdrawals',
				expect.objectContaining({
					method: 'POST',
					body: JSON.stringify({ comment_id: 4242, reason: 'Deadline passed' }),
				}),
			)
			expect(JSON.parse(result.content[0].text)).toEqual({
				ok: true,
				comment_id: 4242,
				reason: 'Deadline passed',
			})
		})
	})

	describe('reject_draft_from_chat handler', () => {
		const args = {
			object_id: '11111111-1111-4111-8111-111111111111',
			message_id: 42,
			reason: 'not_now',
		}

		it('posts the message id and reason to the chat-rejection route', async () => {
			mockFetchSuccess({ rejection_id: 1, already_rejected: false })

			const result = (await getHandler('reject_draft_from_chat')(args)) as {
				isError?: boolean
				content: Array<{ text: string }>
			}

			expect(fetch).toHaveBeenCalledWith(
				`http://localhost:3000/api/objects/${args.object_id}/chat-rejection`,
				expect.objectContaining({
					method: 'POST',
					body: JSON.stringify({ message_id: 42, reason: 'not_now' }),
				}),
			)
			expect(result.isError).toBeUndefined()
			expect(result.content[0].text).toMatch(/rejection/)
		})

		it('leaves the reason out when none is given', async () => {
			mockFetchSuccess({ rejection_id: 1, already_rejected: false })

			await getHandler('reject_draft_from_chat')({ object_id: args.object_id, message_id: 42 })

			expect(fetch).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({ body: JSON.stringify({ message_id: 42 }) }),
			)
		})

		it('hands a refusal back to the agent as a result', async () => {
			mockFetchError(
				403,
				JSON.stringify({ error: { message: 'You are not in the chat that message is in.' } }),
			)

			const result = (await getHandler('reject_draft_from_chat')(args)) as {
				isError?: boolean
				content: Array<{ text: string }>
			}

			expect(result.isError).toBe(true)
			expect(result.content[0].text).toMatch(/^Not logged\./)
		})
	})

	describe('list_actors directory: skill names and name filter', () => {
		type DirectoryResult = {
			isError?: boolean
			content?: Array<{ text: string }>
			structuredContent: {
				heroCard: {
					kind: string
					objects?: Array<Record<string, unknown>>
					object?: Record<string, unknown>
					totalCount?: number
				}
			}
		}

		function mockActorsApi(rows: unknown[], total = rows.length) {
			const calls: Array<{ url: string; init?: RequestInit }> = []
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const urlStr = String(url)
				if (urlStr.includes('/api/actors')) {
					calls.push({ url: urlStr, init })
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': String(total) }),
						json: () => Promise.resolve(rows),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})
			return calls
		}

		it('asks the workspace-scoped list for skill names and puts them on agent rows', async () => {
			const calls = mockActorsApi([
				{ id: 'a-1', type: 'agent', name: 'Architect', skills: ['alpha-skill', 'zebra-skill'] },
				{ id: 'a-2', type: 'agent', name: 'Bare' },
				{ id: 'a-3', type: 'human', name: 'Hannah' },
			])
			const result = (await getHandler('list_actors')({ workspace_id: 'ws-1' })) as DirectoryResult

			const sent = new URL(calls[0].url, 'http://x').searchParams
			expect(sent.get('include')).toBe('skills')
			const rows = result.structuredContent.heroCard.objects ?? []
			expect(rows[0]?.skills).toEqual(['alpha-skill', 'zebra-skill'])
			expect(rows[1]).not.toHaveProperty('skills')
			expect(rows[2]).not.toHaveProperty('skills')
		})

		it('sends no include or name filter on the cross-workspace listing', async () => {
			const calls = mockActorsApi([
				{ id: 'a-1', type: 'agent', name: 'Architect', skills: ['leaky-skill'] },
			])
			const result = (await getHandler('list_actors')({})) as DirectoryResult

			const sent = new URL(calls[0].url, 'http://x').searchParams
			expect(sent.has('include')).toBe(false)
			expect(sent.has('name')).toBe(false)
			expect(result.structuredContent.heroCard.object ?? {}).not.toHaveProperty('skills')
		})

		it('passes name and name_prefix through to the API', async () => {
			const exact = mockActorsApi([{ id: 'a-1', type: 'agent', name: 'CPO' }])
			await getHandler('list_actors')({ workspace_id: 'ws-1', name: 'CPO' })
			const exactParams = new URL(exact[0].url, 'http://x').searchParams
			expect(exactParams.get('name')).toBe('CPO')
			expect(exactParams.has('name_prefix')).toBe(false)

			vi.restoreAllMocks()
			const prefix = mockActorsApi([{ id: 'a-1', type: 'agent', name: 'CPO' }])
			await getHandler('list_actors')({ workspace_id: 'ws-1', name_prefix: 'CP' })
			const prefixParams = new URL(prefix[0].url, 'http://x').searchParams
			expect(prefixParams.get('name_prefix')).toBe('CP')
			expect(prefixParams.has('name')).toBe(false)
		})

		it('scopes a name lookup without workspace_id to the default workspace', async () => {
			const calls = mockActorsApi([{ id: 'a-1', type: 'agent', name: 'CPO' }])
			await getHandler('list_actors')({ name: 'CPO' })

			const headers = new Headers(calls[0].init?.headers)
			expect(headers.get('X-Workspace-Id')).toBe(config.defaultWorkspaceId)
			const sent = new URL(calls[0].url, 'http://x').searchParams
			expect(sent.get('name')).toBe('CPO')
			expect(sent.get('snapshot_at')).toBeTruthy()
		})

		it('returns a tool error when both name and name_prefix are passed', async () => {
			const calls = mockActorsApi([])
			const result = (await getHandler('list_actors')({
				workspace_id: 'ws-1',
				name: 'CPO',
				name_prefix: 'CP',
			})) as DirectoryResult

			expect(result.isError).toBe(true)
			expect(result.content?.[0]?.text).toBe('Pass name or name_prefix, not both')
			expect(calls).toHaveLength(0)
		})

		it('returns a tool error when a name filter has no workspace to scope to', async () => {
			createMcpServer({ ...config, defaultWorkspaceId: '' })
			const calls = mockActorsApi([])
			const result = (await getHandler('list_actors')({ name: 'CPO' })) as DirectoryResult

			expect(result.isError).toBe(true)
			expect(result.content?.[0]?.text).toBe('name and name_prefix need a workspace_id')
			expect(calls).toHaveLength(0)
		})

		it('returns an empty heroCard, not an error, when nothing matches', async () => {
			mockActorsApi([], 0)
			const result = (await getHandler('list_actors')({
				workspace_id: 'ws-1',
				name: 'Nobody',
			})) as DirectoryResult

			expect(result.isError).toBeUndefined()
			expect(result.structuredContent.heroCard.kind).toBe('empty')
		})

		it('returns a single heroCard for one exact match', async () => {
			mockActorsApi([{ id: 'a-1', type: 'agent', name: 'CPO', skills: ['product-sense'] }], 1)
			const result = (await getHandler('list_actors')({
				workspace_id: 'ws-1',
				name: 'CPO',
			})) as DirectoryResult

			expect(result.structuredContent.heroCard.kind).toBe('single')
			expect(result.structuredContent.heroCard.object?.skills).toEqual(['product-sense'])
		})

		it('returns every agent that shares an exact name, with the filtered total', async () => {
			mockActorsApi(
				[
					{ id: 'a-1', type: 'agent', name: 'CPO' },
					{ id: 'a-2', type: 'agent', name: 'cpo' },
				],
				2,
			)
			const result = (await getHandler('list_actors')({
				workspace_id: 'ws-1',
				name: 'cpo',
			})) as DirectoryResult

			expect(result.structuredContent.heroCard.objects).toHaveLength(2)
			expect(result.structuredContent.heroCard.totalCount).toBe(2)
		})

		it('keeps every row key inside the allowed set', async () => {
			mockActorsApi([
				{
					id: 'a-1',
					type: 'agent',
					name: 'Architect',
					role: 'member',
					description: 'Owns architecture.',
					skills: ['alpha-skill'],
					// Fields a full actor row carries that a directory row must not.
					system_prompt: 'secret instructions',
					tools: { mcpServers: { x: { url: 'https://example.invalid/?token=SECRET' } } },
				},
			])
			const result = (await getHandler('list_actors')({ workspace_id: 'ws-1' })) as DirectoryResult
			const allowed = new Set([
				'id',
				'type',
				'title',
				'status',
				'role',
				'description',
				'url',
				'skills',
				'connectedTriggers',
				'connectedLoops',
			])
			const row = result.structuredContent.heroCard.object ?? {}
			for (const key of Object.keys(row)) expect(allowed.has(key)).toBe(true)
			expect(JSON.stringify(result.structuredContent)).not.toContain('SECRET')
			expect(JSON.stringify(result.structuredContent)).not.toContain('secret instructions')
		})

		it('keeps a default 25-row page with skill names at or under 15,000 characters', async () => {
			// Shaped like the measured roster (mean description about 50 characters,
			// a row url) and deliberately fat on skills: 8 names of 28 characters.
			const agentId = '3d5d1d46-38a8-45ef-be58-6118dd8b944f'
			const workspaceId = 'e2877e32-2c11-489e-96c8-a76200908ed4'
			const rows = Array.from({ length: 25 }, (_, i) => ({
				id: agentId,
				type: 'agent',
				name: `Workspace Coach ${i}`,
				role: 'member',
				description: 'd'.repeat(50),
				skills: Array.from({ length: 8 }, (_, k) => `skill-${k}-`.padEnd(28, 'x')),
				// The suite's server has no web base URL, so the row carries its own url.
				url: `https://maskin.io/${workspaceId}/agents/${agentId}`,
			}))
			mockActorsApi(rows, 64)
			const result = (await getHandler('list_actors')({
				workspace_id: workspaceId,
			})) as DirectoryResult

			expect(result.structuredContent.heroCard.objects).toHaveLength(25)
			expect(JSON.stringify(result.structuredContent).length).toBeLessThanOrEqual(15_000)
		})
	})

	describe('setup block on create/update/get responses', () => {
		const setupOkJson = (data: unknown) =>
			({ ok: true, headers: new Headers(), json: () => Promise.resolve(data) }) as Response

		it('create_objects — response is bare, without a setup block', async () => {
			mockFetchSuccess({ nodes: [{ $id: 'b1', id: 'bet-1', type: 'bet' }], edges: [] })
			const handler = getHandler('create_objects')
			const result = (await handler({
				workspace_id: 'ws-default-123',
				nodes: [{ $id: 'b1', type: 'bet', status: 'opportunity' }],
				edges: [],
			})) as { content: Array<{ text: string }> }
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.setup).toBeUndefined()
		})

		it('update_objects — response includes a well-shaped setup block wrapping results', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const u = String(url)
				const method = (init as RequestInit | undefined)?.method
				if (u.includes('/api/objects/') && method === 'PATCH') {
					return setupOkJson({ id: 'obj-1', type: 'bet', title: 'Updated' })
				}
				if (u.endsWith('/api/workspaces')) {
					return setupOkJson([
						{ id: 'ws-default-123', settings: { llm_keys: { anthropic: 'sk-ant-test' } } },
					])
				}
				return setupOkJson([])
			})
			const handler = getHandler('update_objects')
			const result = (await handler({
				updates: [{ id: '11111111-1111-1111-1111-111111111111', title: 'Updated' }],
			})) as { content: Array<{ text: string }> }
			const parsed = JSON.parse(result.content[0].text)
			expect(Array.isArray(parsed.results)).toBe(true)
			expect(parsed.setup).toBeDefined()
			expect(Array.isArray(parsed.setup.next_steps)).toBe(true)
		})

		it('create_actor — response includes a setup block, replacing the old ad-hoc reminder fields', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const u = String(url)
				if (u.endsWith('/api/actors')) {
					return setupOkJson({ id: 'actor-1', type: 'agent', name: 'Bot' })
				}
				if (u.endsWith('/api/workspaces')) {
					return setupOkJson([{ id: 'ws-default-123', settings: {} }])
				}
				return setupOkJson({})
			})
			const handler = getHandler('create_actor')
			const result = (await handler({ type: 'agent', name: 'Bot' })) as {
				content: Array<{ text: string }>
			}
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.tools_reminder).toBeUndefined()
			expect(parsed.skills_reminder).toBeUndefined()
			expect(parsed.automation_reminder).toBeUndefined()
			expect(parsed.setup).toBeDefined()
			expect(Array.isArray(parsed.setup.checks)).toBe(true)
			const checkNames = parsed.setup.checks.map((c: { name: string }) => c.name)
			// No tools, no skills, no wiring, no system prompt — a brand-new agent
			// with none of these set should surface all four gaps.
			expect(checkNames).toContain('system_prompt_quality')
			expect(checkNames).toContain('skills_attached')
			expect(checkNames).toContain('mcp_configured')
			expect(checkNames).toContain('automation_wired')
		})

		it('create_actor — setup block reflects skills actually attached, at no extra API cost', async () => {
			const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const u = String(url)
				const method = (init as RequestInit | undefined)?.method
				if (u.endsWith('/api/actors')) {
					return setupOkJson({ id: 'actor-1', type: 'agent', name: 'Bot' })
				}
				if (u.endsWith('/api/actors/actor-1/workspace-skills/batch') && method === 'POST') {
					return setupOkJson([{ success: true, skill: { id: 'skill-1', name: 'Test Skill' } }])
				}
				return setupOkJson({})
			})
			const handler = getHandler('create_actor')
			const result = (await handler({
				type: 'agent',
				name: 'Bot',
				workspace_id: 'ws-default-123',
				attach_skill_ids: ['skill-1'],
			})) as { content: Array<{ text: string }> }
			const parsed = JSON.parse(result.content[0].text)
			// One skill attached (not zero, not two+) → still warns "only one".
			expect(parsed.setup.checks.some((c: { name: string }) => c.name === 'skills_attached')).toBe(
				true,
			)
			// skillCount is known from the attach call itself — no dedicated
			// workspace-skills GET is issued to compute the setup block.
			const skillCountFetch = fetchSpy.mock.calls.find(([u]) =>
				String(u).endsWith('/api/actors/actor-1/workspace-skills'),
			)
			expect(skillCountFetch).toBeUndefined()
		})

		it('update_actor — response includes a setup block', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const u = String(url)
				if (u.includes('/api/actors/')) {
					return setupOkJson({ id: 'actor-1', type: 'agent', name: 'Renamed' })
				}
				if (u.endsWith('/api/workspaces')) {
					return setupOkJson([{ id: 'ws-default-123', settings: {} }])
				}
				return setupOkJson([])
			})
			const handler = getHandler('update_actor')
			const result = (await handler({
				id: '550e8400-e29b-41d4-a716-446655440000',
				name: 'Renamed',
			})) as { content: Array<{ text: string }> }
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.setup).toBeDefined()
			expect(Array.isArray(parsed.setup.checks)).toBe(true)
		})

		it('create_loop — response includes a setup block', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const u = String(url)
				const method = (init as RequestInit | undefined)?.method
				if (u.includes('/api/actors?ids=')) {
					return setupOkJson([{ id: 'agent-1', type: 'agent', agentState: 'idle' }])
				}
				if (u.endsWith('/api/graph')) {
					return setupOkJson({
						nodes: [{ $id: 'loop', id: 'loop-1', workspaceId: 'ws-default-123', type: 'loop' }],
						edges: [],
					})
				}
				if (u.endsWith('/api/workspaces')) {
					return setupOkJson([{ id: 'ws-default-123', settings: {} }])
				}
				if (u.endsWith('/api/integrations')) return setupOkJson([])
				if (u.endsWith('/api/triggers') && (method === 'GET' || method === undefined)) {
					return setupOkJson([])
				}
				return setupOkJson({})
			})
			const handler = getHandler('create_loop')
			const result = (await handler({
				name: 'Test loop',
				driver_id: 'agent-1',
				steps: [],
				trigger_ids: [],
				object_ids: [],
			})) as { content: Array<{ text: string }> }
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.setup).toBeDefined()
			expect(Array.isArray(parsed.setup.checks)).toBe(true)
			// Zero steps and zero members on a brand-new loop → both must surface.
			expect(
				parsed.setup.checks.some((c: { name: string }) => c.name === 'steps_have_agents'),
			).toBe(true)
			expect(parsed.setup.checks.some((c: { name: string }) => c.name === 'has_members')).toBe(true)
		})

		it('update_loop — response includes a setup block', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				const u = String(url)
				const method = (init as RequestInit | undefined)?.method
				if (u.endsWith('/api/objects/loop-1') && method === 'GET') {
					return setupOkJson({
						id: 'loop-1',
						type: 'loop',
						workspaceId: 'ws-default-123',
						metadata: { trigger_ids: [] },
					})
				}
				if (u.endsWith('/api/objects/loop-1') && method === 'PATCH') {
					return setupOkJson({
						id: 'loop-1',
						type: 'loop',
						workspaceId: 'ws-default-123',
						title: 'Renamed',
					})
				}
				if (u.endsWith('/api/workspaces')) {
					return setupOkJson([{ id: 'ws-default-123', settings: {} }])
				}
				if (u.endsWith('/api/integrations')) return setupOkJson([])
				if (u.endsWith('/api/triggers') && (method === 'GET' || method === undefined)) {
					return setupOkJson([])
				}
				return setupOkJson({})
			})
			const handler = getHandler('update_loop')
			const result = (await handler({ id: 'loop-1', name: 'Renamed' })) as {
				content: Array<{ text: string }>
			}
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.setup).toBeDefined()
			expect(Array.isArray(parsed.setup.checks)).toBe(true)
		})

		it('create_actor — setup block unaffected by an unrelated workspace fetch failure', async () => {
			// create_actor's setup block needs zero extra fetches (skillCount is
			// known synchronously, wiredToAutomation is hardcoded `false`), so an
			// unrelated /api/workspaces 500 — e.g. from some other concurrent call —
			// must not degrade it to `unknown`.
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const u = String(url)
				if (u.endsWith('/api/actors')) {
					return setupOkJson({ id: 'actor-1', type: 'agent', name: 'Bot' })
				}
				if (u.endsWith('/api/workspaces')) {
					return {
						ok: false,
						status: 500,
						headers: new Headers(),
						text: () => Promise.resolve('boom'),
					} as Response
				}
				return setupOkJson({})
			})
			const handler = getHandler('create_actor')
			const result = (await handler({ type: 'agent', name: 'Bot' })) as {
				content: Array<{ text: string }>
			}
			const parsed = JSON.parse(result.content[0].text)
			// Primary response still contains the created actor.
			expect(parsed.id).toBe('actor-1')
			expect(parsed.setup).toBeDefined()
			expect(parsed.setup.checks.every((c: { status: string }) => c.status !== 'unknown')).toBe(
				true,
			)
		})

		it('create_actor — setup block is present but empty for humans, since checkActor has nothing to say', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const u = String(url)
				if (u.endsWith('/api/actors')) {
					return setupOkJson({ id: 'human-1', type: 'human', name: 'Alice' })
				}
				return setupOkJson({})
			})
			const handler = getHandler('create_actor')
			const result = (await handler({ type: 'human', name: 'Alice' })) as {
				content: Array<{ text: string }>
			}
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.setup).toBeDefined()
			expect(parsed.setup.checks).toEqual([])
			expect(parsed.setup.prose).toBe('')
		})

		it('get_actor — response includes a setup block for agents', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const u = String(url)
				if (u.includes('/api/actors/agent-1')) {
					return setupOkJson({
						id: 'agent-1',
						type: 'agent',
						name: 'Bot',
						system_prompt: 'short',
						tools: { mcpServers: { maskin: {} } },
						skills: [],
					})
				}
				return setupOkJson([])
			})
			const handler = getHandler('get_actor')
			const result = (await handler({ id: 'agent-1' })) as { content: Array<{ text: string }> }
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.setup).toBeDefined()
			expect(Array.isArray(parsed.setup.checks)).toBe(true)
			expect(
				parsed.setup.checks.some((c: { name: string }) => c.name === 'system_prompt_quality'),
			).toBe(true)
			expect(parsed.setup.checks.some((c: { name: string }) => c.name === 'mcp_configured')).toBe(
				true,
			)
			// No triggers/loops target this actor in the mocked workspace → warn.
			expect(parsed.setup.checks.some((c: { name: string }) => c.name === 'automation_wired')).toBe(
				true,
			)
		})

		it('get_actor — omits the automation_wired warning when a trigger already targets the agent', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const u = String(url)
				if (u.includes('/api/actors/agent-1')) {
					return setupOkJson({
						id: 'agent-1',
						type: 'agent',
						name: 'Bot',
						system_prompt: 'x'.repeat(200),
						tools: { mcpServers: { maskin: {}, slack: {} } },
						skills: [{ id: 'skill-1' }, { id: 'skill-2' }],
					})
				}
				if (u.endsWith('/api/triggers')) {
					return setupOkJson([{ id: 'trig-1', name: 'Follow up', targetActorId: 'agent-1' }])
				}
				return setupOkJson([])
			})
			const handler = getHandler('get_actor')
			const result = (await handler({ id: 'agent-1' })) as { content: Array<{ text: string }> }
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.setup.checks.some((c: { name: string }) => c.name === 'automation_wired')).toBe(
				false,
			)
		})

		it('get_actor — stays bare for human actors', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const u = String(url)
				if (u.includes('/api/actors/human-1')) {
					return setupOkJson({ id: 'human-1', type: 'human', name: 'Alice' })
				}
				return setupOkJson([])
			})
			const handler = getHandler('get_actor')
			const result = (await handler({ id: 'human-1' })) as { content: Array<{ text: string }> }
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.setup).toBeUndefined()
		})

		it('get_loop — response includes a setup block', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const u = String(url)
				if (u.includes('/api/loops?id=loop-1')) {
					return setupOkJson({
						loops: [
							{
								id: 'loop-1',
								workspaceId: 'ws-default-123',
								name: 'Test loop',
								entryCondition: null,
								closeCondition: null,
								triggerIds: [],
								inProgressCount: 0,
								closedCount: 0,
							},
						],
					})
				}
				return setupOkJson([])
			})
			const handler = getHandler('get_loop')
			const result = (await handler({ id: 'loop-1' })) as { content: Array<{ text: string }> }
			const parsed = JSON.parse(result.content[0].text)
			expect(parsed.setup).toBeDefined()
			expect(Array.isArray(parsed.setup.checks)).toBe(true)
			expect(parsed.setup.checks.some((c: { name: string }) => c.name === 'conditions_set')).toBe(
				true,
			)
		})
	})
})

describe('url field injection', () => {
	const testUuid = '550e8400-e29b-41d4-a716-446655440000'

	let urlHandlers: Map<string, (args: Record<string, unknown>) => Promise<unknown>>

	const configWithUrl = {
		...config,
		webAppBaseUrl: 'https://maskin.example.com',
	}

	function getUrlHandler(name: string) {
		const handler = urlHandlers.get(name)
		if (!handler) throw new Error(`Handler ${name} not registered`)
		return handler
	}

	beforeEach(() => {
		vi.mocked(McpServer).mockImplementation(() => ({ registerResource: vi.fn(), connect: vi.fn() }))
		vi.mocked(registerAppTool).mockReset()
		vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
			urlHandlers.set(
				name as string,
				handler as (args: Record<string, unknown>) => Promise<unknown>,
			)
		})
		urlHandlers = new Map()
		createMcpServer(configWithUrl)
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	it('omits url when webAppBaseUrl is not configured', async () => {
		const noUrlHandlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()
		vi.mocked(registerAppTool).mockReset()
		vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
			noUrlHandlers.set(
				name as string,
				handler as (args: Record<string, unknown>) => Promise<unknown>,
			)
		})
		createMcpServer(config)

		vi.spyOn(globalThis, 'fetch').mockResolvedValue({
			ok: true,
			headers: new Headers(),
			json: () => Promise.resolve([{ id: 'obj-1', type: 'bet' }]),
		} as Response)

		const handler = noUrlHandlers.get('list_objects')
		if (!handler) throw new Error('list_objects handler not registered')
		const result = (await handler({})) as { content: Array<{ text: string }> }
		const parsed = JSON.parse(result.content[0].text).objects as Array<Record<string, unknown>>
		expect(parsed[0].url).toBeUndefined()
	})

	it('normalizes trailing slash in webAppBaseUrl', async () => {
		const trailingHandlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()
		vi.mocked(registerAppTool).mockReset()
		vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
			trailingHandlers.set(
				name as string,
				handler as (args: Record<string, unknown>) => Promise<unknown>,
			)
		})
		createMcpServer({ ...config, webAppBaseUrl: 'https://maskin.example.com/' })

		vi.spyOn(globalThis, 'fetch').mockResolvedValue({
			ok: true,
			headers: new Headers(),
			json: () => Promise.resolve([{ id: 'obj-1', type: 'bet' }]),
		} as Response)

		const handler = trailingHandlers.get('list_objects')
		if (!handler) throw new Error('list_objects handler not registered')
		const result = (await handler({})) as { content: Array<{ text: string }> }
		const parsed = JSON.parse(result.content[0].text).objects as Array<{ url: string }>
		expect(parsed[0].url).toBe('https://maskin.example.com/ws-default-123/objects/obj-1')
	})

	describe('object url', () => {
		it('list_objects — content and structuredContent.objects include url', async () => {
			vi.spyOn(globalThis, 'fetch').mockResolvedValue({
				ok: true,
				headers: new Headers(),
				json: () => Promise.resolve([{ id: 'obj-1', type: 'bet' }]),
			} as Response)

			const handler = getUrlHandler('list_objects')
			const result = (await handler({})) as {
				content: Array<{ text: string }>
				structuredContent: { objects: Array<{ id: string; url?: string }> }
			}

			const parsed = JSON.parse(result.content[0].text).objects as Array<{
				id: string
				url: string
			}>
			expect(parsed[0].url).toBe('https://maskin.example.com/ws-default-123/objects/obj-1')
			expect(result.structuredContent.objects[0].url).toBe(
				'https://maskin.example.com/ws-default-123/objects/obj-1',
			)
		})

		it('get_objects — url added inside result.object in content and structuredContent', async () => {
			vi.spyOn(globalThis, 'fetch').mockResolvedValue({
				ok: true,
				headers: new Headers(),
				json: () =>
					Promise.resolve({
						object: { id: 'obj-2', type: 'insight', title: 'Test' },
						relationships: [],
						connected_objects: [],
					}),
			} as Response)

			const handler = getUrlHandler('get_objects')
			const result = (await handler({ ids: ['obj-2'] })) as {
				content: Array<{ text: string }>
				structuredContent: { objects: Array<{ object: { id: string; url?: string } }> }
			}

			const text = JSON.parse(result.content[0].text) as Array<{
				success: boolean
				result: { object: { id: string; url: string } }
			}>
			expect(text[0].result.object.url).toBe(
				'https://maskin.example.com/ws-default-123/objects/obj-2',
			)
			expect(result.structuredContent.objects[0].object.url).toBe(
				'https://maskin.example.com/ws-default-123/objects/obj-2',
			)
		})

		it('create_objects — url added to each graph node', async () => {
			vi.spyOn(globalThis, 'fetch').mockResolvedValue({
				ok: true,
				headers: new Headers(),
				json: () =>
					Promise.resolve({
						nodes: [{ $id: 'bet-1', id: 'obj-3', type: 'bet' }],
						edges: [],
					}),
			} as Response)

			const handler = getUrlHandler('create_objects')
			const result = (await handler({
				workspace_id: 'ws-default-123',
				nodes: [{ $id: 'bet-1', type: 'bet', status: 'active' }],
				edges: [],
			})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text) as {
				nodes: Array<{ id: string; url: string }>
			}
			expect(parsed.nodes[0].url).toBe('https://maskin.example.com/ws-default-123/objects/obj-3')
		})

		it('update_objects — url added to patched object result', async () => {
			const objectId = '11111111-1111-1111-1111-111111111111'
			vi.spyOn(globalThis, 'fetch').mockResolvedValue({
				ok: true,
				headers: new Headers(),
				json: () => Promise.resolve({ id: objectId, type: 'task', title: 'Updated' }),
			} as Response)

			const handler = getUrlHandler('update_objects')
			const result = (await handler({
				updates: [{ id: objectId, title: 'Updated' }],
			})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text) as {
				results: Array<{ type: string; success: boolean; result: { url: string } }>
			}
			const objectEntry = parsed.results.find((e) => e.type === 'object' && e.success)
			expect(objectEntry?.result.url).toBe(
				`https://maskin.example.com/ws-default-123/objects/${objectId}`,
			)
		})
	})

	describe('actor url', () => {
		it('keeps a default 25-row page of slim rows at or under 15,000 characters', async () => {
			// Fixture shaped like the measured roster (mean slim row about 304
			// characters with its url): real-length names, 80-char descriptions, a
			// row url. Every actor also has triggers wired up, which the default
			// must not pay for.
			const rows = Array.from({ length: 25 }, (_, i) => ({
				id: `6b0a5c1e-0000-4000-8000-${String(i).padStart(12, '0')}`,
				type: 'agent',
				name: `Specialist Agent Number ${String(i).padStart(2, '0')}`,
				role: 'member',
				description: 'x'.repeat(80),
				createdAt: new Date(2026, 0, 1, 0, 0, 100 - i).toISOString(),
			}))
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/actors')) {
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': '62' }),
						json: () => Promise.resolve([...rows, { ...rows[0], id: 'sentinel-row' }]),
					} as Response
				}
				if (urlStr.includes('/api/triggers')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve(
								rows.flatMap((r) =>
									Array.from({ length: 3 }, (_, k) => ({
										id: `t-${r.id}-${k}`,
										name: `A trigger name of typical length ${k}`,
										targetActorId: r.id,
									})),
								),
							),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve({ loops: [] }) } as Response
			})
			const result = (await getUrlHandler('list_actors')({ workspace_id: 'ws-1' })) as {
				structuredContent: { heroCard: { objects?: unknown[]; totalCount?: number } }
			}
			expect(result.structuredContent.heroCard.objects).toHaveLength(25)
			expect(JSON.stringify(result.structuredContent).length).toBeLessThanOrEqual(15_000)
		})

		it('create_actor — url added to result', async () => {
			vi.spyOn(globalThis, 'fetch').mockResolvedValue({
				ok: true,
				headers: new Headers(),
				json: () => Promise.resolve({ id: 'actor-1', type: 'agent', name: 'Bot' }),
			} as Response)

			const handler = getUrlHandler('create_actor')
			const result = (await handler({ type: 'agent', name: 'Bot' })) as {
				content: Array<{ text: string }>
			}

			const parsed = JSON.parse(result.content[0].text) as { id: string; url: string }
			expect(parsed.url).toBe('https://maskin.example.com/ws-default-123/agents/actor-1')
		})

		it('get_actor — url added to result', async () => {
			vi.spyOn(globalThis, 'fetch').mockResolvedValue({
				ok: true,
				headers: new Headers(),
				json: () => Promise.resolve({ id: testUuid, type: 'human', name: 'Alice' }),
			} as Response)

			const handler = getUrlHandler('get_actor')
			const result = (await handler({ id: testUuid })) as {
				content: Array<{ text: string }>
			}

			const parsed = JSON.parse(result.content[0].text) as { id: string; url: string }
			expect(parsed.url).toBe(`https://maskin.example.com/ws-default-123/agents/${testUuid}`)
		})

		it('list_actors — url added to each actor in structuredContent', async () => {
			vi.spyOn(globalThis, 'fetch').mockResolvedValue({
				ok: true,
				headers: new Headers(),
				json: () => Promise.resolve([{ id: 'actor-2', type: 'agent', name: 'Worker' }]),
			} as Response)

			const handler = getUrlHandler('list_actors')
			const result = (await handler({})) as {
				structuredContent: { heroCard: { kind: string; object?: { url?: string } } }
			}

			expect(result.structuredContent.heroCard.object?.url).toBe(
				'https://maskin.example.com/ws-default-123/agents/actor-2',
			)
		})

		it('list_actors — connectedTriggers/connectedLoops (include=triggers,loops) carry deep links when webAppBaseUrl is configured', async () => {
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
				const urlStr = url as string
				if (urlStr.includes('/api/actors')) {
					return {
						ok: true,
						headers: new Headers({ 'X-Total-Count': '1' }),
						json: () => Promise.resolve([{ id: 'actor-2', type: 'agent', name: 'Worker' }]),
					} as Response
				}
				if (urlStr.includes('/api/triggers')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve([{ id: 'trig-1', name: 'On new bet', targetActorId: 'actor-2' }]),
					} as Response
				}
				if (urlStr.includes('/api/loops')) {
					return {
						ok: true,
						json: () =>
							Promise.resolve({
								loops: [{ id: 'loop-1', name: 'Architecture review', agentIds: ['actor-2'] }],
							}),
					} as Response
				}
				return { ok: true, json: () => Promise.resolve([]) } as Response
			})

			const handler = getUrlHandler('list_actors')
			const result = (await handler({ workspace_id: 'ws-1', include: 'triggers,loops' })) as {
				structuredContent: {
					heroCard: {
						object?: {
							connectedTriggers?: Array<{ name: string; url?: string }>
							connectedLoops?: Array<{ name: string; url?: string }>
						}
					}
				}
			}

			expect(result.structuredContent.heroCard.object?.connectedTriggers).toEqual([
				{ name: 'On new bet', url: 'https://maskin.example.com/ws-1/triggers/trig-1' },
			])
			expect(result.structuredContent.heroCard.object?.connectedLoops).toEqual([
				{ name: 'Architecture review', url: 'https://maskin.example.com/ws-1/loops/loop-1' },
			])
		})
	})

	describe('trigger url', () => {
		it('create_trigger — url added to result', async () => {
			vi.spyOn(globalThis, 'fetch').mockResolvedValue({
				ok: true,
				headers: new Headers(),
				json: () => Promise.resolve({ id: 'trig-1', name: 'Daily', workspaceId: 'ws-default-123' }),
			} as Response)

			const handler = getUrlHandler('create_trigger')
			const result = (await handler({
				name: 'Daily',
				type: 'cron',
				config: { expression: '0 0 * * *' },
				action_prompt: 'Check',
				target_actor_id: testUuid,
			})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text) as {
				trigger: { id: string; url: string }
				warnings: unknown[]
			}
			expect(parsed.trigger.url).toBe('https://maskin.example.com/ws-default-123/triggers/trig-1')
			expect(Array.isArray(parsed.warnings)).toBe(true)
		})

		it('list_triggers — url added to each trigger in content', async () => {
			vi.spyOn(globalThis, 'fetch').mockResolvedValue({
				ok: true,
				headers: new Headers(),
				json: () =>
					Promise.resolve([{ id: 'trig-2', name: 'Weekly', workspaceId: 'ws-default-123' }]),
			} as Response)

			const handler = getUrlHandler('list_triggers')
			const result = (await handler({})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text) as {
				triggers: Array<{ id: string; url: string }>
			}
			expect(parsed.triggers[0].url).toBe(
				'https://maskin.example.com/ws-default-123/triggers/trig-2',
			)
		})
	})

	describe('session url', () => {
		// create_sub_chat returns at once, so the url is on the session itself.
		const startSubChat = async (session: Record<string, unknown>) => {
			vi.spyOn(globalThis, 'fetch').mockResolvedValue({
				ok: true,
				headers: new Headers(),
				json: () => Promise.resolve({ ...session, status: 'pending' }),
			} as Response)

			const result = (await getUrlHandler('create_sub_chat')({
				actor_id: testUuid,
				action_prompt: 'Fix bugs',
			})) as { content: Array<{ text: string }> }
			return JSON.parse(result.content[0].text) as { id: string; url: string }
		}

		it('create_sub_chat — url links to the chat route for the session', async () => {
			const parsed = await startSubChat({ id: 'sess-1', actorId: 'actor-9' })
			expect(parsed.url).toBe('https://maskin.example.com/ws-default-123/sessions/sess-1')
		})

		it('create_sub_chat — url does not need an actorId', async () => {
			const parsed = await startSubChat({ id: 'sess-2' })
			expect(parsed.url).toBe('https://maskin.example.com/ws-default-123/sessions/sess-2')
		})

		it('list_sessions — url added to each session', async () => {
			vi.spyOn(globalThis, 'fetch')
				.mockResolvedValueOnce({
					ok: true,
					headers: new Headers(),
					json: () => Promise.resolve([{ id: 'sess-3', actorId: 'actor-8', status: 'running' }]),
				} as Response)
				.mockResolvedValue({
					ok: true,
					headers: new Headers(),
					json: () => Promise.resolve([]),
				} as Response)

			const handler = getUrlHandler('list_sessions')
			const result = (await handler({})) as { content: Array<{ text: string }> }

			const parsed = JSON.parse(result.content[0].text) as Array<{ id: string; url: string }>
			expect(parsed[0].url).toBe('https://maskin.example.com/ws-default-123/sessions/sess-3')
		})
	})
})

// The caller's session id has to reach POST /api/sessions so a helper can be
// linked to its sender. On stdio the container's SESSION_ID env is the caller's;
// over HTTP the server runs inside apps/dev, so routes/mcp.ts hands the id in via
// config.maskinSessionId and it must win over the host process env.
describe('X-Maskin-Session-Id source', () => {
	const callerSession = '2297f7f3-dd73-43cf-afbe-3aabd0711265'
	const hostSession = '11111111-1111-4111-8111-111111111111'
	let handlers: Map<string, (args: Record<string, unknown>) => Promise<unknown>>

	function build(extra: Record<string, unknown>) {
		handlers = new Map()
		vi.mocked(McpServer).mockImplementation(() => ({ registerResource: vi.fn(), connect: vi.fn() }))
		vi.mocked(registerAppTool).mockReset()
		vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
			handlers.set(name as string, handler as (args: Record<string, unknown>) => Promise<unknown>)
		})
		createMcpServer({ ...config, ...extra })
	}

	async function createSessionHeaders(): Promise<Record<string, string>> {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue({
			ok: true,
			headers: new Headers(),
			json: () => Promise.resolve({ id: 'sess-1', actorId: 'actor-1', status: 'pending' }),
		} as Response)
		const handler = handlers.get('create_sub_chat')
		if (!handler) throw new Error('create_sub_chat handler not registered')
		await handler({ actor_id: '550e8400-e29b-41d4-a716-446655440000', action_prompt: 'help' })
		const call = vi.mocked(fetch).mock.calls.find((c) => String(c[0]).endsWith('/api/sessions'))
		return (call?.[1] as RequestInit).headers as Record<string, string>
	}

	afterEach(() => {
		vi.unstubAllEnvs()
		vi.restoreAllMocks()
	})

	it('sends config.maskinSessionId, ahead of the host process SESSION_ID', async () => {
		vi.stubEnv('SESSION_ID', hostSession)
		build({ maskinSessionId: callerSession })
		expect((await createSessionHeaders())['X-Maskin-Session-Id']).toBe(callerSession)
	})

	it('falls back to SESSION_ID on stdio, where no override is supplied', async () => {
		vi.stubEnv('SESSION_ID', hostSession)
		build({})
		expect((await createSessionHeaders())['X-Maskin-Session-Id']).toBe(hostSession)
	})

	it('sends no header when neither is set', async () => {
		vi.stubEnv('SESSION_ID', '')
		build({})
		expect((await createSessionHeaders())['X-Maskin-Session-Id']).toBeUndefined()
	})

	// post_conversation_message stamps the same id into the request body, for
	// messages.session_id (cost and token drill-down).
	async function postMessageBody(): Promise<Record<string, unknown>> {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue({
			ok: true,
			headers: new Headers(),
			json: () => Promise.resolve({ id: 'msg-1' }),
		} as Response)
		const handler = handlers.get('post_conversation_message')
		if (!handler) throw new Error('post_conversation_message handler not registered')
		await handler({
			conversation_id: '3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
			content: 'hello',
		})
		const call = vi.mocked(fetch).mock.calls.find((c) => String(c[0]).endsWith('/messages'))
		return JSON.parse((call?.[1] as RequestInit).body as string)
	}

	it('post_conversation_message stamps config.maskinSessionId, ahead of the host SESSION_ID', async () => {
		vi.stubEnv('SESSION_ID', hostSession)
		build({ maskinSessionId: callerSession })
		expect((await postMessageBody()).session_id).toBe(callerSession)
	})

	it('post_conversation_message falls back to SESSION_ID on stdio', async () => {
		vi.stubEnv('SESSION_ID', hostSession)
		build({})
		expect((await postMessageBody()).session_id).toBe(hostSession)
	})

	// Threads: the handlers bypass the SDK's zod layer, so the schema assertion is
	// what proves a real client's `thread_root_id` is not stripped before it gets here.
	it('post_conversation_message accepts thread_root_id and also_in_channel in its schema', () => {
		const parsed = tools.post_conversation_message.inputSchema.parse({
			conversation_id: '3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
			content: 'in the thread',
			thread_root_id: 42,
			also_in_channel: true,
		})
		expect(parsed.thread_root_id).toBe(42)
		expect(parsed.also_in_channel).toBe(true)
	})

	it('post_conversation_message sends thread_root_id and also_in_channel to the API', async () => {
		build({})
		vi.spyOn(globalThis, 'fetch').mockResolvedValue({
			ok: true,
			headers: new Headers(),
			json: () => Promise.resolve({ id: 'msg-1' }),
		} as Response)
		const handler = handlers.get('post_conversation_message')
		if (!handler) throw new Error('post_conversation_message handler not registered')
		await handler({
			conversation_id: '3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
			content: 'in the thread',
			thread_root_id: 42,
			also_in_channel: true,
		})
		const call = vi.mocked(fetch).mock.calls.find((c) => String(c[0]).endsWith('/messages'))
		const sent = JSON.parse((call?.[1] as RequestInit).body as string)
		expect(sent.thread_root_id).toBe(42)
		expect(sent.also_in_channel).toBe(true)
	})

	// The opt-out from the server-side thread default: the schema must keep it and the handler must send it.
	it('post_conversation_message accepts top_level in its schema and sends it to the API', async () => {
		const input = {
			conversation_id: '3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
			content: 'for the whole chat',
			top_level: true,
		}
		expect(tools.post_conversation_message.inputSchema.parse(input).top_level).toBe(true)

		build({})
		vi.spyOn(globalThis, 'fetch').mockResolvedValue({
			ok: true,
			headers: new Headers(),
			json: () => Promise.resolve({ id: 'msg-1' }),
		} as Response)
		const handler = handlers.get('post_conversation_message')
		if (!handler) throw new Error('post_conversation_message handler not registered')
		await handler(input)
		const call = vi.mocked(fetch).mock.calls.find((c) => String(c[0]).endsWith('/messages'))
		const sent = JSON.parse((call?.[1] as RequestInit).body as string)
		expect(sent.top_level).toBe(true)
		expect(sent.thread_root_id).toBeUndefined()
	})

	it('list_conversation_messages passes thread_root_id as a query param', async () => {
		build({})
		vi.spyOn(globalThis, 'fetch').mockResolvedValue({
			ok: true,
			headers: new Headers(),
			json: () => Promise.resolve([]),
		} as Response)
		const handler = handlers.get('list_conversation_messages')
		if (!handler) throw new Error('list_conversation_messages handler not registered')
		await handler({
			conversation_id: '3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
			thread_root_id: 42,
			limit: 50,
		})
		const url = new URL(String(vi.mocked(fetch).mock.calls[0]?.[0]))
		expect(url.searchParams.get('thread_root_id')).toBe('42')
		expect(
			tools.list_conversation_messages.inputSchema.parse({
				conversation_id: '3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
				thread_root_id: 42,
			}).thread_root_id,
		).toBe(42)
	})

	// POST /api/actors reads this header to find the person behind the creating
	// session, so the new agent can introduce itself to them.
	async function createActorHeaders(): Promise<Record<string, string>> {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue({
			ok: true,
			headers: new Headers(),
			json: () => Promise.resolve({ id: 'actor-new' }),
		} as Response)
		const handler = handlers.get('create_actor')
		if (!handler) throw new Error('create_actor handler not registered')
		await handler({
			type: 'agent',
			name: 'Bot',
			workspace_id: 'ws-default-123',
			description: 'Helper',
		})
		const call = vi
			.mocked(fetch)
			.mock.calls.find(
				(c) => String(c[0]).endsWith('/api/actors') && (c[1] as RequestInit).method === 'POST',
			)
		return (call?.[1] as RequestInit).headers as Record<string, string>
	}

	it('create_actor for an agent sends config.maskinSessionId on the POST /api/actors call', async () => {
		vi.stubEnv('SESSION_ID', hostSession)
		build({ maskinSessionId: callerSession })
		expect((await createActorHeaders())['X-Maskin-Session-Id']).toBe(callerSession)
	})

	it('post_conversation_message resolves mention_names to metadata.mentions and reports misses', async () => {
		build({})
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			const isPost = String(input).endsWith('/messages')
			return {
				ok: true,
				headers: new Headers(),
				json: () =>
					Promise.resolve(
						isPost
							? { id: 'msg-1' }
							: { participants: [{ actorId: 'actor-strategist', actorName: 'Strategist' }] },
					),
			} as Response
		})
		const handler = handlers.get('post_conversation_message')
		if (!handler) throw new Error('post_conversation_message handler not registered')
		const result = await handler({
			conversation_id: '3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
			content: 'over to you',
			mention_names: ['Strategist', 'Nobody'],
		})
		const post = vi.mocked(fetch).mock.calls.find((c) => String(c[0]).endsWith('/messages'))
		const sent = JSON.parse((post?.[1] as RequestInit).body as string)
		expect(sent.metadata.mentions).toEqual(['actor-strategist'])
		expect(sent.mention_names).toBeUndefined()
		const text = (result as { content: Array<{ text: string }> }).content[0]?.text ?? ''
		expect(JSON.parse(text).unresolved_mentions).toEqual([
			{ name: 'Nobody', reason: 'not_in_conversation' },
		])
	})

	it('post_conversation_message rejects a card key with an error naming the tool that shows it', async () => {
		build({})
		const fetchSpy = vi.spyOn(globalThis, 'fetch')
		const handler = handlers.get('post_conversation_message')
		if (!handler) throw new Error('post_conversation_message handler not registered')
		await expect(
			handler({
				conversation_id: '3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
				content: 'Here is your LinkedIn connect card',
				metadata: {
					integration_connect: { provider: 'linkedin', session_id: callerSession },
					needed_tools: [{ provider: 'linkedin' }],
				},
			}),
		).rejects.toThrow(/cannot render cards.*integration_connect: call connect_integration/)
		expect(fetchSpy).not.toHaveBeenCalled()
	})
})
