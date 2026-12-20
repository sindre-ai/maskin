import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { type IncomingMessage, type Server, createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'

const forwarder = new URL(
	'../../../../docker/agent-base/github-proxy-forwarder.cjs',
	import.meta.url,
).pathname

interface Seen {
	method: string
	url: string
	headers: IncomingMessage['headers']
	body: string
}

let stub: Server | null = null
let child: ChildProcessWithoutNullStreams | null = null

afterEach(async () => {
	child?.kill('SIGTERM')
	child = null
	const server = stub
	stub = null
	await new Promise<void>((resolve) => {
		if (!server) return resolve()
		server.close(() => resolve())
	})
})

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = createServer()
		probe.listen(0, '127.0.0.1', () => {
			const { port } = probe.address() as AddressInfo
			probe.close(() => resolve(port))
		})
		probe.on('error', reject)
	})
}

async function startStub(
	respond: (req: Seen, res: import('node:http').ServerResponse) => void = (_req, res) => {
		res.writeHead(200, { 'content-type': 'application/json' })
		res.end('{"ok":true}')
	},
): Promise<{ url: string; seen: Seen[] }> {
	const seen: Seen[] = []
	const server = createServer((req, res) => {
		const chunks: Buffer[] = []
		req.on('data', (chunk: Buffer) => chunks.push(chunk))
		req.on('end', () => {
			const record: Seen = {
				method: req.method ?? '',
				url: req.url ?? '',
				headers: req.headers,
				body: Buffer.concat(chunks).toString('utf8'),
			}
			seen.push(record)
			respond(record, res)
		})
	})
	stub = server
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
	const { port } = server.address() as AddressInfo
	return { url: `http://127.0.0.1:${port}`, seen }
}

async function startForwarder(apiUrl: string, owner = 'sindre-ai'): Promise<number> {
	const port = await freePort()
	child = spawn(process.execPath, [forwarder, '--port', String(port), '--owner', owner], {
		env: {
			PATH: process.env.PATH ?? '',
			MASKIN_API_URL: apiUrl,
			MASKIN_API_KEY: 'ank_agent_key',
			MASKIN_WORKSPACE_ID: 'ws-1',
			SESSION_ID: 'sess-1',
		},
	})
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('forwarder did not start')), 5000)
		child?.stdout.on('data', (data: Buffer) => {
			if (data.toString().includes(`on 127.0.0.1:${port}`)) {
				clearTimeout(timer)
				resolve()
			}
		})
		child?.stderr.on('data', (data: Buffer) => {
			clearTimeout(timer)
			reject(new Error(data.toString()))
		})
	})
	return port
}

function call(
	port: number,
	path: string,
	init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; body: string }> {
	return new Promise((resolve, reject) => {
		const r = request(
			{ host: '127.0.0.1', port, path, method: init.method ?? 'GET', headers: init.headers },
			(res) => {
				const chunks: Buffer[] = []
				res.on('data', (chunk: Buffer) => chunks.push(chunk))
				res.on('end', () =>
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString('utf8'),
					}),
				)
			},
		)
		r.on('error', reject)
		if (init.body) r.write(init.body)
		r.end()
	})
}

describe('github-proxy-forwarder', () => {
	it('forwards an MCP API request with the agent key and the owner, never the caller token', async () => {
		const api = await startStub()
		const port = await startForwarder(api.url)
		const answer = await call(port, '/api/v3/repos/sindre-ai/maskin?state=open', {
			headers: { authorization: 'Bearer maskin-github-proxy' },
		})

		expect(answer.status).toBe(200)
		expect(api.seen).toHaveLength(1)
		const seen = api.seen[0] as Seen
		expect(seen.method).toBe('GET')
		expect(seen.url).toBe('/api/github-proxy/api/v3/repos/sindre-ai/maskin?state=open')
		expect(seen.headers.authorization).toBe('Bearer ank_agent_key')
		expect(seen.headers['x-workspace-id']).toBe('ws-1')
		expect(seen.headers['x-maskin-session-id']).toBe('sess-1')
		expect(seen.headers['x-github-owner']).toBe('sindre-ai')
	})

	it('streams a request body through', async () => {
		const api = await startStub()
		const port = await startForwarder(api.url)
		await call(port, '/api/v3/repos/sindre-ai/maskin/issues', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{"title":"x"}',
		})
		expect((api.seen[0] as Seen).body).toBe('{"title":"x"}')
		expect((api.seen[0] as Seen).headers['content-type']).toBe('application/json')
	})

	it('forwards a git path untouched', async () => {
		const api = await startStub()
		const port = await startForwarder(api.url)
		await call(port, '/git/sindre-ai/maskin.git/info/refs?service=git-upload-pack')
		expect((api.seen[0] as Seen).url).toBe(
			'/api/github-proxy/git/sindre-ai/maskin.git/info/refs?service=git-upload-pack',
		)
	})

	it('keeps a redirect on the loopback address', async () => {
		const api = await startStub((_req, res) => {
			res.writeHead(301, {
				location: '/api/github-proxy/git/sindre-ai/maskin.git/info/refs?service=git-receive-pack',
			})
			res.end()
		})
		const port = await startForwarder(api.url)
		const answer = await call(port, '/git/sindre-ai/maskin.git/info/refs?service=git-receive-pack')
		expect(answer.status).toBe(301)
		expect(answer.headers.location).toBe(
			'/git/sindre-ai/maskin.git/info/refs?service=git-receive-pack',
		)
	})

	it('answers 404 for a path the proxy does not front', async () => {
		const api = await startStub()
		const port = await startForwarder(api.url)
		const answer = await call(port, '/v1/something')
		expect(answer.status).toBe(404)
		expect(api.seen).toHaveLength(0)
	})
})
