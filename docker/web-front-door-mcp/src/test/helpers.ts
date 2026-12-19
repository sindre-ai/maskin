import type { Config } from '../config.js'
import { loadConfig } from '../config.js'
import type { CallerIds, Outcome } from '../events.js'
import type { RawResponse, Transport, TransportRequest } from '../fetcher.js'
import type { Resolver } from '../guard.js'
import { SiteLimiter } from '../limiter.js'
import { WebFrontDoor } from '../web.js'

export const PUBLIC_IP = '93.184.216.34'

export type Route =
	| Partial<RawResponse>
	| ((req: TransportRequest) => Partial<RawResponse> | Promise<Partial<RawResponse>>)

export function html(body: string, extra: Partial<RawResponse> = {}): Partial<RawResponse> {
	return {
		status: 200,
		headers: { 'content-type': 'text/html; charset=utf-8' },
		body: new TextEncoder().encode(body),
		...extra,
	}
}

export function redirect(to: string, status = 302): Partial<RawResponse> {
	return { status, headers: { location: to }, body: new Uint8Array() }
}

export interface Rig {
	web: WebFrontDoor
	seen: TransportRequest[]
	events: { outcome: Outcome; ids: CallerIds }[]
	clock: { now: number }
	config: Config
	limiter: SiteLimiter
	httpCalls: string[]
	/** The pauses the front door asked for before a retry. None of them is really waited. */
	waits: number[]
}

/** A front door with a fake network. Routes are matched on the full address, no fragment. */
export function rig(
	routes: Record<string, Route>,
	options: {
		env?: Record<string, string>
		resolve?: Resolver
		http?: typeof fetch
	} = {},
): Rig {
	// No gap between searches or reads unless a test asks for one, so the fake clock is the
	// only clock.
	const config = loadConfig({
		ACCESS_SECRET: 's',
		SEARCH_GAP_MS: '0',
		READ_GAP_MS: '0',
		...options.env,
	})
	const waits: number[] = []
	const seen: TransportRequest[] = []
	const clock = { now: Date.parse('2026-12-01T10:00:00Z') }
	const transport: Transport = async (req) => {
		seen.push(req)
		const route = routes[req.url.toString()]
		if (!route) return { status: 404, headers: {}, body: new Uint8Array() }
		const part = typeof route === 'function' ? await route(req) : route
		return { status: 200, headers: {}, body: new Uint8Array(), ...part }
	}
	const limiter = new SiteLimiter(config.socialLimits, config.lockoutMs, () => clock.now)
	const httpCalls: string[] = []
	const http: typeof fetch =
		options.http ??
		((async (url: string) => {
			httpCalls.push(String(url))
			return new Response('{}', { status: 200 })
		}) as typeof fetch)
	const web = new WebFrontDoor({
		config,
		limiter,
		now: () => new Date(clock.now),
		http,
		sleep: async (ms) => {
			waits.push(ms)
		},
		fetchDeps: {
			transport,
			internalHosts: config.internalHosts,
			resolve: options.resolve ?? (async () => [{ address: PUBLIC_IP, family: 4 }]),
		},
	})
	return { web, seen, events: [], clock, config, limiter, httpCalls, waits }
}

export const LINKEDIN_PAGE = `<html><head><title>Jane Doe - Sales Lead - Acme | LinkedIn</title>
<meta property="og:title" content="Jane Doe - Sales Lead - Acme | LinkedIn">
<meta property="og:description" content="Experience: Acme · Location: Copenhagen · 500+ connections">
<script type="application/ld+json">{"@graph":[{"@type":"Person","name":"Jane Doe","jobTitle":["Sales Lead"],"worksFor":[{"@type":"Organization","name":"Acme"}],"address":{"addressLocality":"Copenhagen, Denmark"}}]}</script>
</head><body>${'secret profile text '.repeat(50)}</body></html>`

export const FACEBOOK_PAGE = `<html><head>
<meta property="og:title" content="Acme Shop | Facebook">
<meta property="og:description" content="Acme Shop, Aarhus. 12,345 likes · 1.2K followers · 40 talking about this"></head><body>posts and comments here</body></html>`

export const WALL_PAGE =
	'<html><head><title>Sign Up | LinkedIn</title></head><body>Join now</body></html>'

export const PDF = new TextEncoder().encode(`%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 44>>stream
BT /F1 12 Tf 20 100 Td (Hello PDF world) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R/Size 6>>
%%EOF`)
