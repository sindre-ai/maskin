import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { loadConfig } from '../config.js'
import { createHttpServer, secretMatches } from '../http.js'
import { html, rig } from './helpers.js'

const LIST = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
const READ = JSON.stringify({
	jsonrpc: '2.0',
	id: 2,
	method: 'tools/call',
	params: { name: 'web_read', arguments: { url: 'https://example.com/' } },
})

async function start(secret: string) {
	const r = rig(
		{ 'https://example.com/': html('<p>hello</p>') },
		{ env: { ACCESS_SECRET: secret } },
	)
	const config = loadConfig({ ACCESS_SECRET: secret })
	const server: Server = createHttpServer({ config, web: r.web, sink: () => {} })
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	const post = (body: string, headers: Record<string, string> = {}) =>
		fetch(`${base}/mcp`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				...headers,
			},
			body,
		})
	return { r, server, base, post }
}

test('a request without the secret, or with a wrong one, is refused before any tool runs', async () => {
	const { r, server, post } = await start('right-secret')
	try {
		assert.equal((await post(LIST)).status, 401)
		assert.equal((await post(READ)).status, 401)
		assert.equal((await post(READ, { 'x-access-secret': 'wrong' })).status, 401)
		assert.equal((await post(READ, { 'x-access-secret': '' })).status, 401)
		assert.equal(r.seen.length, 0)
	} finally {
		server.close()
	}
})

test('with the right secret the three tools are listed and a read goes through', async () => {
	const { r, server, post } = await start('right-secret')
	try {
		const list = await post(LIST, { 'x-access-secret': 'right-secret' })
		assert.equal(list.status, 200)
		const body = (await list.json()) as { result: { tools: { name: string }[] } }
		assert.deepEqual(
			body.result.tools.map((t) => t.name),
			['web_search', 'web_read', 'web_extract'],
		)
		const read = await post(READ, { 'x-access-secret': 'right-secret' })
		assert.equal(read.status, 200)
		// The site's robots.txt is read first, then the page.
		assert.deepEqual(
			r.seen.map((q) => q.url.pathname),
			['/robots.txt', '/'],
		)
	} finally {
		server.close()
	}
})

test('a server with no secret set refuses everything, even an empty secret header', async () => {
	const { server, post } = await start('')
	try {
		assert.equal((await post(LIST)).status, 401)
		assert.equal((await post(LIST, { 'x-access-secret': '' })).status, 401)
	} finally {
		server.close()
	}
	assert.equal(secretMatches('', {}), false)
	assert.equal(secretMatches('', { 'x-access-secret': '' }), false)
	assert.equal(secretMatches('abc', { 'x-access-secret': 'abc' }), true)
	assert.equal(secretMatches('abc', { 'x-access-secret': 'abd' }), false)
})

test('the health check needs no secret', async () => {
	const { server, base } = await start('right-secret')
	try {
		assert.equal((await fetch(`${base}/health`)).status, 200)
	} finally {
		server.close()
	}
})
