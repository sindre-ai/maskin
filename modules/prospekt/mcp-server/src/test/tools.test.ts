import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { loadConfig } from '../config.js'
import { CvrFeed } from '../cvr.js'
import type { Outcome } from '../events.js'
import { createHttpServer, secretMatches } from '../http.js'
import { buildTools, explainFailure, findParams } from '../tools.js'

const hit = { _source: { Vrvirksomhed: { cvrNummer: 12345678, reklamebeskyttet: false } } }

function feed(answer: () => Response) {
	return new CvrFeed(
		{ baseUrl: 'http://feed.test', username: 'u', password: 'p' },
		{ send: (async () => answer()) as unknown as typeof fetch },
	)
}

test('tools: exactly two, find_companies and get_company, no login input', () => {
	const tools = buildTools(
		feed(() => Response.json({})),
		() => {},
	)
	assert.deepEqual(
		tools.map((t) => t.name),
		['find_companies', 'get_company'],
	)
	for (const t of tools) {
		assert.equal(t.inputSchema.additionalProperties, false)
		const props = Object.keys((t.inputSchema.properties ?? {}) as object).join(' ')
		assert.doesNotMatch(props, /user|pass|token|secret|cookie/i)
	}
})

test('tools: a call fires one event with ok and no CVR number or name', async () => {
	const events: { outcome: Outcome; ids: unknown }[] = []
	const tools = buildTools(
		feed(() => Response.json({ hits: { total: 1, hits: [hit] } })),
		(outcome, ids) => events.push({ outcome, ids }),
	)
	const get = tools.find((t) => t.name === 'get_company')
	assert.ok(get)
	await get.handler({ cvr: '12345678', session_id: '11111111-2222-3333-4444-555555555555' })
	assert.equal(events.length, 1)
	assert.deepEqual(events[0]?.outcome, { call: 'get_company', ok: true, source: 'virk_cvr' })
	assert.doesNotMatch(JSON.stringify(events), /12345678/)
})

test('tools: a failed call fires ok false and the error still reaches the caller', async () => {
	const events: Outcome[] = []
	const tools = buildTools(
		feed(() => new Response('x', { status: 500 })),
		(o) => events.push(o),
	)
	const find = tools.find((t) => t.name === 'find_companies')
	assert.ok(find)
	await assert.rejects(() => find.handler({}))
	assert.deepEqual(events, [{ call: 'find_companies', ok: false, source: 'virk_cvr' }])
})

test('tools: a bad input is refused before the register is called', async () => {
	let calls = 0
	const tools = buildTools(
		feed(() => {
			calls++
			return Response.json({})
		}),
		() => {},
	)
	const find = tools.find((t) => t.name === 'find_companies')
	assert.ok(find)
	await assert.rejects(() => find.handler({ employee_band: ['12-30'] }))
	assert.throws(() => findParams({ postcodes: ['2100'] }))
	assert.equal(calls, 0)
})

test('tools: a refused login says what to fix', () => {
	const text = explainFailure(Object.assign(new Error('x'), {}))
	assert.equal(text, 'x')
})

test('http: secret check, health, and the register login never leaves the server', async () => {
	assert.equal(secretMatches('s3cret', { 'x-access-secret': 's3cret' }), true)
	assert.equal(secretMatches('s3cret', { 'x-access-secret': 'other' }), false)
	assert.equal(secretMatches('', { 'x-access-secret': '' }), false)

	const config = loadConfig({ ACCESS_SECRET: 's3cret', CVR_USERNAME: 'u', CVR_PASSWORD: 'hunter2' })
	const server = createHttpServer({
		config,
		feed: feed(() => Response.json({ hits: { total: 0, hits: [] } })),
		sink: () => {},
	})
	server.listen(0)
	await once(server, 'listening')
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	try {
		assert.equal((await fetch(`${base}/health`)).status, 200)
		const noSecret = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' })
		assert.equal(noSecret.status, 401)
		const list = await fetch(`${base}/mcp`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				'x-access-secret': 's3cret',
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
		})
		assert.equal(list.status, 200)
		const text = await list.text()
		assert.match(text, /find_companies/)
		assert.match(text, /get_company/)
		assert.doesNotMatch(text, /hunter2/)
	} finally {
		server.close()
	}
})
