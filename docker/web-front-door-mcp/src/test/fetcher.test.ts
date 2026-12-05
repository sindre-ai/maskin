import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { guardedFetch, nodeTransport } from '../fetcher.js'
import { RefusedError } from '../guard.js'
import { PUBLIC_IP, redirect, rig } from './helpers.js'

function deps(r: ReturnType<typeof rig>) {
	return r.web as unknown as { deps: { fetchDeps: Parameters<typeof guardedFetch>[1] } }
}
const fetchDeps = (r: ReturnType<typeof rig>) => deps(r).deps.fetchDeps

test('a redirect to the cloud metadata address is refused and never requested', async () => {
	const r = rig({
		'https://example.com/go': redirect('http://169.254.169.254/latest/meta-data/'),
	})
	await assert.rejects(() => guardedFetch('https://example.com/go', fetchDeps(r)), RefusedError)
	assert.deepEqual(
		r.seen.map((s) => s.url.hostname),
		['example.com'],
	)
})

test('a redirect to a name that points at a private address is refused', async () => {
	const r = rig(
		{ 'https://example.com/go': redirect('https://sneaky.example.net/x') },
		{
			resolve: async (host) => [
				{ address: host === 'sneaky.example.net' ? '10.0.0.5' : PUBLIC_IP, family: 4 },
			],
		},
	)
	await assert.rejects(() => guardedFetch('https://example.com/go', fetchDeps(r)), RefusedError)
	assert.equal(r.seen.length, 1)
})

test('a redirect to localhost or a relative path is checked the same way', async () => {
	const r = rig({
		'https://example.com/a': redirect('/b'),
		'https://example.com/b': redirect('http://localhost/admin'),
	})
	await assert.rejects(() => guardedFetch('https://example.com/a', fetchDeps(r)), RefusedError)
})

test('public redirects are followed and listed, and the loop is capped', async () => {
	const ok = rig({
		'https://example.com/a': redirect('https://www.example.com/b', 301),
		'https://www.example.com/b': { status: 200, body: new Uint8Array([1]) },
	})
	const result = await guardedFetch('https://example.com/a', fetchDeps(ok))
	assert.equal(result.finalUrl.toString(), 'https://www.example.com/b')
	assert.deepEqual(result.redirects, ['https://example.com/a'])

	const loop = rig({ 'https://example.com/a': redirect('https://example.com/a') })
	await assert.rejects(
		() => guardedFetch('https://example.com/a', fetchDeps(loop)),
		/Too many redirects/,
	)
})

test('requests carry a fixed set of headers: no cookie, no authorization', async () => {
	const r = rig({ 'https://example.com/': { status: 200 } })
	await guardedFetch('https://example.com/', fetchDeps(r))
	const names = Object.keys(r.seen[0]?.headers ?? {}).sort()
	assert.deepEqual(names, ['accept', 'accept-encoding', 'accept-language', 'host', 'user-agent'])
})

test('the real transport connects to the address it was given, and unpacks gzip', async () => {
	const server = createServer((req, res) => {
		res.writeHead(200, {
			'content-type': 'text/plain',
			'content-encoding': 'gzip',
			'x-host': req.headers.host ?? '',
		})
		res.end(gzipSync('hello from the pinned address'))
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
	const port = (server.address() as AddressInfo).port
	try {
		const response = await nodeTransport({
			url: new URL(`http://not-a-real-name.invalid:${port}/`),
			address: { address: '127.0.0.1', family: 4 },
			headers: { host: `not-a-real-name.invalid:${port}` },
			maxBytes: 1000,
			timeoutMs: 2000,
		})
		assert.equal(Buffer.from(response.body).toString(), 'hello from the pinned address')
		assert.equal(response.headers['x-host'], `not-a-real-name.invalid:${port}`)
		await assert.rejects(
			() =>
				nodeTransport({
					url: new URL(`http://not-a-real-name.invalid:${port}/`),
					address: { address: '127.0.0.1', family: 4 },
					headers: {},
					maxBytes: 5,
					timeoutMs: 2000,
				}),
			/too large/,
		)
	} finally {
		server.close()
	}
})
