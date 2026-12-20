#!/usr/bin/env node
// Loopback forwarder from an agent container to Maskin's GitHub proxy.
//
// It holds no GitHub token. It carries the agent's own API key, which the container already has,
// to `${MASKIN_API_URL}/api/github-proxy/...`. Maskin mints the installation token, adds it, and
// decides every write. Git reaches it through a URL rewrite (agent-run.sh) and the GitHub MCP
// server through GITHUB_HOST=http://127.0.0.1:<port>, which the binary reads as a GitHub
// Enterprise host and so asks for /api/v3, /api/graphql, /api/uploads and /raw.
//
// One process per installation (one owner), because the binary has no way to name the owner.
//
// Usage: node /github-proxy-forwarder.cjs --port 47110 --owner sindre-ai

const http = require('node:http')
const https = require('node:https')

const args = process.argv.slice(2)
function arg(name) {
	const i = args.indexOf(`--${name}`)
	return i >= 0 ? args[i + 1] : undefined
}

const port = Number(arg('port'))
const owner = String(arg('owner') || '')
const apiUrl = process.env.MASKIN_API_URL || ''
const apiKey = process.env.MASKIN_API_KEY || ''
const workspaceId = process.env.MASKIN_WORKSPACE_ID || ''
const sessionId = process.env.SESSION_ID || ''

if (!Number.isInteger(port) || port < 1 || port > 65535) {
	console.error('[system] github-proxy-forwarder: invalid --port')
	process.exit(1)
}
if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(owner)) {
	console.error('[system] github-proxy-forwarder: invalid --owner')
	process.exit(1)
}
if (!apiUrl || !apiKey) {
	console.error('[system] github-proxy-forwarder: MASKIN_API_URL and MASKIN_API_KEY are required')
	process.exit(1)
}
if (!/^https?:\/\//.test(apiUrl)) {
	console.error('[system] github-proxy-forwarder: MASKIN_API_URL is not an http(s) URL')
	process.exit(1)
}

const FORWARDED_REQUEST_HEADERS = [
	'accept',
	'accept-encoding',
	'content-type',
	'content-length',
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

/** The path Maskin should see, or null when this is not one the proxy fronts. */
function mappedPath(pathname) {
	if (pathname === '/api/v3' || pathname.startsWith('/api/v3/')) {
		return `/api/github-proxy${pathname}`
	}
	if (pathname === '/api/graphql') return '/api/github-proxy/api/graphql'
	if (pathname === '/api/uploads' || pathname.startsWith('/api/uploads/')) {
		return `/api/github-proxy${pathname}`
	}
	if (pathname === '/raw' || pathname.startsWith('/raw/')) {
		return `/api/github-proxy${pathname}`
	}
	if (pathname.startsWith('/git/')) return `/api/github-proxy${pathname}`
	return null
}

function reply(res, status, text) {
	res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
	res.end(text)
}

const server = http.createServer((req, res) => {
	let parsed
	try {
		parsed = new URL(req.url, 'http://127.0.0.1')
	} catch {
		reply(res, 400, 'Bad request')
		return
	}
	const targetPath = mappedPath(parsed.pathname)
	if (!targetPath) {
		reply(res, 404, 'Not a proxied GitHub path')
		return
	}

	// The query string is not decoration: git names upload-pack or receive-pack in it, and the
	// gate reads that to tell a fetch from a push.
	const target = new URL(`${targetPath}${parsed.search}`, apiUrl)
	const headers = { host: target.host }
	for (const name of FORWARDED_REQUEST_HEADERS) {
		const value = req.headers[name]
		if (typeof value === 'string' && value.length > 0) headers[name] = value
	}
	headers.authorization = `Bearer ${apiKey}`
	if (workspaceId) headers['x-workspace-id'] = workspaceId
	if (sessionId) headers['x-maskin-session-id'] = sessionId
	headers['x-github-owner'] = owner
	// The MCP server sends its placeholder token; never let any client auth reach Maskin.
	headers['accept-encoding'] = req.headers['accept-encoding'] || 'identity'

	const transport = target.protocol === 'https:' ? https : http
	const upstream = transport.request(target, { method: req.method, headers }, (upstreamRes) => {
		const out = {}
		for (const name of FORWARDED_RESPONSE_HEADERS) {
			const value = upstreamRes.headers[name]
			if (typeof value === 'string') out[name] = value
		}
		// Maskin rewrites a GitHub redirect to its own proxy path. On this side the same
		// redirect has to stay on the loopback address, so the client follows it here.
		if (typeof out.location === 'string' && out.location.startsWith('/api/github-proxy/')) {
			out.location = out.location.slice('/api/github-proxy'.length)
		}
		res.writeHead(upstreamRes.statusCode || 502, out)
		upstreamRes.pipe(res)
	})
	upstream.setTimeout(15 * 60 * 1000, () => upstream.destroy(new Error('upstream timeout')))
	upstream.on('error', (err) => {
		console.error(`[system] github-proxy-forwarder: upstream error for ${owner}: ${err.name}`)
		if (!res.headersSent)
			reply(res, 502, 'Maskin did not answer. Nothing was done. Try again shortly.')
		else res.end()
	})
	req.pipe(upstream)
})

server.on('error', (err) => {
	console.error(
		`[system] github-proxy-forwarder: cannot listen on 127.0.0.1:${port}: ${err.message}`,
	)
	process.exit(1)
})

server.listen(port, '127.0.0.1', () => {
	console.log(`[system] GitHub proxy forwarder for ${owner} on 127.0.0.1:${port}`)
})

function shutdown() {
	server.close(() => process.exit(0))
	setTimeout(() => process.exit(0), 2000).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
