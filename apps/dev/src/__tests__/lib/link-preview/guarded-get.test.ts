import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
	GUARDED_GET_MAX_REDIRECTS,
	type GuardedGetOptions,
	guardedGet,
} from '../../../lib/link-preview/guarded-get'

const PUBLIC = '93.184.216.34'
const PAGE: GuardedGetOptions = {
	accept: ['text/html'],
	maxBytes: 1024,
	overLimit: 'truncate',
	timeoutMs: 1000,
}
const answer =
	(...addresses: string[]) =>
	async () =>
		addresses

let server: Server
let port = 0
let hits: string[] = []

beforeAll(async () => {
	server = createServer((req, res) => {
		hits.push(req.url ?? '')
		const path = req.url ?? ''
		if (path.startsWith('/redirect/')) {
			const n = Number(path.split('/')[2])
			res.writeHead(302, { Location: n > 0 ? `/redirect/${n - 1}` : '/page' })
			return res.end()
		}
		if (path === '/to-private') {
			res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' })
			return res.end()
		}
		if (path === '/to-private-name') {
			res.writeHead(302, { Location: 'http://internal.example.test/secret' })
			return res.end()
		}
		if (path === '/json') {
			res.writeHead(200, { 'Content-Type': 'application/json' })
			return res.end('{"a":1}')
		}
		if (path === '/svg') {
			res.writeHead(200, { 'Content-Type': 'image/svg+xml' })
			return res.end('<svg/>')
		}
		if (path === '/big') {
			res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
			return res.end('x'.repeat(5000))
		}
		if (path === '/slow') {
			res.writeHead(200, { 'Content-Type': 'text/html' })
			return res.write('<html>')
		}
		if (path === '/gz') {
			res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' })
			return res.end('nope')
		}
		if (path === '/login') {
			res.writeHead(401, { 'Content-Type': 'text/html' })
			return res.end('sign in')
		}
		res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
		res.end(
			`<html><title>ok</title>${req.headers.cookie ?? ''}${req.headers.authorization ?? ''}</html>`,
		)
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
	port = (server.address() as AddressInfo).port
})

afterAll(() => {
	server.closeAllConnections()
	server.close()
})

// The local server stands in for a public host: the name is checked as public, the dial goes local.
const open = (path: string) => `http://example.test${path}`
const deps = (...addresses: string[]) => ({
	resolve: answer(...(addresses.length ? addresses : [PUBLIC])),
	dialAddress: '127.0.0.1',
	dialPort: port,
})

describe('guardedGet', () => {
	it('reads a public page once, resolving the name once, and sends no cookie or sign-in', async () => {
		let lookups = 0
		const got = await guardedGet(open('/page'), PAGE, {
			...deps(),
			resolve: async () => {
				lookups++
				return [PUBLIC]
			},
		})
		expect(lookups).toBe(1)
		expect(got.ok).toBe(true)
		if (got.ok) {
			expect(got.body.toString()).toContain('<title>ok</title>')
			expect(got.body.toString()).not.toMatch(/cookie|authorization/i)
			expect(got.truncated).toBe(false)
		}
	})

	it('refuses any port but 80 and 443', async () => {
		for (const raw of ['http://example.test:8080/', 'https://example.test:8443/x']) {
			expect(await guardedGet(raw, PAGE, deps())).toEqual({ ok: false, reason: 'port_not_allowed' })
		}
		expect((await guardedGet('http://example.test:80/page', PAGE, deps())).ok).toBe(true)
	})

	it('refuses other schemes and a login in the address', async () => {
		for (const raw of ['ftp://example.test/a', 'file:///etc/passwd', 'javascript:alert(1)']) {
			expect(await guardedGet(raw, PAGE, deps())).toEqual({
				ok: false,
				reason: 'scheme_not_allowed',
			})
		}
		expect(await guardedGet('http://u:p@example.test/', PAGE, deps())).toEqual({
			ok: false,
			reason: 'invalid_address',
		})
	})

	it('refuses private, loopback, link-local and cloud metadata addresses before any connection', async () => {
		hits = []
		for (const raw of [
			'http://127.0.0.1/',
			'http://localhost/',
			'http://10.0.0.5/',
			'http://192.168.1.1/',
			'http://169.254.169.254/latest/meta-data/',
			'http://[::1]/',
			'http://[::ffff:7f00:1]/',
			'http://2130706433/',
		]) {
			const got = await guardedGet(raw, PAGE, { ...deps(), resolve: answer('127.0.0.1') })
			expect(got, raw).toEqual({ ok: false, reason: 'host_not_public' })
		}
		expect(hits).toEqual([])
	})

	it('refuses a name that resolves to a private address, even next to a public one', async () => {
		hits = []
		for (const addresses of [['10.1.2.3'], [PUBLIC, '10.1.2.3'], ['64:ff9b::a9fe:a9fe']]) {
			expect(await guardedGet(open('/page'), PAGE, deps(...addresses))).toEqual({
				ok: false,
				reason: 'host_not_public',
			})
		}
		expect(await guardedGet(open('/page'), PAGE, { ...deps(), resolve: answer() })).toEqual({
			ok: false,
			reason: 'host_not_found',
		})
		expect(hits).toEqual([])
	})

	it('follows redirects up to 3 and refuses the 4th', async () => {
		expect(
			(await guardedGet(open(`/redirect/${GUARDED_GET_MAX_REDIRECTS - 1}`), PAGE, deps())).ok,
		).toBe(true)
		expect(
			await guardedGet(open(`/redirect/${GUARDED_GET_MAX_REDIRECTS + 1}`), PAGE, deps()),
		).toEqual({
			ok: false,
			reason: 'too_many_redirects',
		})
	})

	it('refuses a redirect to a private address, by number or by a name that resolves to one', async () => {
		hits = []
		expect(await guardedGet(open('/to-private'), PAGE, deps())).toEqual({
			ok: false,
			reason: 'host_not_public',
		})
		const byName = {
			...deps(),
			resolve: async (h: string) => (h === 'internal.example.test' ? ['10.0.0.9'] : [PUBLIC]),
		}
		expect(await guardedGet(open('/to-private-name'), PAGE, byName)).toEqual({
			ok: false,
			reason: 'host_not_public',
		})
		// Only the first hop of each ever reached a server.
		expect(hits).toEqual(['/to-private', '/to-private-name'])
	})

	it('refuses an answer that is not an accepted type, before reading it', async () => {
		expect(await guardedGet(open('/json'), PAGE, deps())).toEqual({
			ok: false,
			reason: 'type_not_accepted',
		})
		const image = { ...PAGE, accept: ['image/png', 'image/jpeg'] }
		expect(await guardedGet(open('/svg'), image, deps())).toEqual({
			ok: false,
			reason: 'type_not_accepted',
		})
	})

	it('refuses an encoded body, an error status and a page that needs a login', async () => {
		expect(await guardedGet(open('/gz'), PAGE, deps())).toEqual({
			ok: false,
			reason: 'encoded_body',
		})
		expect(await guardedGet(open('/login'), PAGE, deps())).toEqual({
			ok: false,
			reason: 'status_not_ok',
		})
	})

	it('keeps the first maxBytes of a long page, and refuses a picture over its limit', async () => {
		const page = await guardedGet(open('/big'), PAGE, deps())
		expect(page.ok && page.body.length).toBe(1024)
		expect(page.ok && page.truncated).toBe(true)
		const picture = { ...PAGE, accept: ['text/html'], overLimit: 'refuse' as const }
		expect(await guardedGet(open('/big'), picture, deps())).toEqual({
			ok: false,
			reason: 'too_large',
		})
	})

	it('gives up on a page that does not finish within the time limit', async () => {
		expect(await guardedGet(open('/slow'), { ...PAGE, timeoutMs: 200 }, deps())).toEqual({
			ok: false,
			reason: 'timeout',
		})
	})
})
