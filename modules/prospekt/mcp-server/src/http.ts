/**
 * HTTP entry. Stateless: every POST /mcp must carry the shared secret in header
 * X-Access-Secret, or it is refused before anything else happens. The register login lives in
 * this server's settings and is never sent to, or returned to, a caller.
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { type Config, loadConfig } from './config.js'
import { CvrFeed } from './cvr.js'
import { type CallerIds, cleanIds, posthogSink } from './events.js'
import { buildServer } from './server.js'
import { buildTools } from './tools.js'

const MAX_BODY_BYTES = 100_000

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
	feed: CvrFeed
	sink: ReturnType<typeof posthogSink>
}

export function createHttpServer({ config, feed, sink }: HttpOptions) {
	const tools = buildTools(feed, sink)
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
		console.error('virk-cvr-mcp: ACCESS_SECRET is not set. Refusing to start.')
		process.exit(1)
	}
	if (!config.cvrUsername || !config.cvrPassword) {
		console.error('virk-cvr-mcp: CVR_USERNAME or CVR_PASSWORD is unset, register calls will fail')
	}
	if (!config.posthogKey) console.error('virk-cvr-mcp: POSTHOG_API_KEY is unset, events are off')
	const feed = new CvrFeed({
		baseUrl: config.cvrBaseUrl,
		username: config.cvrUsername,
		password: config.cvrPassword,
	})
	const port = Number.parseInt(process.env.PORT ?? '8080', 10)
	createHttpServer({ config, feed, sink: posthogSink(config) }).listen(port, () =>
		console.error(`virk-cvr-mcp listening on ${port}`),
	)
}
