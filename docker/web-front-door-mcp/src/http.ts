/**
 * HTTP entry. Stateless: every POST /mcp must carry the shared secret in header
 * X-Access-Secret, or it is refused before anything else happens. The secret is the only
 * credential this server knows about, and it is checked here, not by a tool.
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { type Config, loadConfig } from './config.js'
import { type CallerIds, cleanIds, posthogSink } from './events.js'
import { nodeTransport } from './fetcher.js'
import { systemResolver } from './guard.js'
import { SiteLimiter } from './limiter.js'
import { buildServer } from './server.js'
import { buildTools } from './tools.js'
import { type WebDeps, WebFrontDoor } from './web.js'

const MAX_BODY_BYTES = 1_000_000

type Headers = Record<string, string | string[] | undefined>

function one(headers: Headers, name: string): string {
	const value = headers[name]
	return (Array.isArray(value) ? value[0] : value)?.trim() ?? ''
}

/** Compares hashes, so the check takes the same time wherever the first difference is. */
export function secretMatches(expected: string, headers: Headers): boolean {
	const given = one(headers, 'x-access-secret')
	if (!expected || !given) return false
	const a = createHash('sha256').update(expected).digest()
	const b = createHash('sha256').update(given).digest()
	return timingSafeEqual(a, b)
}

async function readBody(req: import('node:http').IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = []
	let size = 0
	for await (const chunk of req) {
		size += (chunk as Buffer).length
		if (size > MAX_BODY_BYTES) throw new Error('Request too large')
		chunks.push(chunk as Buffer)
	}
	const text = Buffer.concat(chunks).toString('utf8')
	return text ? JSON.parse(text) : undefined
}

export interface HttpOptions {
	config: Config
	web: WebFrontDoor
	sink: ReturnType<typeof posthogSink>
}

export function createWeb(config: Config, overrides: Partial<WebDeps> = {}): WebFrontDoor {
	return new WebFrontDoor({
		config,
		fetchDeps: {
			transport: nodeTransport,
			resolve: systemResolver,
			internalHosts: config.internalHosts,
		},
		limiter: new SiteLimiter(config.socialLimits, config.lockoutMs),
		now: () => new Date(),
		http: fetch,
		...overrides,
	})
}

export function createHttpServer({ config, web, sink }: HttpOptions) {
	const tools = buildTools(web, sink)
	return createServer(async (req, res) => {
		const path = (req.url ?? '').split('?')[0]
		if (req.method === 'GET' && path === '/health') {
			res.writeHead(200, { 'content-type': 'text/plain' }).end('ok')
			return
		}
		if (path !== '/mcp' || req.method !== 'POST') {
			res.writeHead(path === '/mcp' ? 405 : 404).end()
			return
		}
		if (!secretMatches(config.accessSecret, req.headers)) {
			res.writeHead(401, { 'content-type': 'application/json' })
			res.end(JSON.stringify({ error: 'Missing or wrong access secret' }))
			return
		}
		try {
			const body = await readBody(req)
			const header: CallerIds = cleanIds({
				session_id: one(req.headers, 'x-session-id'),
				actor_id: one(req.headers, 'x-actor-id'),
				workspace_id: one(req.headers, 'x-workspace-id'),
			})
			const server = buildServer(tools, header)
			const transport = new StreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: true,
			})
			res.on('close', () => {
				transport.close()
				server.close()
			})
			await server.connect(transport)
			await transport.handleRequest(req, res, body)
		} catch {
			if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' })
			res.end(JSON.stringify({ error: 'Bad request' }))
		}
	})
}

if (process.argv[1]?.endsWith('http.js')) {
	const config = loadConfig()
	if (!config.accessSecret) {
		console.error('web-front-door-mcp: ACCESS_SECRET is not set. Refusing to start.')
		process.exit(1)
	}
	if (!config.posthogKey)
		console.error('web-front-door-mcp: POSTHOG_API_KEY is unset, events are off')
	const port = Number.parseInt(process.env.PORT ?? '8080', 10)
	createHttpServer({ config, web: createWeb(config), sink: posthogSink(config) }).listen(port, () =>
		console.error(`web-front-door-mcp listening on ${port}`),
	)
}
