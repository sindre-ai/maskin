import { type Server, createServer } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'

type Schema = Record<string, unknown>
type Problem = { path: string; kind: string }
type Repair = { step: string; kind: string; path: string; before: unknown; after: unknown }
type Result = {
	status: 'ok' | 'repaired' | 'reverted'
	input?: Record<string, unknown>
	json: string
	repairs: Repair[]
	problems: Problem[]
	before: string
	after: string
}
type State = { failures: Map<string, number>; pending: Map<string, unknown> }
type Record_ = { tool: string; action: string; before?: string; after?: string }

// Plain CommonJS shipped in the agent image, not part of this package.
const require_ = createRequire(import.meta.url)
const {
	repairToolInput,
	rescueTruncatedJson,
	validate,
	isReadTool,
	createRepairState,
	applyRevertErrors,
	createRepairStream,
	buildRetryError,
} = require_('../../../../docker/agent-base/tool-arg-repair.js') as {
	repairToolInput: (args: {
		name: string
		rawJson?: string
		input?: unknown
		schema?: Schema
		streamEndedNormally?: boolean
	}) => Result
	rescueTruncatedJson: (text: string) => { text: string; value: unknown } | null
	validate: (value: unknown, schema: Schema) => Problem[]
	isReadTool: (name: string) => boolean
	createRepairState: () => State
	applyRevertErrors: (
		payload: unknown,
		state: State,
	) => { payload: { messages: { content: Record<string, unknown>[] }[] }; count: number }
	createRepairStream: (opts: {
		schemas: Map<string, Schema>
		state: State
		maxRetries?: number
		onRecord?: (r: Record_) => void
	}) => NodeJS.ReadWriteStream
	buildRetryError: (args: {
		name: string
		problems: Problem[]
		schema: Schema
		attempt: number
		maxRetries: number
	}) => string
}
const { createProxyServer } = require_('../../../../docker/agent-base/strip-images-proxy.js') as {
	createProxyServer: (
		upstream: string,
		prefs?: null,
		ttft?: { timeoutMs: number; attemptsPerProvider: number },
		toolLoader?: boolean,
		device?: unknown,
		repair?: unknown,
	) => Server
}

// Schemas shaped like the Maskin tools: nested objects, arrays of objects, free-form metadata.
const getObjects: Schema = {
	type: 'object',
	required: ['ids'],
	properties: {
		ids: { type: 'array', items: { type: 'string' } },
		include: { type: 'array', items: { type: 'string' } },
		limit: { type: 'integer' },
	},
}
const createObjects: Schema = {
	type: 'object',
	required: ['objects'],
	properties: {
		objects: {
			type: 'array',
			items: {
				type: 'object',
				required: ['type', 'title'],
				properties: {
					type: { type: 'string' },
					title: { type: 'string' },
					metadata: {
						type: 'object',
						properties: { tags: { type: 'array', items: { type: 'string' } } },
					},
				},
			},
		},
		dry_run: { type: 'boolean' },
	},
}
const search: Schema = {
	type: 'object',
	required: ['query', 'limit'],
	properties: { query: { type: 'string' }, limit: { type: 'integer' }, exact: { type: 'boolean' } },
}

const kinds = (r: Result) => r.repairs.map((x) => `${x.kind}@${x.path}`)

describe('repairToolInput, step 2 (against the tool schema)', () => {
	it('leaves a valid call alone and says so', () => {
		const raw = JSON.stringify({ query: 'q', limit: 5 })
		const r = repairToolInput({ name: 'mcp__maskin__search_objects', rawJson: raw, schema: search })
		expect(r.status).toBe('ok')
		expect(r.json).toBe(raw)
		expect(r.repairs).toEqual([])
	})

	it('turns a string into an object or array, and a lone value into a list', () => {
		const r = repairToolInput({
			name: 'mcp__maskin__create_objects',
			rawJson: JSON.stringify({
				objects: JSON.stringify([{ type: 'task', title: 't', metadata: '{"tags":"a"}' }]),
			}),
			schema: createObjects,
		})
		expect(r.status).toBe('repaired')
		expect(r.input).toEqual({ objects: [{ type: 'task', title: 't', metadata: { tags: ['a'] } }] })
		expect(kinds(r)).toEqual([
			'string_to_array@objects',
			'string_to_object@objects[0].metadata',
			'lone_value_to_list@objects[0].metadata.tags',
		])
	})

	it('wraps a lone object where a list of objects is wanted', () => {
		const r = repairToolInput({
			name: 'mcp__maskin__create_objects',
			rawJson: JSON.stringify({ objects: { type: 'task', title: 't' } }),
			schema: createObjects,
		})
		expect(r.status).toBe('repaired')
		expect(r.input).toEqual({ objects: [{ type: 'task', title: 't' }] })
	})

	it('reads numbers and booleans written as strings, only when they are plain', () => {
		const r = repairToolInput({
			name: 'mcp__maskin__search_objects',
			rawJson: JSON.stringify({ query: 'q', limit: '10', exact: 'false' }),
			schema: search,
		})
		expect(r.input).toEqual({ query: 'q', limit: 10, exact: false })
		for (const limit of ['ten', '1e3', '007', '10.5', '']) {
			const bad = repairToolInput({
				name: 'mcp__maskin__search_objects',
				rawJson: JSON.stringify({ query: 'q', limit }),
				schema: search,
			})
			expect(bad.status).toBe('reverted')
			expect(bad.json).toBe(JSON.stringify({ query: 'q', limit }))
		}
	})

	it('reads arguments that were encoded twice', () => {
		const r = repairToolInput({
			name: 'mcp__maskin__search_objects',
			rawJson: JSON.stringify(JSON.stringify({ query: 'q', limit: 3 })),
			schema: search,
		})
		expect(r.status).toBe('repaired')
		expect(kinds(r)).toEqual(['string_to_object@(arguments)'])
	})

	it('turns an empty argument into an empty object, and reverts when the tool needs a field', () => {
		const none: Schema = { type: 'object', properties: {} }
		expect(repairToolInput({ name: 'x', rawJson: '', schema: none }).status).toBe('repaired')
		const needs = repairToolInput({ name: 'x', rawJson: '', schema: search })
		expect(needs.status).toBe('reverted')
		expect(needs.problems.map((p) => p.path)).toEqual(['query', 'limit'])
	})

	it('does not wrap a lone value it cannot tell is right', () => {
		const r = repairToolInput({
			name: 'mcp__maskin__get_objects',
			rawJson: JSON.stringify({ ids: 5 }),
			schema: getObjects,
		})
		expect(r.status).toBe('reverted')
	})

	it('records the arguments before and after every repair', () => {
		const r = repairToolInput({
			name: 'mcp__maskin__search_objects',
			rawJson: '{"query":"q","limit":"4"}',
			schema: search,
		})
		expect(r.before).toBe('{"query":"q","limit":"4"}')
		expect(r.after).toBe('{"query":"q","limit":4}')
		expect(r.repairs[0]).toMatchObject({ before: '4', after: 4 })
	})
})

describe('repairToolInput, steps 1 and 3 (truncated JSON, revert)', () => {
	it('rescues a cut-off read call only when the stream ended normally', () => {
		const cut = '{"ids":["a","b"],"limit":5,"inclu'
		const ok = repairToolInput({
			name: 'mcp__maskin__get_objects',
			rawJson: cut,
			schema: getObjects,
			streamEndedNormally: true,
		})
		expect(ok.status).toBe('repaired')
		expect(ok.input).toEqual({ ids: ['a', 'b'], limit: 5 })
		const dropped = repairToolInput({
			name: 'mcp__maskin__get_objects',
			rawJson: cut,
			schema: getObjects,
			streamEndedNormally: false,
		})
		expect(dropped.status).toBe('reverted')
		expect(dropped.json).toBe(cut)
	})

	it('never rescues a write tool, because a cut string closes cleanly but shorter', () => {
		const cut = '{"objects":[{"type":"task","title":"Send the quarterly rep'
		const r = repairToolInput({
			name: 'mcp__maskin__create_objects',
			rawJson: cut,
			schema: createObjects,
			streamEndedNormally: true,
		})
		expect(r.status).toBe('reverted')
		expect(r.json).toBe(cut)
		expect(rescueTruncatedJson(cut)?.value).toBeTruthy() // it could close it; the tool kind is what forbids it
	})

	it('reverts a rescued call that lacks a required field', () => {
		const r = repairToolInput({
			name: 'mcp__maskin__search_objects',
			rawJson: '{"query":"hello","lim',
			schema: search,
			streamEndedNormally: true,
		})
		expect(r.status).toBe('reverted')
		expect(r.problems).toEqual([expect.objectContaining({ path: 'limit', kind: 'missing' })])
	})

	it('treats only reading tools as read tools', () => {
		expect(isReadTool('mcp__maskin__get_objects')).toBe(true)
		expect(isReadTool('mcp__maskin__list_objects')).toBe(true)
		expect(isReadTool('Read')).toBe(true)
		expect(isReadTool('mcp__maskin__create_objects')).toBe(false)
		expect(isReadTool('mcp__maskin__update_objects')).toBe(false)
		expect(isReadTool('Bash')).toBe(false)
		expect(isReadTool('mystery')).toBe(false)
	})

	it('names the bad field and the shape in the error, and stops after the retry cap', () => {
		const schema = search
		const problems = validate({ query: 'q' }, schema)
		const first = buildRetryError({ name: 'search', problems, schema, attempt: 1, maxRetries: 3 })
		expect(first).toContain('"limit" is missing')
		expect(first).toContain('"query": string')
		expect(first).toContain('"limit": integer')
		expect(first).toContain('Retry 1 of 3')
		const last = buildRetryError({ name: 'search', problems, schema, attempt: 4, maxRetries: 3 })
		expect(last).toContain('Stop.')
		expect(last).not.toContain('Retry')
	})
})

// The test the spec asks for: repair in other agent tools has been reported to
// drop fields silently. Cut a valid call of each tool at every point; whatever
// repair returns as usable must still hold every required field.
describe('repair never drops a required field', () => {
	const tools: { name: string; schema: Schema; input: Record<string, unknown> }[] = [
		{
			name: 'mcp__maskin__get_objects',
			schema: getObjects,
			input: { ids: ['11111111-1111-1111-1111-111111111111', 'b'], include: ['content'], limit: 5 },
		},
		{
			name: 'mcp__maskin__search_objects',
			schema: search,
			input: { query: 'quarterly "report" \\ draft', limit: 20, exact: true },
		},
		{
			name: 'mcp__maskin__create_objects',
			schema: createObjects,
			input: {
				objects: [{ type: 'task', title: 'Write the report', metadata: { tags: ['a', 'b'] } }],
				dry_run: false,
			},
		},
	]
	const required = (schema: Schema) => (schema.required as string[]) ?? []

	for (const tool of tools) {
		const full = JSON.stringify(tool.input)
		it(`${tool.name}: every cut point is reverted or still holds ${required(tool.schema).join(', ')}`, () => {
			let rescued = 0
			for (let at = 0; at < full.length; at++) {
				const cut = full.slice(0, at)
				for (const streamEndedNormally of [true, false]) {
					const r = repairToolInput({
						name: tool.name,
						rawJson: cut,
						schema: tool.schema,
						streamEndedNormally,
					})
					if (r.status === 'reverted') {
						expect(r.json).toBe(cut) // the original goes back untouched
						continue
					}
					rescued++
					expect(streamEndedNormally).toBe(true)
					expect(isReadTool(tool.name)).toBe(true)
					for (const key of required(tool.schema)) expect(r.input).toHaveProperty(key)
					expect(validate(r.input, tool.schema)).toEqual([])
					// What was already streamed is kept: no key that was whole before the cut is lost.
					for (const [key, value] of Object.entries(JSON.parse(r.json))) {
						expect(tool.input[key]).toBeDefined()
						expect(value).toBeDefined()
					}
				}
			}
			// Write tools are never rescued; read tools are, at least once, or this test checks nothing.
			if (isReadTool(tool.name)) expect(rescued).toBeGreaterThan(0)
			else expect(rescued).toBe(0)
		})

		it(`${tool.name}: the full call passes untouched`, () => {
			const r = repairToolInput({
				name: tool.name,
				rawJson: full,
				schema: tool.schema,
				streamEndedNormally: true,
			})
			expect(r.status).toBe('ok')
			expect(r.json).toBe(full)
		})
	}
})

// ------------------------------------------------------------ the reply stream

function sse(type: string, data: Record<string, unknown>) {
	return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
}
function reply(opts: {
	text?: string
	tool?: { id: string; name: string; args: string[] }
	stop?: string | null
}) {
	let out = sse('message_start', { message: { id: 'm1', role: 'assistant', content: [] } })
	let index = 0
	if (opts.text) {
		out += sse('content_block_start', { index, content_block: { type: 'text', text: '' } })
		out += sse('content_block_delta', { index, delta: { type: 'text_delta', text: opts.text } })
		out += sse('content_block_stop', { index })
		index++
	}
	if (opts.tool) {
		out += sse('content_block_start', {
			index,
			content_block: { type: 'tool_use', id: opts.tool.id, name: opts.tool.name, input: {} },
		})
		for (const part of opts.tool.args) {
			out += sse('content_block_delta', {
				index,
				delta: { type: 'input_json_delta', partial_json: part },
			})
		}
		out += sse('content_block_stop', { index })
	}
	if (opts.stop !== null) {
		out += sse('message_delta', { delta: { stop_reason: opts.stop ?? 'tool_use' } })
		out += sse('message_stop', {})
	}
	return out
}

async function through(stream: NodeJS.ReadWriteStream, input: string, chunk = 17) {
	const chunks: string[] = []
	stream.on('data', (c: Buffer | string) => chunks.push(c.toString()))
	const done = new Promise((r) => stream.on('end', r))
	for (let i = 0; i < input.length; i += chunk) stream.write(input.slice(i, i + chunk))
	stream.end()
	await done
	return chunks.join('')
}

function toolInputOf(output: string, index = 0): string {
	let json = ''
	for (const block of output.split('\n\n')) {
		const data = block.split('\n').find((l) => l.startsWith('data: '))
		if (!data) continue
		const ev = JSON.parse(data.slice(6))
		if (
			ev.type === 'content_block_delta' &&
			ev.delta.type === 'input_json_delta' &&
			ev.index === index
		) {
			json += ev.delta.partial_json
		}
	}
	return json
}

describe('createRepairStream', () => {
	const schemas = new Map<string, Schema>([
		['mcp__maskin__search_objects', search],
		['mcp__maskin__create_objects', createObjects],
	])

	it('repairs a call and keeps every other event of the reply', async () => {
		const records: Record_[] = []
		const input = reply({
			text: 'Looking it up.',
			tool: {
				id: 'toolu_1',
				name: 'mcp__maskin__search_objects',
				args: ['{"query":"q",', '"limit":"7"}'],
			},
		})
		const out = await through(
			createRepairStream({ schemas, state: createRepairState(), onRecord: (r) => records.push(r) }),
			input,
		)
		expect(toolInputOf(out, 1)).toBe('{"query":"q","limit":7}')
		expect(out).toContain('Looking it up.')
		expect(out).toContain('message_stop')
		expect(out.indexOf('content_block_stop')).toBeLessThan(out.indexOf('message_delta'))
		expect(records).toHaveLength(1)
		expect(records[0]).toMatchObject({
			tool: 'mcp__maskin__search_objects',
			action: 'repaired',
			before: '{"query":"q","limit":"7"}',
			after: '{"query":"q","limit":7}',
		})
	})

	it('passes a reply with no tool call straight through, byte for byte', async () => {
		const input = reply({ text: 'Hello there.', stop: 'end_turn' })
		expect(await through(createRepairStream({ schemas, state: createRepairState() }), input)).toBe(
			input,
		)
	})

	it('passes a valid call through unchanged and logs nothing', async () => {
		const records: Record_[] = []
		const input = reply({
			tool: {
				id: 'toolu_1',
				name: 'mcp__maskin__search_objects',
				args: ['{"query":"q","limit":2}'],
			},
		})
		const out = await through(
			createRepairStream({ schemas, state: createRepairState(), onRecord: (r) => records.push(r) }),
			input,
		)
		expect(out).toBe(input)
		expect(records).toEqual([])
	})

	it('never repairs a stream that was dropped before the message ended', async () => {
		const records: Record_[] = []
		const input = reply({
			tool: {
				id: 'toolu_1',
				name: 'mcp__maskin__search_objects',
				args: ['{"query":"q","limit":"7"}'],
			},
			stop: null,
		})
		const out = await through(
			createRepairStream({ schemas, state: createRepairState(), onRecord: (r) => records.push(r) }),
			input,
		)
		expect(out).toBe(input)
		expect(records).toEqual([])
	})

	it('does not close a call cut by the token limit', async () => {
		const input = reply({
			tool: { id: 'toolu_1', name: 'mcp__maskin__get_objects', args: ['{"ids":["a","b"],"lim'] },
			stop: 'max_tokens',
		})
		const out = await through(
			createRepairStream({
				schemas: new Map([['mcp__maskin__get_objects', getObjects]]),
				state: createRepairState(),
			}),
			input,
		)
		expect(out).toBe(input)
	})

	it('reverts a call it cannot fix, sends it as it came, and rewrites the error that follows', async () => {
		const state = createRepairState()
		const records: Record_[] = []
		const input = reply({
			tool: {
				id: 'toolu_9',
				name: 'mcp__maskin__search_objects',
				args: ['{"query":"q","limit":"ten"}'],
			},
		})
		const out = await through(
			createRepairStream({ schemas, state, onRecord: (r) => records.push(r) }),
			input,
		)
		expect(out).toBe(input)
		expect(records[0]).toMatchObject({ action: 'reverted' })

		const next = applyRevertErrors(
			{
				messages: [
					{
						role: 'user',
						content: [
							{
								type: 'tool_result',
								tool_use_id: 'toolu_9',
								is_error: true,
								content: 'InputValidationError',
							},
						],
					},
				],
			},
			state,
		)
		expect(next.count).toBe(1)
		const text = JSON.stringify(next.payload.messages[0]?.content[0])
		expect(text).toContain('\\"limit\\" must be integer but was string')
		expect(text).toContain('Resend the call')
		expect(state.pending.size).toBe(0)
	})

	it('stops the call after three retries', async () => {
		const state = createRepairState()
		const results: string[] = []
		for (let attempt = 1; attempt <= 4; attempt++) {
			const id = `toolu_${attempt}`
			await through(
				createRepairStream({ schemas, state, maxRetries: 3 }),
				reply({ tool: { id, name: 'mcp__maskin__search_objects', args: ['{"query":"q"}'] } }),
			)
			const { payload } = applyRevertErrors(
				{
					messages: [
						{
							role: 'user',
							content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'x' }],
						},
					],
				},
				state,
			)
			results.push(JSON.stringify(payload.messages[0]?.content[0]))
		}
		expect(results[2]).toContain('Retry 3 of 3')
		expect(results[3]).toContain('Stop.')
	})

	it('leaves the error alone when the call ran after all', () => {
		const state = createRepairState()
		state.pending.set('toolu_1', { name: 't', message: 'x', attempt: 1 })
		const next = applyRevertErrors(
			{
				messages: [
					{
						role: 'user',
						content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'fine' }],
					},
				],
			},
			state,
		)
		expect(next.count).toBe(0)
		expect(state.pending.size).toBe(0)
	})
})

describe('repair through the proxy over HTTP', () => {
	const servers: Server[] = []
	afterEach(async () => {
		await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))))
	})
	async function listen(server: Server) {
		servers.push(server)
		await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
		return (server.address() as AddressInfo).port
	}

	it('repairs the call in the reply and rewrites the error in the next request', async () => {
		const requests: string[] = []
		const upstream = await listen(
			createServer((req, res) => {
				const chunks: Buffer[] = []
				req.on('data', (c) => chunks.push(c))
				req.on('end', () => {
					requests.push(Buffer.concat(chunks).toString())
					res.writeHead(200, { 'content-type': 'text/event-stream' })
					res.end(
						reply({
							tool: {
								id: `toolu_${requests.length}`,
								name: 'mcp__maskin__search_objects',
								args: [requests.length === 1 ? '{"query":"q","limit":"7"}' : '{"query":"q"}'],
							},
						}),
					)
				})
			}),
		)
		const records: Record_[] = []
		const state = createRepairState()
		const proxy = await listen(
			createProxyServer(
				`http://127.0.0.1:${upstream}`,
				null,
				{ timeoutMs: 0, attemptsPerProvider: 0 },
				false,
				undefined,
				{
					state,
					maxRetries: 3,
					onRecord: (r: Record_) => records.push(r),
				},
			),
		)
		const post = (body: unknown) =>
			fetch(`http://127.0.0.1:${proxy}/v1/messages`, { method: 'POST', body: JSON.stringify(body) })
		const tools = [{ name: 'mcp__maskin__search_objects', input_schema: search }]

		const first = await (await post({ stream: true, tools, messages: [] })).text()
		expect(toolInputOf(first)).toBe('{"query":"q","limit":7}')

		await (await post({ stream: true, tools, messages: [] })).text()
		await (
			await post({
				stream: true,
				tools,
				messages: [
					{
						role: 'user',
						content: [
							{ type: 'tool_result', tool_use_id: 'toolu_2', is_error: true, content: 'boom' },
						],
					},
				],
			})
		).text()
		expect(requests[2]).toContain('\\"limit\\" is missing')
		expect(requests[2]).not.toContain('boom')
		expect(records.map((r) => r.action)).toEqual(['repaired', 'reverted', 'reverted'])
	})
})
