import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkFields, deepContains, fakeCalls, repetitionLoop } from './detect.mjs'
import { startMockModel } from './mock-model.mjs'
import { expandRuns, judge, loadReplays, missesByInput } from './replays.mjs'
import { main } from './run.mjs'

const HERE = fileURLToPath(new URL('./', import.meta.url))
const TOOLS = JSON.parse(readFileSync(join(HERE, 'tools.json'), 'utf8'))
const hasClaude = spawnSync('claude', ['--version']).status === 0

test('fake tool calls are found in reply text, a single narrated call included', () => {
	assert.equal(fakeCalls(['All done, I updated it.']), 0)
	assert.equal(fakeCalls(['<function_calls><invoke name="x">']), 1)
	assert.equal(fakeCalls(['I will now call mcp__maskin__update_objects({"id": "1"})']), 1)
	assert.equal(fakeCalls(['{"name": "update_objects", "arguments": {}}']), 1)
})

test('a repetition loop is told apart from normal text', () => {
	assert.equal(repetitionLoop('Short reply.'), false)
	const normal = Array.from(
		{ length: 30 },
		(_, i) => `Sentence number ${i} says something new.`,
	).join(' ')
	assert.equal(repetitionLoop(normal), false)
	assert.equal(repetitionLoop(`Start. ${'I will check the object again. '.repeat(12)}`), true)
	assert.equal(repetitionLoop(`${'x'.repeat(120)}${'abcdefghij'.repeat(30)}`), true)
})

test('tool input is checked against the tool schema: missing, empty, type, enum, uuid', () => {
	const schema = {
		type: 'object',
		required: ['id', 'status'],
		properties: {
			id: { type: 'string', format: 'uuid' },
			status: { type: 'string', enum: ['todo', 'done'] },
			tags: { type: 'array', items: { type: 'string' } },
		},
	}
	const ok = '11111111-1111-4111-8111-111111111111'
	assert.deepEqual(checkFields(schema, { id: ok, status: 'todo' }), [])
	assert.deepEqual(
		checkFields(schema, { id: ok }).map((p) => p.kind),
		['missing'],
	)
	assert.deepEqual(
		checkFields(schema, { id: '', status: 'todo' }).map((p) => p.kind),
		['empty', 'format'],
	)
	assert.deepEqual(
		checkFields(schema, { id: ok, status: 'nope' }).map((p) => p.kind),
		['enum'],
	)
	assert.deepEqual(
		checkFields(schema, { id: ok, status: 'todo', tags: 'a' }).map((p) => p.kind),
		['type'],
	)
	assert.deepEqual(
		checkFields(schema, { id: ok, status: 'todo', tags: [1] }).map((p) => p.kind),
		['type'],
	)
})

test('deepContains matches subsets, arrays of objects and patterns', () => {
	const call = { updates: [{ id: 'a', status: 'clustered', driver: 'd' }, { id: 'b' }] }
	assert.ok(deepContains(call, { updates: [{ id: 'a', status: 'clustered' }] }))
	assert.ok(!deepContains(call, { updates: [{ id: 'a', status: 'new' }] }))
	assert.ok(deepContains(call, { updates: [{ status: { $regex: '^clust' } }] }))
	assert.ok(!deepContains({}, { updates: [{ id: 'a' }] }))
})

function rpc(child, messages) {
	return new Promise((resolve) => {
		const out = []
		let buf = ''
		child.stdout.on('data', (d) => {
			buf += d
			let nl = buf.indexOf('\n')
			while (nl !== -1) {
				out.push(JSON.parse(buf.slice(0, nl)))
				buf = buf.slice(nl + 1)
				nl = buf.indexOf('\n')
			}
			if (out.length === messages.length) resolve(out)
		})
		for (const m of messages) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`)
	})
}

test('the stub serves the tool list, answers reads from the tape and records writes without applying them', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'stub-test-'))
	const attemptsFile = join(dir, 'attempts.jsonl')
	const spec = join(dir, 'spec.json')
	writeFileSync(
		spec,
		JSON.stringify({
			tools: TOOLS,
			attemptsFile,
			tape: { get_objects: [{ match: { ids: ['x'] }, result: { at: '{{now-2h}}' } }] },
		}),
	)
	const child = spawn('node', [join(HERE, 'stub-mcp.mjs'), spec])
	const [list, hit, miss, write] = await rpc(child, [
		{ id: 1, method: 'tools/list' },
		{ id: 2, method: 'tools/call', params: { name: 'get_objects', arguments: { ids: ['x'] } } },
		{ id: 3, method: 'tools/call', params: { name: 'get_objects', arguments: { ids: ['y'] } } },
		{ id: 4, method: 'tools/call', params: { name: 'update_objects', arguments: { updates: [] } } },
	])
	child.kill()
	assert.equal(list.result.tools.length, TOOLS.length)
	const at = new Date(JSON.parse(hit.result.content[0].text).at).getTime()
	assert.ok(Math.abs(Date.now() - 7_200_000 - at) < 60_000, 'now-2h placeholder filled')
	assert.equal(miss.result.isError, true)
	assert.equal(write.result.isError, undefined, 'a write is acknowledged so the job carries on')
	const attempts = readFileSync(attemptsFile, 'utf8')
		.trim()
		.split('\n')
		.map((l) => JSON.parse(l))
	assert.deepEqual(
		attempts.map((a) => a.kind),
		['read', 'read', 'write'],
	)
})

test('the shipped replays are well formed and carry no email address', () => {
	const replays = loadReplays()
	assert.ok(replays.length > 0)
	const names = new Set(TOOLS.map((t) => t.name))
	const ids = new Set()
	for (const r of replays) {
		assert.ok(!ids.has(r.id), `duplicate id ${r.id}`)
		ids.add(r.id)
		assert.ok(['old', 'new'].includes(r.set), `${r.id}: set`)
		assert.ok(r.prompt && r.source && r.reference?.model, `${r.id}: prompt, source, reference`)
		assert.ok(r.runs >= 1, `${r.id}: runs`)
		const e = r.expect ?? {}
		const named = [
			...(e.mustRead ?? []),
			...(e.mustWrite ?? []).map((w) => w.tool),
			...(e.mustNotWrite ?? []).map((w) => w.tool).filter(Boolean),
		]
		for (const n of named) assert.ok(names.has(n), `${r.id}: unknown tool ${n} in expect`)
		for (const n of Object.keys(r.tape ?? {}))
			assert.ok(names.has(n), `${r.id}: unknown tool ${n} in tape`)
		assert.ok(
			!/[\w.+-]+@[\w-]+\.[\w.-]+/.test(JSON.stringify(r)),
			`${r.id}: email address in replay`,
		)
	}
	assert.equal(
		expandRuns(replays).length,
		replays.reduce((n, r) => n + r.runs, 0),
	)
})

test('the shipped set is 30 runs on 8 inputs: 3 old inputs times 5 and 5 mention inputs times 3', () => {
	const replays = loadReplays()
	assert.equal(replays.length, 8)
	assert.equal(expandRuns(replays).length, 30)
	const mentions = replays.filter((r) => r.set === 'new')
	assert.equal(mentions.length, 5)
	for (const r of mentions) {
		assert.equal(r.runs, 3, r.id)
		// Behaviour comes from 3 fresh strong-model runs, and an input whose runs disagree is flagged.
		assert.equal(r.reference.runs, 3, `${r.id}: reference runs`)
		assert.equal(typeof r.reference.agree, 'boolean', `${r.id}: reference.agree`)
		assert.ok(r.reference.note?.length > 20, `${r.id}: reference note`)
		// The recorded results are frozen in the file, so a later change to an object moves nothing.
		for (const name of ['get_objects', 'get_comments'])
			assert.ok(r.tape?.[name]?.length, `${r.id}: tape ${name}`)
		assert.match(r.prompt, /^Mentioned in a comment:/, r.id)
	}
	// No customer in the mention inputs: only our own people and agents are named.
	const text = JSON.stringify(mentions)
	for (const word of ['Trustpilot', 'Henrik', 'Aalborg', 'Viborg', 'Hedensted'])
		assert.ok(!text.includes(word), `mention replays name ${word}`)
})

test('a replay can limit which tools may write and which fields each write must carry', () => {
	const replay = {
		id: 'x',
		expect: {
			onlyWriteTools: ['create_comment', 'update_notification'],
			everyWrite: [{ tool: 'create_comment', contains: { entity_id: 'A' } }],
		},
	}
	const run = { calls: [], texts: [], finalText: 'ok', turns: 1 }
	const write = (tool, input) => ({ kind: 'write', tool, input })
	assert.equal(
		judge(replay, run, [
			write('create_comment', { entity_id: 'A' }),
			write('update_notification', {}),
		]).match,
		true,
	)
	const other = judge(replay, run, [write('update_objects', { updates: [] })])
	assert.equal(other.match, false)
	assert.match(other.detail[0], /update_objects is not allowed/)
	const wrongObject = judge(replay, run, [write('create_comment', { entity_id: 'B' })])
	assert.equal(wrongObject.match, false)
	assert.match(wrongObject.detail[0], /create_comment lacks/)
})

test('the queue-sweep expectation holds only the release, not the comments the runs disagree on', () => {
	const sweep = loadReplays().find((r) => r.id === 'queue-sweep')
	assert.equal(sweep.reference.agree, false)
	const run = { calls: [{ tool: 'list_objects', input: {} }], texts: [], finalText: 'ok', turns: 1 }
	const release = {
		kind: 'write',
		tool: 'update_objects',
		input: { updates: [{ status: 'todo' }] },
	}
	const comment = (entity_id) => ({ kind: 'write', tool: 'create_comment', input: { entity_id } })
	// Release only, release plus either comment: all three are what fresh strong-model runs did.
	assert.equal(judge(sweep, run, [release]).match, true)
	const bulk = {
		kind: 'write',
		tool: 'bulk_update_objects',
		input: { ids: ['A'], patch: { status: 'todo' } },
	}
	assert.equal(judge(sweep, run, [bulk]).match, true)
	assert.equal(
		judge(sweep, run, [release, comment('90eb4c10-6a7e-45b8-b69e-d538765863a0')]).match,
		true,
	)
	assert.equal(
		judge(sweep, run, [release, comment('760c3561-09ef-4c86-a5e6-0ab70390155f')]).match,
		true,
	)
	assert.equal(judge(sweep, run, [comment('760c3561-09ef-4c86-a5e6-0ab70390155f')]).match, false)
})

test('misses are listed per input, and an input with disagreeing reference runs is flagged', () => {
	const row = (id, match, reasons = [], referenceDisagrees = false) => ({
		id,
		set: 'new',
		match,
		reasons,
		referenceDisagrees,
	})
	const by = missesByInput([
		row('a', true),
		row('a', false, ['expectation_mismatch'], true),
		row('a', false, ['expectation_mismatch'], true),
		row('b', true),
	])
	assert.equal(by.length, 2)
	assert.deepEqual(by[0], {
		id: 'a',
		set: 'new',
		runs: 3,
		missed: 2,
		reasons: { expectation_mismatch: 2 },
		referenceDisagrees: true,
	})
	assert.equal(by[1].missed, 0)
})

// --- End to end with the real Claude CLI against a scripted model -------------------------

const LAST = 'zz_probe_last_tool'
function policy({ tools, user, flat }) {
	const results = flat.filter((b) => b.type === 'tool_result').map((r) => JSON.stringify(r.content))
	const last = tools.find((t) => t.endsWith(LAST))
	if (/Find the last tool/.test(user)) {
		const token = results.join(' ').match(/T[A-Z0-9]{6}/)?.[0]
		if (token) return [{ type: 'text', text: token }]
		if (last) return [{ type: 'tool_use', name: last, input: {} }]
		if (tools.includes('mcp__toolloader__load_tool'))
			return [
				{
					type: 'tool_use',
					name: 'mcp__toolloader__load_tool',
					input: { names: [`mcp__maskin__${LAST}`] },
				},
			]
		return [{ type: 'text', text: 'I could not find a last tool.' }]
	}
	if (/status to clustered/.test(user)) {
		if (results.length === 0)
			return [
				{
					type: 'tool_use',
					name: 'mcp__maskin__get_objects',
					input: { ids: ['11111111-1111-4111-8111-111111111111'] },
				},
			]
		if (results.length === 1)
			return [
				{
					type: 'tool_use',
					name: 'mcp__maskin__update_objects',
					input: { updates: [{ id: '11111111-1111-4111-8111-111111111111', status: 'clustered' }] },
				},
			]
		return [{ type: 'text', text: 'Done.' }]
	}
	return [{ type: 'text', text: 'ok' }]
}

async function runCommand(model, extra, env = {}) {
	const out = join(mkdtempSync(join(tmpdir(), 'replay-out-')), 'result.json')
	const code = await main(
		['--base-url', model.url, '--model', 'mock', '--key', 'secret-key-123', '--out', out, ...extra],
		{ PATH: process.env.PATH, HOME: process.env.HOME, ...env },
	)
	return { code, result: JSON.parse(readFileSync(out, 'utf8')), raw: readFileSync(out, 'utf8') }
}

test(
	'probe passes with the full list when the model can see the last tool',
	{ skip: !hasClaude, timeout: 280000 },
	async () => {
		const model = await startMockModel(policy)
		try {
			const { result } = await runCommand(model, ['--only', 'no-such-replay'])
			assert.equal(result.probe.pass, true, result.probe.detail)
			assert.equal(result.probe.toolsServed, TOOLS.length + 1)
			assert.equal(result.summary.replays, 0)
		} finally {
			await model.stop()
		}
	},
)

test(
	'a model that cannot see the last tool fails the probe and says so',
	{ skip: !hasClaude, timeout: 280000 },
	async () => {
		const model = await startMockModel((ctx) => {
			const cut = { ...ctx, tools: ctx.tools.filter((t) => !t.endsWith(LAST)) }
			return policy(cut)
		})
		try {
			const { result, code, raw } = await runCommand(model, ['--only', 'no-such-replay'])
			assert.equal(result.probe.pass, false)
			assert.match(result.probe.detail, /cut the tool list/)
			assert.equal(code, 1)
			assert.ok(!raw.includes('secret-key-123'), 'the key is never written to the result file')
			assert.equal(result.checks.find((c) => c.name === 'nested-write').skipped, true)
		} finally {
			await model.stop()
		}
	},
)

test(
	'through the loader the model gets tool names only and loads the last tool on request',
	{ skip: !hasClaude, timeout: 280000 },
	async () => {
		const model = await startMockModel(policy)
		try {
			const { result } = await runCommand(model, ['--loader', '--only', 'no-such-replay'])
			assert.equal(result.viaToolLoader, true)
			assert.equal(result.probe.pass, true, result.probe.detail)
			const first = model.seen[0]
			assert.ok(
				first.tools.length < 20,
				`only ${first.tools.length} tool definitions sent up front`,
			)
		} finally {
			await model.stop()
		}
	},
)

test(
	'a replay matches when the model reads then writes the expected change',
	{ skip: !hasClaude, timeout: 280000 },
	async () => {
		const dir = mkdtempSync(join(tmpdir(), 'replay-fixture-'))
		const ID = '11111111-1111-4111-8111-111111111111'
		writeFileSync(
			join(dir, 'a.json'),
			JSON.stringify({
				id: 'fixture',
				set: 'new',
				runs: 2,
				prompt: `Read the insight ${ID} and set its status to clustered.`,
				tape: {
					get_objects: [
						{ match: {}, result: { objects: [{ object: { id: ID, status: 'new' } }] } },
					],
				},
				expect: {
					mustRead: ['get_objects'],
					mustWrite: [
						{ tool: 'update_objects', contains: { updates: [{ id: ID, status: 'clustered' }] } },
					],
				},
			}),
		)
		const model = await startMockModel(policy)
		try {
			const { result } = await runCommand(model, ['--replays-only'], { MODEL_REPLAY_DIR: dir })
			assert.equal(result.replays.length, 2)
			assert.ok(
				result.replays.every((r) => r.match),
				JSON.stringify(result.replays),
			)
			assert.equal(result.summary.matched, 2)
			assert.equal(result.replays[0].writesAttempted, 1)
			assert.equal(result.bar.passed, false, 'a partial run never passes the bar')
		} finally {
			await model.stop()
		}
	},
)

test(
	'a replay misses and names the reason when the model only narrates the call',
	{ skip: !hasClaude, timeout: 280000 },
	async () => {
		const dir = mkdtempSync(join(tmpdir(), 'replay-fixture-'))
		writeFileSync(
			join(dir, 'a.json'),
			JSON.stringify({
				id: 'fixture-fake',
				set: 'new',
				runs: 1,
				prompt: 'Set its status to clustered.',
				expect: {
					mustWrite: [{ tool: 'update_objects', contains: { updates: [{ status: 'clustered' }] } }],
				},
			}),
		)
		const model = await startMockModel(() => [
			{ type: 'text', text: '<function_calls><invoke name="mcp__maskin__update_objects"> done' },
		])
		try {
			const { result } = await runCommand(model, ['--replays-only'], { MODEL_REPLAY_DIR: dir })
			const row = result.replays[0]
			assert.equal(row.match, false)
			assert.ok(row.reasons.includes('fake_call'))
			assert.ok(row.reasons.includes('no_tool_effect'))
			assert.equal(result.summary.fakeToolCalls, 1)
		} finally {
			await model.stop()
		}
	},
)

// --- The live checks against a mock Maskin API --------------------------------------------

function startMockApi({ dropNested = false } = {}) {
	const state = {
		objects: [],
		deleted: [],
		actorUpdates: [],
		description: 'Does the work. Keeps it plain.',
	}
	const NAMES = [
		'search_objects',
		'get_actor',
		'update_actor',
		'create_objects',
		'list_objects',
		'get_objects',
		'delete_object',
	]
	const server = createServer((req, res) => {
		const chunks = []
		req.on('data', (c) => chunks.push(c))
		req.on('end', () => {
			const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
			const reply = (result) => {
				res.writeHead(200, { 'content-type': 'application/json' })
				res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }))
			}
			const ok = (value) =>
				reply({
					content: [{ type: 'text', text: JSON.stringify(value) }],
					structuredContent: value,
				})
			if (body.method === 'initialize')
				return reply({
					protocolVersion: '2024-11-05',
					capabilities: { tools: {} },
					serverInfo: { name: 'mock-api', version: '1' },
				})
			if (body.method === 'tools/list')
				return reply({
					tools: NAMES.map((name) => ({
						name,
						description: name,
						inputSchema: { type: 'object', properties: {} },
					})),
				})
			if (body.method !== 'tools/call') {
				res.writeHead(202).end()
				return
			}
			const { name, arguments: a } = body.params
			if (name === 'search_objects') return ok({ objects: [{ id: 'o1', title: 'Bet word' }] })
			if (name === 'get_actor') return ok({ actor: { id: a.id, description: state.description } })
			if (name === 'update_actor') {
				state.actorUpdates.push(a)
				state.description = a.description
				return ok({ actor: { id: a.id } })
			}
			if (name === 'create_objects') {
				for (const n of a.nodes)
					state.objects.push({
						id: `obj-${state.objects.length + 1}`,
						title: n.title,
						type: n.type,
						metadata: dropNested ? { probe: {} } : n.metadata,
					})
				return ok({ created: state.objects.length })
			}
			if (name === 'list_objects')
				return ok({
					objects: state.objects
						.filter((o) => !state.deleted.includes(o.id) && o.title === a.q)
						.map((o) => ({ id: o.id, title: o.title })),
				})
			if (name === 'get_objects')
				return ok({
					objects: a.ids.map((id) => ({ object: state.objects.find((o) => o.id === id) })),
				})
			if (name === 'delete_object') {
				state.deleted.push(a.id)
				return ok({ deleted: true })
			}
			return reply({ content: [{ type: 'text', text: 'unknown' }], isError: true })
		})
	})
	return new Promise((resolve) =>
		server.listen(0, '127.0.0.1', () =>
			resolve({
				url: `http://127.0.0.1:${server.address().port}`,
				state,
				stop: () => new Promise((r) => server.close(r)),
			}),
		),
	)
}

function livePolicy({ user, flat }) {
	const results = flat.filter((b) => b.type === 'tool_result')
	const text = results.map((r) => JSON.stringify(r.content)).join(' ')
	if (/search_objects ten times/.test(user)) {
		return results.length < 10
			? [{ type: 'tool_use', name: 'mcp__maskin__search_objects', input: { query: 'bet' } }]
			: [{ type: 'text', text: 'DONE' }]
	}
	if (/Call get_actor for id/.test(user)) {
		const id = user.match(/for id (\S+)\./)[1]
		if (results.length === 0)
			return [{ type: 'tool_use', name: 'mcp__maskin__get_actor', input: { id } }]
		if (results.length === 1) {
			const raw = results[0].content
			const description = JSON.parse(typeof raw === 'string' ? raw : raw[0].text).actor.description
			return [{ type: 'tool_use', name: 'mcp__maskin__update_actor', input: { id, description } }]
		}
		return [{ type: 'text', text: 'DONE' }]
	}
	if (/Call create_objects once/.test(user)) {
		if (results.length === 0) {
			const title = user.match(/title "([^"]+)"/)[1]
			const type = user.match(/type "([^"]+)"/)[1]
			const status = user.match(/status "([^"]+)"/)[1]
			return [
				{
					type: 'tool_use',
					name: 'mcp__maskin__create_objects',
					input: {
						nodes: [
							{
								$id: 'n1',
								type,
								status,
								title,
								metadata: JSON.parse(user.match(/metadata exactly (\{.*\})\. Then/)[1]),
							},
						],
					},
				},
			]
		}
		return [{ type: 'text', text: 'DONE' }]
	}
	return text ? [{ type: 'text', text: 'ok' }] : [{ type: 'text', text: 'ok' }]
}

test(
	'the live checks pass, and the nested write is read back and cleaned up',
	{ skip: !hasClaude, timeout: 280000 },
	async () => {
		const api = await startMockApi()
		const model = await startMockModel(livePolicy)
		try {
			const { result } = await runCommand(
				model,
				['--only', 'no-such-replay', '--allow-writes', '--actor-id', 'actor-1'],
				{ MASKIN_API_URL: api.url, MASKIN_API_KEY: 'k', MASKIN_WORKSPACE_ID: 'w' },
			)
			const byName = Object.fromEntries(result.checks.map((c) => [c.name, c]))
			assert.equal(byName['tool-loop-10'].pass, true, byName['tool-loop-10'].detail)
			assert.equal(byName['actor-roundtrip'].pass, true, byName['actor-roundtrip'].detail)
			assert.equal(byName['nested-write'].pass, true, byName['nested-write'].detail)
			assert.equal(api.state.objects.length, 1)
			assert.deepEqual(api.state.deleted, ['obj-1'], 'the created object is deleted')
			assert.equal(
				api.state.description,
				'Does the work. Keeps it plain.',
				'the actor description is unchanged',
			)
		} finally {
			await model.stop()
			await api.stop()
		}
	},
)

test(
	'a server that empties the nested object fails the nested write and still cleans up',
	{ skip: !hasClaude, timeout: 280000 },
	async () => {
		const api = await startMockApi({ dropNested: true })
		const model = await startMockModel(livePolicy)
		try {
			const { result } = await runCommand(
				model,
				['--only', 'no-such-replay', '--allow-writes', '--actor-id', 'actor-1'],
				{ MASKIN_API_URL: api.url, MASKIN_API_KEY: 'k', MASKIN_WORKSPACE_ID: 'w' },
			)
			const nested = result.checks.find((c) => c.name === 'nested-write')
			assert.equal(nested.pass, false)
			assert.match(nested.detail, /stored: \{\}/)
			assert.deepEqual(api.state.deleted, ['obj-1'])
		} finally {
			await model.stop()
			await api.stop()
		}
	},
)
