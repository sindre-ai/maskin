import { request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'
import type { Database } from '@maskin/db'
import { integrations } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { pullRequestFromMergePath, recordMerge } from '../lib/action-decision-record'
import { isSignedDownloadUrl } from '../lib/integrations/github-download-hosts'
import {
	type GithubProxyPath,
	gateGithubRequest,
	parseGithubProxyPath,
} from '../lib/integrations/github-proxy'
import { TokenManager } from '../lib/integrations/oauth/token-manager'
import { getProvider } from '../lib/integrations/registry'
import { logger } from '../lib/logger'
import type { IntegrationConfig } from '../lib/types'

/**
 * POST/GET /api/github-proxy/*
 *
 * The one path from an agent's container to GitHub. The installation token is minted here, held
 * here for the life of the request, and added to the upstream request; it is never returned to
 * the caller and never enters the container (mandates spec, task 11).
 *
 * The container reaches this through a loopback forwarder that carries the agent's own API key.
 * Git uses /git/<owner>/<repo>/... and the GitHub MCP server uses the Enterprise-style
 * /api/v3, /api/graphql, /api/uploads and /raw paths. Reads need the integration at read or
 * above. Writes are decided with the agent's access, the mandate rows and any pilot hold before
 * anything reaches GitHub.
 */

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType?: string
		maskinSessionId?: string
	}
}

const app = new Hono<Env>()

const PROXY_PREFIX = '/api/github-proxy'

/** The upstream host for each kind of proxied path. Fixed: the request can never point it elsewhere. */
const UPSTREAM_ORIGINS = {
	git: 'https://github.com',
	api: 'https://api.github.com',
	graphql: 'https://api.github.com',
	uploads: 'https://uploads.github.com',
	raw: 'https://raw.githubusercontent.com',
} as const

const FORWARDED_REQUEST_HEADERS = [
	'accept',
	'content-type',
	'git-protocol',
	'if-none-match',
	'if-modified-since',
	'range',
	'user-agent',
	'x-github-api-version',
]

const FORWARDED_RESPONSE_HEADERS = [
	'accept-ranges',
	'cache-control',
	'content-encoding',
	'content-length',
	'content-type',
	'etag',
	'last-modified',
	'link',
	'location',
	'retry-after',
	'x-accepted-github-permissions',
	'x-oauth-scopes',
	'x-ratelimit-limit',
	'x-ratelimit-remaining',
	'x-ratelimit-reset',
]

/** GraphQL is the one path whose write-ness is in the body, so its body is read (bounded). */
const GRAPHQL_BODY_LIMIT_BYTES = 1_000_000

/** Installation tokens last an hour. Re-mint a little before, and never per request. */
const TOKEN_CACHE_MS = 50 * 60 * 1000
const tokenCache = new Map<string, { token: string; expiresAt: number }>()

async function installationToken(
	db: Database,
	integration: typeof integrations.$inferSelect,
): Promise<string> {
	const cached = tokenCache.get(integration.id)
	if (cached && cached.expiresAt > Date.now()) return cached.token
	const token = await new TokenManager().getValidToken(db, integration.id, getProvider('github'))
	tokenCache.set(integration.id, { token, expiresAt: Date.now() + TOKEN_CACHE_MS })
	return token
}

/** The workspace's GitHub integration for one owner login, or null. */
async function integrationForOwner(
	db: Database,
	workspaceId: string,
	owner: string | null,
): Promise<typeof integrations.$inferSelect | null> {
	const rows = await db
		.select()
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, 'github'),
				eq(integrations.status, 'active'),
			),
		)
	if (rows.length === 0) return null
	if (owner) {
		const found = rows.find((row) => {
			const config = (row.config as IntegrationConfig | null) ?? {}
			return (config.owner_login ?? '').toLowerCase() === owner
		})
		if (found) return found
		return null
	}
	// A path with no owner (GET /user, /installation) can only be answered when there is one
	// installation to answer as.
	return rows.length === 1 ? (rows[0] ?? null) : null
}

function pathAfterPrefix(path: string): string | null {
	if (path === PROXY_PREFIX) return '/'
	if (path.startsWith(`${PROXY_PREFIX}/`)) return path.slice(PROXY_PREFIX.length)
	// Hono may hand the sub-app a path that already excludes the mount.
	return path.startsWith('/') ? path : null
}

function upstreamUrl(parsed: GithubProxyPath, search: string): string {
	const origin = UPSTREAM_ORIGINS[parsed.target]
	return `${origin}${parsed.upstreamPath}${search}`
}

/**
 * Rewrites a GitHub redirect back through the proxy, so a renamed repo does not escape it. A
 * pre-signed log or artifact download link is passed on unchanged: it holds no GitHub credential,
 * and without it the Actions logs endpoint answers with no download address at all.
 */
function proxiedLocation(location: string | undefined): string | undefined {
	if (!location) return location
	if (isSignedDownloadUrl(location)) return location
	try {
		const url = new URL(location)
		if (url.hostname === 'github.com') return `${PROXY_PREFIX}/git${url.pathname}${url.search}`
		if (url.hostname === 'api.github.com') {
			return `${PROXY_PREFIX}/api/v3${url.pathname}${url.search}`
		}
	} catch {
		return undefined
	}
	return undefined
}

function readBody(request: Request): Promise<Buffer | null> {
	const stream = request.body
	if (!stream) return Promise.resolve(null)
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = []
		let size = 0
		const reader = stream.getReader()
		const pump = (): void => {
			reader.read().then(({ done, value }) => {
				if (done) {
					resolve(Buffer.concat(chunks))
					return
				}
				size += value.byteLength
				if (size > GRAPHQL_BODY_LIMIT_BYTES) {
					reader.cancel().catch(() => {})
					reject(new Error('Request body too large'))
					return
				}
				chunks.push(Buffer.from(value))
				pump()
			}, reject)
		}
		pump()
	})
}

function refusalResponse(
	message: string,
	parsed: GithubProxyPath,
	method: string,
	search: string,
): Response {
	if (parsed.target !== 'git') {
		return new Response(message, {
			status: 403,
			headers: { 'content-type': 'text/plain; charset=utf-8' },
		})
	}
	// Git shows a bare 403 as "The requested URL returned error", which hides the cause. A
	// pkt-line starting with ERR in the smart-HTTP answer is printed by git as the remote's
	// message, so the agent sees why the push was held or refused.
	const receive =
		parsed.upstreamPath.includes('git-receive-pack') ||
		new URLSearchParams(search).get('service') === 'git-receive-pack'
	const service = receive ? 'receive-pack' : 'upload-pack'
	const payload = `ERR ${message}`
	const packet = `${(payload.length + 4).toString(16).padStart(4, '0')}${payload}0000`
	const kind = method === 'GET' ? 'advertisement' : 'result'
	return new Response(packet, {
		status: 200,
		headers: { 'content-type': `application/x-git-${service}-${kind}` },
	})
}

app.all('/*', async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const workspaceId = c.req.header('x-workspace-id')
	const sessionId = c.get('maskinSessionId')

	if (!workspaceId) {
		return c.json({ error: 'Missing X-Workspace-Id header' }, 400)
	}
	// The proxy exists for agent containers. A person has their own GitHub connection and must
	// never be able to use this route to act as an installation.
	if (c.get('actorType') !== 'agent') {
		return c.json({ error: 'The GitHub proxy is for agent sessions only' }, 403)
	}

	const pathname = pathAfterPrefix(c.req.path)
	const parsed = pathname ? parseGithubProxyPath(pathname) : null
	if (!parsed) return c.json({ error: 'Not a GitHub proxy path' }, 404)

	const headerOwner = c.req.header('x-github-owner')?.trim().toLowerCase() || null
	const owner = headerOwner ?? parsed.owner
	const integration = await integrationForOwner(db, workspaceId, owner)
	if (!integration) {
		logger.warn('GitHub proxy: no installation for this request', {
			workspaceId,
			actorId,
			owner,
			target: parsed.target,
		})
		return c.json(
			{
				error: owner
					? `This workspace has no GitHub installation for ${owner}`
					: 'This workspace has more than one GitHub installation, so the request must name an owner',
			},
			404,
		)
	}

	let graphqlBody: Buffer | null = null
	if (parsed.target === 'graphql') {
		try {
			graphqlBody = await readBody(c.req.raw)
		} catch {
			return c.json({ error: 'GraphQL body is too large' }, 413)
		}
	}

	const search = new URL(c.req.url).search
	const gate = await gateGithubRequest({
		db,
		workspaceId,
		actorId,
		integrationId: integration.id,
		sessionId,
		method: c.req.method,
		path: parsed,
		search,
		graphqlBody: graphqlBody?.toString('utf8') ?? null,
	})
	if (!gate.ok) {
		logger.info('GitHub proxy held or refused a request', {
			workspaceId,
			actorId,
			integrationId: integration.id,
			target: parsed.target,
			method: c.req.method,
		})
		return refusalResponse(gate.message, parsed, c.req.method, search)
	}

	let token: string
	try {
		token = await installationToken(db, integration)
	} catch (err) {
		logger.warn('GitHub proxy could not mint an installation token', {
			workspaceId,
			integrationId: integration.id,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return c.json(
			{
				error:
					'GitHub is not reachable right now: the installation token could not be minted. Nothing was done.',
			},
			502,
		)
	}

	const requestHeaders: Record<string, string> = {}
	for (const name of FORWARDED_REQUEST_HEADERS) {
		const value = c.req.header(name)
		if (value) requestHeaders[name] = value
	}
	requestHeaders.authorization =
		parsed.target === 'git'
			? `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`
			: `Bearer ${token}`
	requestHeaders['user-agent'] ||= 'maskin-github-proxy'
	// Ask for identity encoding: the response is piped byte for byte, so nothing is re-encoded.
	requestHeaders['accept-encoding'] = 'identity'

	const target = upstreamUrl(parsed, search)

	const upstream = await new Promise<{
		status: number
		headers: Record<string, string | string[] | undefined>
		stream: Readable
	}>((resolve, reject) => {
		const req = httpsRequest(target, { method: c.req.method, headers: requestHeaders }, (res) => {
			resolve({ status: res.statusCode ?? 502, headers: res.headers, stream: res })
		})
		req.setTimeout(10 * 60 * 1000, () => req.destroy(new Error('Upstream timeout')))
		req.on('error', reject)
		const body = parsed.target === 'graphql' ? graphqlBody : null
		if (body) {
			req.end(body)
			return
		}
		if (c.req.raw.body) {
			Readable.fromWeb(c.req.raw.body as unknown as import('node:stream/web').ReadableStream).pipe(
				req,
			)
			return
		}
		req.end()
	}).catch((err: unknown) => {
		logger.warn('GitHub proxy upstream request failed', {
			workspaceId,
			integrationId: integration.id,
			target: parsed.target,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return null
	})
	if (!upstream) {
		return new Response('GitHub did not answer. Nothing was done. Try again shortly.', {
			status: 502,
			headers: { 'content-type': 'text/plain; charset=utf-8' },
		})
	}

	const headers = new Headers()
	for (const name of FORWARDED_RESPONSE_HEADERS) {
		const value = upstream.headers[name]
		if (typeof value === 'string') headers.set(name, value)
		else if (Array.isArray(value)) headers.set(name, value.join(', '))
	}
	if (headers.has('location')) {
		const rewritten = proxiedLocation(headers.get('location') ?? undefined)
		if (rewritten) headers.set('location', rewritten)
		else headers.delete('location')
	}

	// A merge GitHub accepted leaves a decision record, written here from what was done. It never
	// fails the call: the merge has happened and the answer goes back as it is.
	if (upstream.status >= 200 && upstream.status < 300 && c.req.method === 'PUT') {
		const pullRequest = pullRequestFromMergePath(parsed.upstreamPath)
		if (pullRequest) {
			await recordMerge(db, { workspaceId, actorId, sessionId, pullRequest })
		}
	}

	// 204 and 304 must not carry a body.
	if (upstream.status === 204 || upstream.status === 304) {
		upstream.stream.resume()
		return new Response(null, { status: upstream.status, headers })
	}

	return new Response(
		Readable.toWeb(upstream.stream) as unknown as ConstructorParameters<typeof Response>[0],
		{
			status: upstream.status,
			headers,
		},
	)
})

export default app
