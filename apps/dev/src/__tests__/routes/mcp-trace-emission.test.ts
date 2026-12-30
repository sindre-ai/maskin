import { Hono } from 'hono'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Same harness shape as mcp-misfire-emission.test.ts: stub the MCP SDK so the
// route's response-sniffer sees a JSON-RPC body we control, then assert on the
// trace events emitted from the captured bytes.
const { mockHandleRequest, MockTransport, mockCreateMcpServer } = vi.hoisted(() => {
	const mockConnect = vi.fn().mockResolvedValue(undefined)
	const mockHandleRequest = vi.fn()
	const MockTransport = vi.fn().mockImplementation(() => ({ handleRequest: mockHandleRequest }))
	const mockCreateMcpServer = vi.fn().mockReturnValue({ connect: mockConnect })
	return { mockConnect, mockHandleRequest, MockTransport, mockCreateMcpServer }
})

vi.mock('@maskin/mcp', () => ({
	createMcpServer: mockCreateMcpServer,
	READ_TOOL_NAMES: new Set<string>(),
	isToolGroupsEnabled: () => false,
	readGrantedToolGroups: () => undefined,
}))
vi.mock('@modelcontextprotocol/sdk/server/streamableHttp.js', () => ({
	StreamableHTTPServerTransport: MockTransport,
}))

const captureMcpToolCall = vi.fn().mockResolvedValue(undefined)
vi.mock('../../lib/analytics/mcp-tool-calls', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../lib/analytics/mcp-tool-calls')>()
	return { ...actual, captureMcpToolCall }
})

const recordMcpMisfire = vi.fn().mockResolvedValue(undefined)
vi.mock('../../lib/analytics/mcp-misfire', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../lib/analytics/mcp-misfire')>()
	return { ...actual, recordMcpMisfire }
})

const validateApiKey = vi.fn().mockResolvedValue({ actorId: 'actor-42', type: 'agent' })
vi.mock('@maskin/auth', () => ({
	validateApiKey,
	generateApiKey: vi.fn(),
	hashPassword: vi.fn(),
	verifyPassword: vi.fn(),
	authMiddleware: vi.fn(),
}))

const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const MASKIN_SESSION_ID = '33333333-3333-4333-8333-333333333333'

function createEnv() {
	const mockNodeRes = {
		writeHead: vi.fn(),
		write: vi.fn(),
		end: vi.fn(),
		headersSent: false,
		setHeader: vi.fn(),
	}
	const mockNodeReq = { url: '/mcp', method: 'POST' }
	return { env: { incoming: mockNodeReq, outgoing: mockNodeRes } }
}

type TestEnv = { Variables: { db: unknown } }

async function createApp() {
	const app = new Hono<TestEnv>()
	app.use('*', async (c, next) => {
		c.set('db', {})
		await next()
	})
	const mod = await import('../../routes/mcp')
	app.route('/mcp', mod.default)
	// The actor cache and the sequence counter are both module-level, so reset
	// them per test or numbering leaks between cases.
	mod.__resetMcpActorCache()
	mod.__resetMcpTraceSeq()
	return app
}

/** Traces captured so far, typed for assertions. */
function traces(): Array<Record<string, unknown>> {
	return captureMcpToolCall.mock.calls.map((c) => c[1] as Record<string, unknown>)
}

async function post(app: Hono<TestEnv>, body: unknown, headers: Record<string, string> = {}) {
	const { env } = createEnv()
	await app.request(
		new Request('http://localhost/mcp', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: 'Bearer ank_test',
				'X-Workspace-Id': WORKSPACE_ID,
				...headers,
			},
			body: JSON.stringify(body),
		}),
		undefined,
		env,
	)
	// The emitter runs as a `void` promise after the route returns.
	await new Promise((r) => setImmediate(r))
	await new Promise((r) => setImmediate(r))
	await new Promise((r) => setImmediate(r))
}

function toolCall(id: number, name: string, args: unknown) {
	return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }
}

function respondOk(id: number) {
	mockHandleRequest.mockImplementation(async (_req: unknown, res: { end: (s: string) => void }) => {
		res.end(
			JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ok' }] } }),
		)
	})
}

describe('MCP tool-call trace emission via /mcp', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		captureMcpToolCall.mockResolvedValue(undefined)
		recordMcpMisfire.mockResolvedValue(undefined)
		validateApiKey.mockResolvedValue({ actorId: 'actor-42', type: 'agent' })
	})

	it('emits one trace per successful tools/call with the maskin session id', async () => {
		respondOk(1)
		const app = await createApp()
		await post(app, toolCall(1, 'list_objects', { workspace_id: 'ws', type: 'bet' }), {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
		})

		expect(captureMcpToolCall).toHaveBeenCalledTimes(1)
		expect(captureMcpToolCall.mock.calls[0]?.[0]).toBe(WORKSPACE_ID)
		expect(traces()[0]).toMatchObject({
			sessionId: MASKIN_SESSION_ID,
			sessionSource: 'maskin-session',
			toolName: 'list_objects',
			argKeys: ['type', 'workspace_id'],
			ok: true,
			errorClass: null,
			transport: 'http',
			agentActorId: 'actor-42',
		})
	})

	it('numbers calls in order within one session and independently across sessions', async () => {
		const app = await createApp()
		for (const [i, name] of ['list_objects', 'get_objects', 'create_objects'].entries()) {
			respondOk(i + 1)
			await post(app, toolCall(i + 1, name, {}), { 'X-Maskin-Session-Id': MASKIN_SESSION_ID })
		}
		expect(traces().map((t) => [t.toolName, t.seq])).toEqual([
			['list_objects', 1],
			['get_objects', 2],
			['create_objects', 3],
		])

		// A different session starts its own numbering.
		respondOk(9)
		await post(app, toolCall(9, 'list_objects', {}), { 'X-Maskin-Session-Id': 'other-session' })
		expect(traces().at(-1)).toMatchObject({ sessionId: 'other-session', seq: 1 })
	})

	// Regression: `seq` used to be allocated inside the emitter, AFTER the
	// awaited actor lookup. A first call missing the actor cache waits on a DB
	// roundtrip while a second call arriving later hits the warm cache and
	// numbers itself first, inverting the order `seq` exists to record. Agents
	// issue tool calls in parallel routinely, so this is an ordinary case.
	it('numbers calls in arrival order even when the first actor lookup is slow', async () => {
		let resolveSlowLookup: ((v: unknown) => void) | undefined
		validateApiKey.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveSlowLookup = resolve
				}),
		)
		respondOk(1)
		const app = await createApp()

		// First call starts and blocks inside the actor lookup.
		const first = post(app, toolCall(1, 'list_objects', {}), {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
		})
		await new Promise((r) => setImmediate(r))

		// Second call arrives while the first is still blocked. Its own lookup
		// resolves immediately, so without a synchronous seq it would win.
		respondOk(2)
		const second = post(app, toolCall(2, 'get_objects', {}), {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
		})
		await new Promise((r) => setImmediate(r))

		resolveSlowLookup?.({ actorId: 'actor-42', type: 'agent' })
		await Promise.all([first, second])

		const byTool = new Map(traces().map((t) => [t.toolName, t.seq]))
		expect(byTool.get('list_objects')).toBe(1)
		expect(byTool.get('get_objects')).toBe(2)
	})

	it('reuses the memoized actor across calls instead of re-querying per call', async () => {
		const app = await createApp()
		for (const [i, name] of ['list_objects', 'get_objects'].entries()) {
			respondOk(i + 1)
			await post(app, toolCall(i + 1, name, {}), { 'X-Maskin-Session-Id': MASKIN_SESSION_ID })
		}
		expect(validateApiKey).toHaveBeenCalledTimes(1)
		expect(traces().every((t) => t.agentActorId === 'actor-42')).toBe(true)
	})

	it('stamps api_key, the actor type and the client family on a resolved key', async () => {
		respondOk(1)
		const app = await createApp()
		await post(app, toolCall(1, 'list_objects', {}), {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
			'User-Agent': 'claude-cli/2.0.14 (external, cli)',
		})
		expect(traces()[0]).toMatchObject({
			authMethod: 'api_key',
			actorType: 'agent',
			client: 'claude_code',
		})
		// The raw User-Agent is reduced to a label before it reaches the trace.
		expect(JSON.stringify(traces()[0])).not.toContain('claude-cli')
	})

	it('reports a human key as actor_type human and an unknown User-Agent as other', async () => {
		validateApiKey.mockResolvedValue({ actorId: 'actor-7', type: 'human' })
		respondOk(1)
		const app = await createApp()
		await post(app, toolCall(1, 'list_objects', {}), {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
			'User-Agent': 'curl/8.4.0',
		})
		expect(traces()[0]).toMatchObject({
			authMethod: 'api_key',
			actorType: 'human',
			client: 'other',
		})
	})

	// An unresolved caller must never read as authenticated.
	it('leaves auth_method and actor_type null when the key does not resolve', async () => {
		validateApiKey.mockResolvedValue(null)
		respondOk(1)
		const app = await createApp()
		await post(app, toolCall(1, 'list_objects', {}), {
			Authorization: 'Bearer ank_not_a_real_key',
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
			'User-Agent': 'Cursor/0.45.1',
		})
		expect(traces()[0]).toMatchObject({
			agentActorId: null,
			authMethod: null,
			actorType: null,
			client: 'cursor',
		})
	})

	it('leaves auth_method null when no credential is sent, without querying for one', async () => {
		respondOk(1)
		const app = await createApp()
		await post(app, toolCall(1, 'list_objects', {}), {
			Authorization: '',
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
		})
		expect(validateApiKey).not.toHaveBeenCalled()
		expect(traces()[0]).toMatchObject({ authMethod: null, actorType: null, client: 'other' })
	})

	it('leaves auth_method null when the actor lookup throws', async () => {
		validateApiKey.mockRejectedValue(new Error('db down'))
		respondOk(1)
		const app = await createApp()
		await post(app, toolCall(1, 'list_objects', {}), { 'X-Maskin-Session-Id': MASKIN_SESSION_ID })
		expect(traces()[0]).toMatchObject({ authMethod: null, actorType: null })
	})

	it('serves the actor type from the memoized entry without a second query', async () => {
		const app = await createApp()
		for (const id of [1, 2]) {
			respondOk(id)
			await post(app, toolCall(id, 'list_objects', {}), {
				'X-Maskin-Session-Id': MASKIN_SESSION_ID,
			})
		}
		expect(validateApiKey).toHaveBeenCalledTimes(1)
		expect(traces().map((t) => t.actorType)).toEqual(['agent', 'agent'])
		expect(traces().map((t) => t.authMethod)).toEqual(['api_key', 'api_key'])
	})

	it('still records misfires when trace capture throws', async () => {
		captureMcpToolCall.mockRejectedValue(new Error('posthog exploded'))
		mockHandleRequest.mockImplementation(
			async (_req: unknown, res: { end: (s: string) => void }) => {
				res.end(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 5,
						error: { code: -32602, message: 'Tool imaginary_tool not found' },
					}),
				)
			},
		)
		const app = await createApp()
		await post(app, toolCall(5, 'imaginary_tool', {}), {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
		})
		// The misfire metric predates tracing and must not be collateral damage.
		expect(recordMcpMisfire).toHaveBeenCalledTimes(1)
	})

	it('marks a failed call not-ok with a bucketed error class and still traces it', async () => {
		mockHandleRequest.mockImplementation(
			async (_req: unknown, res: { end: (s: string) => void }) => {
				res.end(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 5,
						error: { code: -32602, message: 'Tool imaginary_tool not found' },
					}),
				)
			},
		)
		const app = await createApp()
		await post(app, toolCall(5, 'imaginary_tool', { workspace_id: 'ws' }), {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
		})

		expect(captureMcpToolCall).toHaveBeenCalledTimes(1)
		expect(traces()[0]).toMatchObject({
			toolName: 'imaginary_tool',
			ok: false,
			errorClass: 'tool_not_found',
		})
		// The pre-existing misfire path still fires alongside the trace.
		expect(recordMcpMisfire).toHaveBeenCalledTimes(1)
	})

	it('falls back to Mcp-Session-Id, then to an unknown-flagged id', async () => {
		respondOk(1)
		let app = await createApp()
		await post(app, toolCall(1, 'list_objects', {}), { 'Mcp-Session-Id': 'ext-1' })
		expect(traces()[0]).toMatchObject({ sessionId: 'ext-1', sessionSource: 'mcp-session' })

		captureMcpToolCall.mockClear()
		respondOk(1)
		app = await createApp()
		await post(app, toolCall(1, 'list_objects', {}))
		expect(traces()[0]).toMatchObject({ sessionSource: 'unknown' })
	})

	it('does not emit a trace for non-tool-call methods', async () => {
		mockHandleRequest.mockImplementation(
			async (_req: unknown, res: { end: (s: string) => void }) => {
				res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }))
			},
		)
		const app = await createApp()
		await post(app, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
		expect(captureMcpToolCall).not.toHaveBeenCalled()
	})

	it('emits one trace per call in a batched request', async () => {
		mockHandleRequest.mockImplementation(
			async (_req: unknown, res: { end: (s: string) => void }) => {
				res.end(
					JSON.stringify([
						{ jsonrpc: '2.0', id: 1, result: { content: [] } },
						{ jsonrpc: '2.0', id: 2, result: { content: [] } },
					]),
				)
			},
		)
		const app = await createApp()
		await post(app, [toolCall(1, 'list_objects', {}), toolCall(2, 'get_objects', {})], {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
		})
		expect(captureMcpToolCall).toHaveBeenCalledTimes(2)
		// Duration is not attributed when a batch shares one wall-clock reading.
		expect(traces()[0]?.durationMs).toBeNull()
	})

	it('does not attribute the batch response size to each call in the batch', async () => {
		// A batch writes ONE response body. Stamping its length onto each of the
		// N traces would inflate any sum or average of `response_bytes` by ~N×,
		// in the direction that makes tools look fatter than they are. Null is
		// the honest answer for a measurement that isn't per-call.
		mockHandleRequest.mockImplementation(
			async (_req: unknown, res: { end: (s: string) => void }) => {
				res.end(
					JSON.stringify([
						{ jsonrpc: '2.0', id: 1, result: { content: [] } },
						{ jsonrpc: '2.0', id: 2, result: { content: [] } },
					]),
				)
			},
		)
		const app = await createApp()
		await post(app, [toolCall(1, 'list_objects', {}), toolCall(2, 'get_objects', {})], {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
		})
		expect(traces().map((t) => t.responseBytes)).toEqual([null, null])
	})

	it('attributes duration and response size on a single-call request', async () => {
		// The negative assertions above pass just as happily against an
		// always-null regression, so pin the positive case too.
		mockHandleRequest.mockImplementation(
			async (_req: unknown, res: { end: (s: string) => void }) => {
				res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [] } }))
			},
		)
		const app = await createApp()
		await post(app, toolCall(1, 'list_objects', {}), {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
		})
		const trace = traces()[0]
		expect(typeof trace?.durationMs).toBe('number')
		expect(trace?.responseBytes).toBeGreaterThan(0)
	})

	it('reads the status and a class from an API error a tool rethrew, and records request size', async () => {
		// create_file rethrows "API error N: message", and until now that landed as 'unclassified'
		// with no status, so the failures could not be told apart.
		mockHandleRequest.mockImplementation(
			async (_req: unknown, res: { end: (s: string) => void }) => {
				res.end(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 1,
						result: {
							isError: true,
							content: [
								{
									type: 'text',
									text: 'API error 400: Request validation failed. Fields: content: Content must be base64-encoded (received 15001 characters; length is not a multiple of 4)',
								},
							],
						},
					}),
				)
			},
		)
		const app = await createApp()
		const payload = toolCall(1, 'create_file', { name: 'a.png' })
		await post(app, payload, {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
			'Content-Length': String(JSON.stringify(payload).length),
		})
		const trace = traces()[0]
		expect(trace?.ok).toBe(false)
		expect(trace?.errorClass).toBe('invalid_base64')
		expect(trace?.httpStatus).toBe(400)
		expect(trace?.requestBytes).toBe(JSON.stringify(payload).length)
	})

	it('leaves the status null and the class unchanged for a failure that never reached the API', async () => {
		mockHandleRequest.mockImplementation(
			async (_req: unknown, res: { end: (s: string) => void }) => {
				res.end(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 1,
						result: {
							isError: true,
							content: [{ type: 'text', text: 'update_objects wrote nothing' }],
						},
					}),
				)
			},
		)
		const app = await createApp()
		await post(app, toolCall(1, 'update_objects', {}), {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
		})
		const trace = traces()[0]
		expect(trace?.errorClass).toBe('unclassified')
		expect(trace?.httpStatus).toBeNull()
	})

	it('does not attribute the batch request size to each call in the batch', async () => {
		mockHandleRequest.mockImplementation(
			async (_req: unknown, res: { end: (s: string) => void }) => {
				res.end(
					JSON.stringify([
						{ jsonrpc: '2.0', id: 1, result: { content: [] } },
						{ jsonrpc: '2.0', id: 2, result: { content: [] } },
					]),
				)
			},
		)
		const app = await createApp()
		await post(app, [toolCall(1, 'list_objects', {}), toolCall(2, 'get_objects', {})], {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
			'Content-Length': '120',
		})
		expect(traces().map((t) => t.requestBytes)).toEqual([null, null])
	})

	it('excludes the actor lookup from duration_ms', async () => {
		// `duration_ms` must measure the tool call, not our own actor-cache
		// miss. The lookup is awaited inside the emitter; if the clock were read
		// there rather than in the request handler's `finally`, a slow lookup
		// would be billed to the tool and every tool would show a bimodal
		// latency distribution that is really just cache behaviour.
		let resolveSlowLookup: ((v: unknown) => void) | undefined
		validateApiKey.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveSlowLookup = resolve
				}),
		)
		respondOk(1)
		const app = await createApp()

		const call = post(app, toolCall(1, 'list_objects', {}), {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
		})
		// Hold the actor lookup open well past any plausible tool-call time.
		await new Promise((r) => setTimeout(r, 80))
		resolveSlowLookup?.({ actorId: 'actor-42', type: 'agent' })
		await call
		// `post` drained its ticks while the lookup was still blocked, so let
		// the emitter finish now that it has resolved.
		for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r))

		expect(traces()[0]?.durationMs).toBeLessThan(80)
	})
})

// ── Regression: the four critical review findings ───────────────────────

describe('session id validation', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		captureMcpToolCall.mockResolvedValue(undefined)
		recordMcpMisfire.mockResolvedValue(undefined)
		validateApiKey.mockResolvedValue({ actorId: 'actor-42', type: 'agent' })
	})

	// The preset header is `${SESSION_ID}`, expanded by agent-run.sh's envsubst.
	// A client that skips that pass sends the literal text; accepting it would
	// merge every such caller into one bucket wearing the `maskin-session` tag,
	// which is the label meaning "this is a real sessions.id".
	it('rejects an unexpanded ${...} placeholder rather than trusting it', async () => {
		respondOk(1)
		const app = await createApp()
		await post(app, toolCall(1, 'list_objects', {}), {
			'X-Maskin-Session-Id': '${SESSION_ID}',
		})

		const trace = traces()[0]
		expect(trace?.sessionSource).toBe('unknown')
		expect(trace?.sessionId).not.toBe('${SESSION_ID}')
		expect(String(trace?.sessionId)).toMatch(/^anon-/)
	})

	it('falls through to the next header when the first is a placeholder', async () => {
		respondOk(1)
		const app = await createApp()
		await post(app, toolCall(1, 'list_objects', {}), {
			'X-Maskin-Session-Id': '${SESSION_ID}',
			'Mcp-Session-Id': 'real-external-id',
		})

		expect(traces()[0]).toMatchObject({
			sessionId: 'real-external-id',
			sessionSource: 'mcp-session',
		})
	})

	it('rejects an over-long session id', async () => {
		respondOk(1)
		const app = await createApp()
		await post(app, toolCall(1, 'list_objects', {}), {
			'X-Maskin-Session-Id': 'a'.repeat(129),
		})

		expect(traces()[0]?.sessionSource).toBe('unknown')
	})

	it('still accepts a session id at exactly the cap', async () => {
		respondOk(1)
		const app = await createApp()
		const id = 'a'.repeat(128)
		await post(app, toolCall(1, 'list_objects', {}), { 'X-Maskin-Session-Id': id })

		// Kept — a value at the cap is not dropped. But it is not uuid-shaped,
		// so it cannot claim `maskin-session`; see the next two cases.
		expect(traces()[0]).toMatchObject({ sessionId: id, sessionSource: 'mcp-session' })
	})

	it('labels a uuid-shaped X-Maskin-Session-Id as a real session', async () => {
		respondOk(1)
		const app = await createApp()
		const id = '3f3726b1-0000-4000-8000-000000000001'
		await post(app, toolCall(1, 'list_objects', {}), { 'X-Maskin-Session-Id': id })

		expect(traces()[0]).toMatchObject({ sessionId: id, sessionSource: 'maskin-session' })
	})

	it('downgrades a non-uuid X-Maskin-Session-Id instead of trusting the label', async () => {
		respondOk(1)
		const app = await createApp()
		// `maskin-session` means "this IS a sessions.id and joins back to that
		// row". `/mcp` is mounted outside authMiddleware, so an arbitrary header
		// value must not be able to claim it — the value is still usable for
		// grouping, so keep it and downgrade rather than discard.
		await post(app, toolCall(1, 'list_objects', {}), {
			'X-Maskin-Session-Id': 'not-a-uuid',
		})

		expect(traces()[0]).toMatchObject({
			sessionId: 'not-a-uuid',
			sessionSource: 'mcp-session',
		})
	})
})

describe('transport failure', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		captureMcpToolCall.mockResolvedValue(undefined)
		recordMcpMisfire.mockResolvedValue(undefined)
		validateApiKey.mockResolvedValue({ actorId: 'actor-42', type: 'agent' })
	})

	it('still emits a trace when handleRequest throws, rather than spending a seq on nothing', async () => {
		const app = await createApp()
		respondOk(1)
		await post(app, toolCall(1, 'list_objects', {}), {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
		})

		// Second call blows up inside the transport. Its sequence number was
		// already spent before the throw, so without a `finally` the event would
		// simply never be emitted — and the resulting gaps in `seq` would line up
		// exactly with the failures this event exists to surface.
		mockHandleRequest.mockRejectedValueOnce(new Error('transport exploded'))
		await post(app, toolCall(2, 'list_objects', {}), {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
		})

		expect(traces()).toHaveLength(2)
		expect(traces()[1]).toMatchObject({
			seq: 2,
			ok: false,
			errorClass: 'no-response',
		})
	})
})

describe('seq key isolation', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		captureMcpToolCall.mockResolvedValue(undefined)
		recordMcpMisfire.mockResolvedValue(undefined)
		validateApiKey.mockResolvedValue({ actorId: 'actor-42', type: 'agent' })
	})

	it('does not share a counter between workspaces using the same session id', async () => {
		const app = await createApp()
		// Same client-chosen `Mcp-Session-Id` from two unrelated callers. Keyed
		// on the id alone they would interleave into one sequence, and each
		// caller would see a run with half its numbers missing and no duplicates
		// to reveal the collision.
		respondOk(1)
		await post(app, toolCall(1, 'list_objects', {}), {
			'Mcp-Session-Id': '1',
			'X-Workspace-Id': 'workspace-a',
		})
		respondOk(2)
		await post(app, toolCall(2, 'list_objects', {}), {
			'Mcp-Session-Id': '1',
			'X-Workspace-Id': 'workspace-b',
		})

		expect(traces().map((t) => t.seq)).toEqual([1, 1])
	})

	// `/mcp` is mounted outside authMiddleware and `mcp-session` is reached by
	// sending any `Mcp-Session-Id` at all, so on one shared map an anonymous
	// caller could mint unlimited keys, hit the cap, and evict real agent
	// sessions — which then silently restart at 1. Separate maps bound the
	// damage to the caller's own tier.
	it('tracks untrusted callers in a separate map from agent sessions', async () => {
		const app = await createApp()
		respondOk(1)
		await post(app, toolCall(1, 'list_objects', {}), {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
		})
		respondOk(2)
		await post(app, toolCall(2, 'list_objects', {}), { 'Mcp-Session-Id': 'ext-a' })
		respondOk(3)
		await post(app, toolCall(3, 'list_objects', {}), { 'Mcp-Session-Id': 'ext-b' })

		const mod = await import('../../routes/mcp')
		expect(mod.__mcpTraceSeqSizes()).toEqual({ maskin: 1, untrusted: 2 })
	})

	it('does not let an mcp-session id land on a maskin-session counter', async () => {
		const app = await createApp()
		const id = '3f3726b1-0000-4000-8000-000000000002'
		respondOk(1)
		await post(app, toolCall(1, 'list_objects', {}), { 'X-Maskin-Session-Id': id })
		respondOk(2)
		await post(app, toolCall(2, 'list_objects', {}), { 'Mcp-Session-Id': id })

		expect(traces().map((t) => t.seq)).toEqual([1, 1])
	})
})

describe('seq allocation', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		captureMcpToolCall.mockResolvedValue(undefined)
		recordMcpMisfire.mockResolvedValue(undefined)
		validateApiKey.mockResolvedValue({ actorId: 'actor-42', type: 'agent' })
	})

	// An unidentified caller's id is minted per request and never recurs, so a
	// counter slot spent on it could only ever hold 1 — while occupying that
	// slot for the full TTL. `/mcp` is unauthenticated, so letting those calls
	// consume slots lets anonymous traffic evict live sessions, which then
	// silently restart at 1.
	it('does not number, or track, a call from an unidentified caller', async () => {
		respondOk(1)
		const app = await createApp()
		await post(app, toolCall(1, 'list_objects', {}))
		await post(app, toolCall(1, 'list_objects', {}))

		expect(traces().map((t) => t.seq)).toEqual([null, null])
		const mod = await import('../../routes/mcp')
		expect(mod.__mcpTraceSeqSize()).toBe(0)
	})

	it('still numbers identified callers while anonymous traffic flows', async () => {
		respondOk(1)
		const app = await createApp()
		await post(app, toolCall(1, 'a', {}), { 'X-Maskin-Session-Id': MASKIN_SESSION_ID })
		await post(app, toolCall(1, 'b', {}))
		await post(app, toolCall(1, 'c', {}), { 'X-Maskin-Session-Id': MASKIN_SESSION_ID })

		expect(traces().map((t) => t.seq)).toEqual([1, null, 2])
	})
})

describe('unpaired tool calls', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		captureMcpToolCall.mockResolvedValue(undefined)
		recordMcpMisfire.mockResolvedValue(undefined)
		validateApiKey.mockResolvedValue({ actorId: 'actor-42', type: 'agent' })
	})

	// `ok: !error` alone reads "no response found" as "no error found", so a
	// transport-level rejection would be recorded as a success in the very
	// event that exists to surface failures.
	it('records a call with no matching response as a failure, not a success', async () => {
		// Responds under a different id, so the call cannot be paired.
		mockHandleRequest.mockImplementation(
			async (_req: unknown, res: { end: (s: string) => void }) => {
				res.end(JSON.stringify({ jsonrpc: '2.0', id: 999, result: { content: [] } }))
			},
		)
		const app = await createApp()
		await post(app, toolCall(1, 'list_objects', {}), {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
		})

		expect(traces()[0]).toMatchObject({ ok: false, errorClass: 'no-response' })
	})

	it('keeps a genuinely successful call marked ok', async () => {
		respondOk(1)
		const app = await createApp()
		await post(app, toolCall(1, 'list_objects', {}), {
			'X-Maskin-Session-Id': MASKIN_SESSION_ID,
		})

		expect(traces()[0]).toMatchObject({ ok: true, errorClass: null })
	})
})

// Regression: `listRequests` cast any array through unfiltered, and
// `planTracedCalls` runs on the request path BEFORE the try around
// `handleRequest`. A body of `[null]` — valid JSON, accepted by `c.req.json()`
// — therefore threw a TypeError on `request.method` and 500'd a request the
// transport would have rejected cleanly. An analytics-only step must never be
// able to fail the tool call itself. The response side was already hardened
// this way (`parseJsonRpcResponses`); this pins the request side.
describe('malformed request bodies cannot fail the request path', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		captureMcpToolCall.mockResolvedValue(undefined)
		recordMcpMisfire.mockResolvedValue(undefined)
		validateApiKey.mockResolvedValue({ actorId: 'actor-42', type: 'agent' })
	})

	/** POST a raw body and return the response, so status can be asserted. */
	async function rawPost(app: Hono<TestEnv>, body: unknown) {
		const { env } = createEnv()
		const res = await app.request(
			new Request('http://localhost/mcp', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: 'Bearer ank_test',
					'X-Workspace-Id': WORKSPACE_ID,
					'X-Maskin-Session-Id': MASKIN_SESSION_ID,
				},
				body: JSON.stringify(body),
			}),
			undefined,
			env,
		)
		for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r))
		return res
	}

	it.each([
		['a null element in a batch', [null]],
		[
			'null mixed with a real call',
			[
				null,
				{
					jsonrpc: '2.0',
					id: 1,
					method: 'tools/call',
					params: { name: 'list_objects', arguments: {} },
				},
			],
		],
		['a nested array element', [[{ method: 'tools/call' }]]],
		['primitive elements', [1, 'x', true]],
	])('still reaches the transport with %s', async (_label, body) => {
		respondOk(1)
		const app = await createApp()
		const res = await rawPost(app, body)

		// The transport ran and answered — the planner did not pre-empt it.
		expect(mockHandleRequest).toHaveBeenCalledTimes(1)
		expect(res.status).not.toBe(500)
	})

	it('still traces the real call in a batch that also contains null', async () => {
		respondOk(1)
		const app = await createApp()
		await rawPost(app, [
			null,
			{
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: { name: 'list_objects', arguments: {} },
			},
		])

		// The junk element is skipped, the real one is still numbered and emitted.
		expect(traces()).toHaveLength(1)
		expect(traces()[0]).toMatchObject({ toolName: 'list_objects', seq: 1, ok: true })
	})
})
