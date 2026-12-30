import { createHash } from 'node:crypto'
import { validateApiKey } from '@maskin/auth'
import { getMcpForwardMarker, isMcpOAuthEnabled, resolveMcpCredential } from '@maskin/auth/mcp'
import type { Database } from '@maskin/db'
import { actors } from '@maskin/db/schema'
import {
	READ_TOOL_NAMES,
	createMcpServer,
	isToolGroupsEnabled,
	readGrantedToolGroups,
} from '@maskin/mcp'
import { OAUTH_ACCESS_TOKEN_PREFIX, resolveWebAppBaseUrl } from '@maskin/shared'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { firmLookupsAvailable } from '@prospekt/api/firm-lookup/register-adapter'
import { eq } from 'drizzle-orm'
import { type Context, Hono } from 'hono'
import { parseMcpApiError } from '../lib/analytics/file-events'
import {
	type McpClient,
	classifyMcpClient,
	oauthClientLabel,
	resolveViaClient,
} from '../lib/analytics/mcp-client'
import {
	LEGACY_HANDSHAKE_METHOD,
	MODERN_HANDSHAKE_METHOD,
	type McpEraClassification,
	classifyMcpEra,
	eraMethodOf,
} from '../lib/analytics/mcp-era'
import {
	type JsonRpcErrorLike,
	type McpMisfire,
	classifyMcpError,
	recordMcpMisfire,
	requestedShape,
} from '../lib/analytics/mcp-misfire'
import {
	type McpSessionSource,
	argKeys,
	captureMcpHandshake,
	captureMcpToolCall,
	normalizeActorType,
} from '../lib/analytics/mcp-tool-calls'
import { capturePosthogEvent } from '../lib/analytics/posthog'
import { createApiError } from '../lib/errors'
import { logger } from '../lib/logger'
import {
	type CallerClass,
	type McpRateLimiter,
	type RateLimitConfig,
	buildRejectionBody,
	costOfBody,
	createMcpRateLimiter,
	describeConfig,
	resolveRateLimitConfig,
} from '../lib/mcp-rate-limit'
import { type SeqCounter, createSeqCounter } from '../lib/mcp-trace-seq'
import { buildMcpChallenge } from '../lib/oauth-server/discovery'
import {
	DEFAULT_AGENT_TIMEZONE,
	resolvePersonTimezone,
	resolveSessionTimezone,
} from '../lib/person-timezone'
import { extractClientIp } from '../lib/trusted-proxy'

// Only `db` is set on the /mcp path — the auth middleware runs under /api/*.
type Env = {
	Variables: {
		db: Database
	}
}

const app = new Hono<Env>()

interface JsonRpcMessage {
	jsonrpc?: string
	id?: string | number | null
	method?: string
	params?: {
		name?: string
		arguments?: unknown
	}
	// The MCP SDK surfaces `tools/call` failures as `result.isError: true`
	// with the human-readable error text in `content[0].text` — not as a
	// top-level JSON-RPC `error` field. `extractError` normalizes both.
	result?: {
		isError?: boolean
		content?: Array<{ type?: string; text?: string }>
	}
	error?: JsonRpcErrorLike
}

// The sign-in challenge. Only with MASKIN_MCP_OAUTH_ENABLED on, and only for a caller that offered
// no usable credential (no Authorization header, not Bearer, or an empty bearer) or a Claude
// connector token (mat_) that does not validate. An ank_ key, valid or not, and any other bearer
// string are left alone: they reach the transport as they always have. Bearer is matched the way
// the rest of this route reads it, exactly "Bearer " (the string is forwarded to the API as is).
async function mcpAuthChallenge(c: Context<Env>) {
	const header = c.req.header('Authorization')
	const bearer = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
	let invalidToken = false
	if (bearer.trim()) {
		if (!bearer.startsWith(OAUTH_ACCESS_TOKEN_PREFIX)) return null
		if (await resolveMcpCredential(c.get('db'), bearer)) return null
		invalidToken = true
	}
	c.header('WWW-Authenticate', buildMcpChallenge({ invalidToken }))
	return c.json(
		{ jsonrpc: '2.0', error: { code: -32001, message: 'Authentication required' }, id: null },
		401,
	)
}

app.post('/', async (c) => {
	if (isMcpOAuthEnabled()) {
		const challenge = await mcpAuthChallenge(c)
		if (challenge) return challenge
	}
	const url = new URL(c.req.url, 'http://localhost')
	const apiKey = c.req.header('Authorization')?.replace('Bearer ', '') ?? ''
	const workspaceId = c.req.header('X-Workspace-Id') ?? url.searchParams.get('workspace') ?? ''
	// Resolved before the server is built so it can be threaded into telemetry:
	// the in-process MCP server would otherwise stamp its events with the app
	// PROCESS's id, shared by every caller of `/mcp`.
	//
	// Threaded through for EVERY source, including `unknown`. Leaving it unset
	// there looks harmless — "an unidentified caller groups nothing either
	// way" — but it is the opposite: `eventSession()` then falls back to the
	// module-scope `SESSION_ID`, one constant for the life of the apps/dev
	// process. Those events reach `mcp_telemetry` with that shared value, and
	// the summary query groups sessions by it, so every unidentified caller in
	// a workspace collapses into ONE apparent session for the process's whole
	// uptime — one mutation from any of them flips the entire bucket and
	// `mutation_session_pct` moves for reasons unrelated to agent behaviour.
	// The per-request `anon-` id below cannot do that. It is not persisted as a
	// session either: it carries `source: 'unknown'`, and the ingest route
	// stores no `session_id` for those rows (see `routes/telemetry.ts`), so an
	// unattributable call still counts toward the per-CALL metrics and stays
	// out of the per-SESSION one, which is the honest reading of "we do not
	// know who this was".
	const session = resolveSessionIdentity(c.req.header.bind(c.req))
	// Triggering-event id: read the same way as X-Maskin-Session-Id — the
	// container's `MASKIN_TRIGGERING_EVENT_ID` env is substituted into the
	// header by agent-run.sh's `envsubst` pass. When the session wasn't
	// dispatched from a comment, session-manager.ts doesn't stamp the header
	// at all, so we see nothing here and the create_comment default reverts to
	// "post as a new top-level comment", matching pre-existing behaviour.
	const triggeringEventId = resolveTriggeringEventId(c.req.header.bind(c.req))

	let body: unknown
	try {
		body = await c.req.json()
	} catch {
		return c.json(createApiError('BAD_REQUEST', 'Invalid JSON in request body'), 400)
	}
	// Era is decided once per POST, here, so the MCP server config, the trace and
	// the misfire path all report the same answer. A fault leaves it undefined
	// (the property is then absent from the events) and never fails the request.
	let era: McpEraClassification | undefined
	try {
		era = classifyMcpEra(c.req.raw.headers, eraMethodOf(body))
	} catch (err) {
		logger.warn('mcp era classification failed', { error: String(err) })
	}
	const nodeRes = (c.env as Record<string, unknown>).outgoing as import('node:http').ServerResponse
	const nodeReq = (c.env as Record<string, unknown>).incoming as import('node:http').IncomingMessage

	// The caller's actor is resolved BEFORE the limiter, which needs to know
	// whether this is an agent, a human or nobody we know. Started here but not
	// awaited yet: the sequence numbers below must still be allocated before any
	// await (see the comment on them), and a cache miss costs a DB roundtrip.
	const db = c.get('db')
	const lookupPromise: Promise<ActorLookup> =
		apiKey && db ? resolveAgentActor(db, apiKey) : Promise.resolve({ status: 'unresolved' })

	const startedAt = Date.now()

	// Allocate sequence numbers HERE — synchronously, before any await. `seq`
	// exists because these events are fire-and-forget and can be ingested out
	// of order, so it has to be stamped at the moment the call is observed. Do
	// it downstream (inside the emitter, past the awaited actor lookup) and two
	// calls on one session can invert: a cache-miss lookup takes a DB roundtrip
	// while a call arriving a millisecond later hits a warm cache and numbers
	// itself first. Agents issue tool calls in parallel routinely, so that is
	// an ordinary case, not a rare race.
	//
	// A request the limiter then rejects has spent its numbers without emitting
	// an event, so enforce mode leaves gaps in `seq`. Log-only, the default,
	// never does. `seq` orders what arrives; it never proved nothing was lost.
	//
	// Wrapped because this runs OUTSIDE the try below, on the request path: a
	// throw here fails the tool call itself rather than costing a metric.
	// `listRequests` filters the one input shape known to do that, so this is
	// defence in depth against the next one — an analytics step must never be
	// able to 500 a request the transport would have answered.
	let plannedCalls: PlannedTracedCall[] = []
	try {
		plannedCalls = planTracedCalls(body, session, startedAt, workspaceId)
	} catch (err) {
		logger.warn('mcp trace planning failed', { error: String(err) })
	}

	const lookup = await lookupPromise

	// ── Rate limit ──
	// After the JSON body is parsed (an invalid body is still a 400), before the
	// MCP server is built: a rejected request must not cost a server build, a
	// database query or a REST callback.
	const limited = applyRateLimit({
		body,
		lookup,
		hadKey: Boolean(apiKey),
		socketIp: nodeReq?.socket?.remoteAddress,
		forwardedFor: c.req.header('X-Forwarded-For'),
	})
	if (limited) {
		return c.json(limited.body, 429, { 'Retry-After': String(limited.retryAfterSeconds) })
	}
	// The latency reported on the trace starts HERE, not at `startedAt`: the
	// actor lookup above is our own cache behaviour, not the tool's time.
	const serveStartedAt = Date.now()

	const mcpConfig = {
		toolGroups: await resolveToolGroups(db, lookup, body),
		// No register adapter means no firm lookups in the tool list (the routes answer 404 too).
		firmLookups: firmLookupsAvailable(),
		apiBaseUrl: `http://localhost:${Number(process.env.PORT) || 3000}`,
		apiKey,
		defaultWorkspaceId: workspaceId,
		transport: 'http' as const,
		webAppBaseUrl: resolveWebAppBaseUrl(process.env),
		telemetrySessionId: session.id,
		// `mcp-session` reports as `process`: both mean "groups this caller's
		// calls, does not join back to a sessions row", and the sink's vocabulary
		// has no separate word for the former.
		telemetrySessionSource:
			session.source === 'maskin-session' || session.source === 'unknown'
				? session.source
				: ('process' as const),
		triggeringEventId,
		personTimezone: lazyPersonTimezone(db, lookup, session),
		telemetryEra: era?.era,
		telemetryProtocolVersion: era?.version,
		// Forward the caller's session id so create_sub_chat can link
		// the helper to its sender. Only a uuid-shaped header counts, and it is
		// still just a claim: POST /api/sessions checks it belongs to the caller.
		maskinSessionId: session.source === 'maskin-session' ? session.id : undefined,
		// A Maskin agent session draws no widgets, so the hero card would only be a second copy of
		// the record in every reply. Other callers (a connector, Cursor) keep it.
		omitHeroCard: session.source === 'maskin-session',
		// Only a Claude connector token (mat_) needs it: the API accepts such a token solely on
		// calls that carry this per-process secret, which keeps it usable through /mcp alone.
		forwardMarker: apiKey.startsWith('mat_') ? getMcpForwardMarker() : undefined,
		// Which outside tool is writing, so the app can show "via Claude" on what it saves.
		viaClient:
			resolveViaClient({
				userAgent: c.req.header('User-Agent'),
				oauthClient: lookup.status === 'resolved' ? lookup.actor.oauthClient : null,
				// From the actor the key resolved to, not from a header: a person's actor always
				// gets a mark, and a lookup that failed does not switch it off.
				actorIsAgent: lookup.status === 'resolved' && lookup.actor.actorType === 'agent',
			}) ?? undefined,
	}
	const mcpServer = createMcpServer(mcpConfig)
	const transport = new StreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true,
	})

	// Via `listRequests` so a junk element (`[null]` is valid JSON and reaches
	// us straight off `c.req.json()`) cannot throw here. This is a debug LOG
	// line on the request path: an unguarded `b.method` 500s a request the
	// transport would have rejected cleanly, which is a steep price for a
	// console.log.
	const requestsForLog = listRequests(body)
	const method = Array.isArray(body)
		? requestsForLog.map((b) => b.method)
		: (requestsForLog[0]?.method ?? 'unknown')
	console.log(`[MCP] POST /mcp — method: ${JSON.stringify(method)}`)

	// Wrap the outgoing Node response so we can sniff the JSON-RPC body for
	// misfire classification after the SDK writes it. Emission is best-effort
	// (see `emitMcpMisfires`) — a capture or parse failure must never break
	// the MCP request path.
	const captured = wrapResponseCapture(nodeRes)

	// `finally`, not a plain sequence: a throw out of `handleRequest` would
	// otherwise skip emission entirely, having ALREADY spent the sequence
	// numbers above. The gaps in `seq` would then correlate exactly with the
	// failures — missing precisely the rows this event exists to surface. On
	// that path there are no response bytes to pair, so every planned call is
	// recorded unpaired, which `emitMcpTrace` already buckets as `no-response`.
	try {
		await mcpServer.connect(transport)
		await transport.handleRequest(nodeReq, nodeRes, body)
	} finally {
		// Read the clock HERE, synchronously, for the same reason `seq` is
		// allocated synchronously above: `emitMcpTrace` awaits an actor lookup
		// that costs a DB roundtrip on a cache miss and nothing on a hit. Timing
		// the call from inside the emitter would fold that lookup into
		// `duration_ms`, giving every tool a bimodal latency distribution whose
		// second mode is our own cache behaviour rather than the tool's.
		const elapsedMs = Date.now() - serveStartedAt

		// Fire-and-forget: emit one `mcp_tool_call` trace event per tools/call,
		// plus one PostHog event per real misfire. Both read the same captured
		// bytes. The `.catch` is not decoration: this is an un-awaited async
		// call, so an unhandled rejection here takes down the whole apps/dev
		// process. Analytics must never be able to do that.
		void emitMcpTrace({
			db,
			actor: lookup.status === 'resolved' ? lookup.actor : null,
			workspaceId,
			requestBody: body,
			userAgent: c.req.header('User-Agent'),
			responseBytes: captured.consume(),
			requestBytes: parseContentLength(c.req.header('content-length')),
			session,
			elapsedMs,
			plannedCalls,
			era,
		}).catch((err) => logger.warn('mcp trace emission failed', { error: String(err) }))
	}

	// transport.handleRequest already wrote the response to nodeRes.
	// Signal @hono/node-server to skip writing headers again.
	return new Response(null, {
		headers: { 'x-hono-already-sent': '1' },
	})
})

// ── Rate limit wiring ───────────────────────────────────────────────────
//
// The numbers live in lib/mcp-rate-limit.ts. This is the route's half: who the
// caller is, which client address to bucket an unknown caller by, and the
// summary line. Built lazily so tests (and boot) control when env is read.

const SUMMARY_DISTINCT_ID = 'mcp-rate-limit'

let rateLimiter: McpRateLimiter | null = null

/**
 * Resolves the config from env, logs it once as mcp_rate_limit_config and starts
 * the summary interval. Called at boot from index.ts; the first request calls it
 * too if nothing did, so the limiter can never be silently absent.
 */
export function initMcpRateLimit(
	options: { config?: RateLimitConfig; now?: () => number } = {},
): McpRateLimiter {
	rateLimiter?.stop()
	const config = options.config ?? resolveRateLimitConfig()
	const limiter = createMcpRateLimiter({
		config,
		readToolNames: READ_TOOL_NAMES,
		now: options.now ?? (() => Date.now()),
	})
	logger.info('mcp_rate_limit_config', describeConfig(config))
	limiter.startSummary((payload) => {
		logger.info('mcp_rate_limit_summary', payload)
		// Fire-and-forget, like the other event emitters: it never throws.
		void capturePosthogEvent('mcp_rate_limit_summary', SUMMARY_DISTINCT_ID, payload)
	})
	rateLimiter = limiter
	return limiter
}

/** Clears the summary interval. Called on shutdown. */
export function stopMcpRateLimit(): void {
	rateLimiter?.stop()
}

/** Drops the limiter so the next request rebuilds it from env. Only used in tests. */
export function __resetMcpRateLimit(): void {
	rateLimiter?.stop()
	rateLimiter = null
}

/** Current limiter, or null before first use. Only used in tests. */
export function __getMcpRateLimiter(): McpRateLimiter | null {
	return rateLimiter
}

interface RateLimitRequest {
	body: unknown
	lookup: ActorLookup
	hadKey: boolean
	socketIp: string | undefined
	forwardedFor: string | undefined
}

/** Null when the request may proceed; otherwise the 429 to send. */
function applyRateLimit(req: RateLimitRequest): { body: object; retryAfterSeconds: number } | null {
	const limiter = rateLimiter ?? initMcpRateLimit()
	if (limiter.config.mode === 'off') return null

	const { cost, toolCalls } = costOfBody(req.body, limiter.readToolNames, limiter.config.writeCost)

	if (req.lookup.status === 'error') {
		// Fail open: allow and count. The lookup warn is logged where it failed.
		limiter.recordLookupError({ toolCalls })
		return null
	}

	let callerClass: CallerClass = 'unknown'
	let key: string
	let actorId: string | undefined
	if (req.lookup.status === 'resolved') {
		callerClass = req.lookup.actor.actorType === 'human' ? 'human' : 'agent'
		actorId = req.lookup.actor.actorId
		key = actorId
	} else {
		// Unauthenticated, bad key or unresolved key: the client address, taken from
		// the socket and only then from X-Forwarded-For if the socket is a trusted
		// proxy. Not `c.req.raw.remoteAddress`, which is never set on this stack.
		key = extractClientIp(req.socketIp, req.forwardedFor)
	}

	const result = limiter.check({
		callerClass,
		key,
		actorId,
		cost,
		toolCalls,
		hadKey: req.hadKey,
	})
	if (result.outcome !== 'rejected') return null
	const retryAfterSeconds = result.retryAfterSeconds ?? 1
	return {
		retryAfterSeconds,
		body: buildRejectionBody(req.body, {
			retryAfterSeconds,
			limitPerMinute: result.limitPerMinute,
			callerClass,
		}),
	}
}

// Reject GET/DELETE on /mcp — server doesn't support server-initiated SSE streams
app.get('/', (c) => {
	return c.text('Method Not Allowed', 405)
})

app.delete('/', (c) => {
	return c.text('Method Not Allowed', 405)
})

export default app

// ── Response capture ────────────────────────────────────────────────────
//
// StreamableHTTPServerTransport writes the JSON-RPC response(s) directly to
// the Node `ServerResponse` (bypassing Hono). We monkey-patch `write` and
// `end` to snapshot the bytes as they flow out, then hand the buffer to the
// misfire classifier once the transport is done.

function wrapResponseCapture(res: import('node:http').ServerResponse) {
	const chunks: Buffer[] = []
	const capture = (chunk: unknown) => {
		if (chunk === undefined || chunk === null) return
		if (typeof chunk === 'string') chunks.push(Buffer.from(chunk))
		else if (Buffer.isBuffer(chunk)) chunks.push(chunk)
		else if (chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk))
	}

	const originalWrite = res.write.bind(res)
	const originalEnd = res.end.bind(res)

	// biome-ignore lint/suspicious/noExplicitAny: ServerResponse.write/end have overloaded signatures; wrapper is a pure pass-through.
	res.write = ((...args: any[]) => {
		capture(args[0])
		return originalWrite(...(args as Parameters<typeof originalWrite>))
	}) as typeof res.write
	// biome-ignore lint/suspicious/noExplicitAny: see above.
	res.end = ((...args: any[]) => {
		capture(args[0])
		return originalEnd(...(args as Parameters<typeof originalEnd>))
	}) as typeof res.end

	return {
		consume(): Buffer {
			return chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0)
		},
	}
}

// ── Session identity ────────────────────────────────────────────────────
//
// The HTTP transport is stateless (`sessionIdGenerator: undefined` above), so
// the MCP SDK never mints a session id of its own. We resolve one from headers
// instead, most-specific first:
//
//   1. `X-Maskin-Session-Id` — stamped onto the Maskin MCP entry by
//      session-manager for agents running *inside* Maskin. It is the
//      `sessions.id` uuid, so a trace joins straight back to the session row.
//   2. `Mcp-Session-Id` — whatever an external client chose to send.
//   3. Neither — an external HTTP client we cannot group. We still emit the
//      event (the tool-usage signal is worth having) under a per-request id,
//      flagged `unknown` so it is trivially excluded from ordering queries.

export interface McpSessionIdentity {
	id: string
	source: McpSessionSource
}

// Longest session id we will group on. Matches `sessionIdSchema` in
// @maskin/shared, which already caps the stdio ingest path — this is the same
// boundary for the HTTP one. The value becomes a long-lived map key and a
// PostHog dimension, so it must be bounded at the edge.
const MAX_SESSION_ID_LEN = 128

// An env placeholder that reached us verbatim, e.g. `${SESSION_ID}`.
//
// The Maskin MCP preset carries `X-Maskin-Session-Id: ${SESSION_ID}`, expanded
// by agent-run.sh's envsubst pass. Any path that skips that pass — a user
// copying the preset out of the UI into their own `claude mcp add` — sends the
// literal text instead. Accepting it would merge every such client, across
// every workspace, into one bucket with interleaved seq numbers, labelled
// `maskin-session`: the tag that means "this is a real sessions.id". Wrong data
// wearing the highest-confidence label is worse than no data, so these fall
// through to `unknown`. agent-run.sh guards unexpanded placeholders the same way.
const UNEXPANDED_PLACEHOLDER_RE = /^\$\{[^}]*\}$/

// `sessions.id` is a uuid. `X-Maskin-Session-Id` is the only header that earns
// the `maskin-session` label, whose entire contract is "this value IS a
// sessions.id and joins back to that row" — so it has to look like one.
//
// This is a shape check, not an authorization check, and cannot be more: the
// route is mounted outside `authMiddleware` and the trace is analytics, not an
// access decision. It buys the two things that matter here. A malformed or
// hand-edited value no longer wears the highest-confidence label — it falls
// through to `mcp-session`, which promises only grouping. And a caller can no
// longer aim an arbitrary string at another session's sequence counter by
// accident; a deliberate attacker who knows a real session uuid still can, so
// treat `maskin-session` rows as attributable-by-convention, not as attested.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function usableSessionId(raw: string | undefined): string | null {
	const value = raw?.trim()
	if (!value) return null
	if (value.length > MAX_SESSION_ID_LEN) return null
	if (UNEXPANDED_PLACEHOLDER_RE.test(value)) return null
	return value
}

export function resolveSessionIdentity(
	header: (name: string) => string | undefined,
): McpSessionIdentity {
	const maskinSessionId = usableSessionId(header('X-Maskin-Session-Id'))
	if (maskinSessionId && UUID_RE.test(maskinSessionId)) {
		return { id: maskinSessionId, source: 'maskin-session' }
	}
	// Present but not uuid-shaped: keep the value (it still groups a caller's
	// calls) and downgrade the label rather than dropping to `unknown`, which
	// would discard usable ordering over a claim we merely could not confirm.
	if (maskinSessionId) return { id: maskinSessionId, source: 'mcp-session' }
	const mcpSessionId = usableSessionId(header('Mcp-Session-Id'))
	if (mcpSessionId) return { id: mcpSessionId, source: 'mcp-session' }
	return {
		id: `anon-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
		source: 'unknown',
	}
}

// Triggering-event id parsing mirrors `usableSessionId`: reject an unexpanded
// `${...}` placeholder (a caller who never went through the agent-run.sh
// envsubst pass) and reject anything that isn't a positive integer, so the
// MCP tool layer never defaults `parent_event_id` to a bogus value. Any
// non-integer or non-positive value is treated as absent — the caller falls
// back to the pre-existing "post as a new top-level comment" behaviour.
export function resolveTriggeringEventId(
	header: (name: string) => string | undefined,
): number | undefined {
	const raw = header('X-Maskin-Triggering-Event-Id')?.trim()
	if (!raw) return undefined
	if (UNEXPANDED_PLACEHOLDER_RE.test(raw)) return undefined
	const parsed = Number(raw)
	if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
		return undefined
	}
	return parsed
}

// ── Trace + misfire emission ────────────────────────────────────────────

// TWO counters, partitioned by how much the session id is trusted — not one.
//
// `POST /mcp` is mounted outside `authMiddleware`, and `source: 'mcp-session'`
// is reached by sending any `Mcp-Session-Id` header at all, with a
// client-supplied `X-Workspace-Id` also folded into the key. On a single shared
// counter an unauthenticated caller could therefore mint unlimited distinct
// keys, drive the map to its cap, and start evicting real agent sessions —
// which then silently restart at 1. That is precisely the ordering-collapse
// failure `lib/mcp-trace-seq.ts` is built to avoid, reached from outside.
//
// Splitting the map bounds the blast radius to the caller's own tier:
// unauthenticated traffic can only ever evict other unauthenticated traffic.
// `maskin-session` requires a uuid-shaped `X-Maskin-Session-Id`, which is not
// a strong guarantee (see `UUID_RE`) but is the strongest signal available on
// this route, and it is what agent-launched sessions carry.
const maskinSeqCounter = createSeqCounter()
const untrustedSeqCounter = createSeqCounter()

function counterFor(session: McpSessionIdentity): SeqCounter {
	return session.source === 'maskin-session' ? maskinSeqCounter : untrustedSeqCounter
}

// The counter is keyed on more than the session id, because the id alone is
// not unique. `Mcp-Session-Id` is chosen by the client and validated only for
// length, and `POST /mcp` is mounted outside `authMiddleware` — so two
// unrelated callers that both pick `1` would share one counter and each see a
// sequence with half its numbers missing, with no duplicates to reveal the
// collision. Including the source keeps a `mcp-session` id from ever landing
// on a `maskin-session` one; including the workspace confines a collision to
// callers who already share a workspace.
function seqKey(session: McpSessionIdentity, workspaceId: string): string {
	return `${session.source}:${workspaceId}:${session.id}`
}

// Resolving the actor means a DB lookup per API key. Tool calls arrive in
// bursts from the same agent, so memoize the mapping for a short window rather
// than hitting `validateApiKey` on every single call. Short TTL because a
// revoked key should stop being attributed reasonably promptly — this is an
// analytics label, not an authorization decision, so staleness here is cheap.
const ACTOR_CACHE_TTL_MS = 60_000

// Hard cap. `POST /mcp` is mounted OUTSIDE `authMiddleware` (see app-factory:
// auth covers `/api/*`, this route is mounted at `/mcp`), so this cache is fed
// by unauthenticated input: any caller can present an arbitrary bearer token
// and reach the lookup below. An unbounded map would therefore grow without
// limit on request volume alone. Bounded + swept, same discipline as
// `lib/mcp-trace-seq.ts`.
const ACTOR_CACHE_MAX = 5_000

// Keyed by a SHA-256 of the API key, never the key itself: this map outlives
// the 60s TTL of any individual entry, and plaintext credentials sitting in a
// long-lived process map end up in every heap dump.
const actorCache = new Map<string, { actor: ResolvedActor | null; at: number }>()

/** What the credential told us about the caller; null when the bearer did not resolve. */
interface ResolvedActor {
	actorId: string
	actorType: 'human' | 'agent' | null
	authMethod: 'api_key' | 'oauth'
	/** For a Claude connector token, the client label from its grant; null for an API key. */
	oauthClient: McpClient | null
}

function actorCacheKey(apiKey: string): string {
	return createHash('sha256').update(apiKey).digest('hex')
}

/**
 * Negative results ARE cached. That is deliberate: an invalid key is exactly
 * what an abusive caller sends, and not caching it would turn every such
 * request into a `validateApiKey` query — trading bounded memory for unbounded
 * DB load. The cap below is what keeps the memory side honest.
 */
function rememberActor(key: string, actor: ResolvedActor | null, at: number): void {
	if (!actorCache.has(key) && actorCache.size >= ACTOR_CACHE_MAX) {
		for (const [k, v] of actorCache) {
			if (at - v.at >= ACTOR_CACHE_TTL_MS) actorCache.delete(k)
		}
		// Still full of live entries — evict oldest-inserted first.
		while (actorCache.size >= ACTOR_CACHE_MAX) {
			const oldest = actorCache.keys().next()
			if (oldest.done) break
			actorCache.delete(oldest.value)
		}
	}
	actorCache.set(key, { actor, at })
}

/**
 * One tools/call, with its ordering already fixed. Built synchronously on the
 * request path so `seq`/`tsMs` reflect observation order rather than however
 * long the emitter's async work took.
 */
interface PlannedTracedCall {
	request: JsonRpcMessage
	toolName: string
	/** Null for a session we cannot order — see `planTracedCalls`. */
	seq: number | null
	tsMs: number
}

/**
 * Assign sequence numbers to the tool calls in a request body. Must be called
 * synchronously from the request handler — see the comment at its call site.
 *
 * Calls without a usable tool name are skipped rather than numbered, so a
 * number is only ever spent on a call this function actually plans to emit.
 * (Emission can still fail downstream, so a gap in the delivered events is
 * possible — `seq` orders what arrives, it does not prove nothing was lost.)
 *
 * An unidentified caller gets `seq: null` and never touches the counter. Its
 * id is freshly minted per request and never recurs, so a slot spent on it
 * could only ever hold the number 1 — while occupying that slot for the full
 * TTL. Since `POST /mcp` is mounted outside `authMiddleware`, unauthenticated
 * traffic alone could otherwise push the counter to its cap and start evicting
 * live sessions, which would then silently restart at 1: exactly the
 * ordering-collapse failure `lib/mcp-trace-seq.ts` is built to avoid.
 */
export function planTracedCalls(
	body: unknown,
	session: McpSessionIdentity,
	tsMs: number,
	workspaceId: string,
): PlannedTracedCall[] {
	const planned: PlannedTracedCall[] = []
	for (const request of listRequests(body)) {
		if (request.method !== 'tools/call') continue
		const toolName = request.params?.name
		if (typeof toolName !== 'string' || toolName.length === 0) continue
		const seq =
			session.source === 'unknown' ? null : counterFor(session).next(seqKey(session, workspaceId))
		planned.push({ request, toolName, seq, tsMs })
	}
	return planned
}

interface EmitMcpTraceArgs {
	db: Database | undefined
	/** Resolved once per request, before the rate limiter; null when it did not resolve. */
	actor: ResolvedActor | null
	workspaceId: string
	requestBody: unknown
	/** Reduced to a client family before it is emitted; never stored raw. */
	userAgent: string | undefined
	responseBytes: Buffer
	/** Content-Length of the POST. Null when the client sent none. */
	requestBytes: number | null
	session: McpSessionIdentity
	/**
	 * Wall-clock duration of the POST, measured at the request handler rather
	 * than here — see the comment at the call site.
	 */
	elapsedMs: number
	plannedCalls: PlannedTracedCall[]
	/** Undefined when the classifier faulted; the events then omit the era fields. */
	era: McpEraClassification | undefined
}

function parseContentLength(header: string | undefined): number | null {
	if (!header || !/^\d+$/.test(header.trim())) return null
	return Number.parseInt(header, 10)
}

async function emitMcpTrace(args: EmitMcpTraceArgs): Promise<void> {
	let responses: JsonRpcMessage[]
	const actor = args.actor
	try {
		responses = parseJsonRpcResponses(args.responseBytes)
		if (
			args.plannedCalls.length === 0 &&
			responses.length === 0 &&
			handshakeRequests(args.requestBody).length === 0
		) {
			return
		}
	} catch (err) {
		logger.warn('mcp trace response parse failed', { error: String(err) })
		return
	}

	const agentActorId = actor?.actorId ?? null
	const client = classifyMcpClient(args.userAgent)

	const responsesById = new Map<string, JsonRpcMessage>()
	for (const r of responses) {
		if (r.id != null) responsesById.set(String(r.id), r)
	}

	// The two phases below are independent and must stay that way: misfire
	// recording is a separate, pre-existing metric that predates tracing, and a
	// failure in the new trace path must not be able to suppress it. Hence two
	// try blocks rather than one wrapping both — and a distinct log message per
	// phase, so a warn line identifies which half actually died.

	// ── Trace: one event per tools/call, success or failure ──
	try {
		// A batched POST shares BOTH its wall-clock measurement and its response
		// body between the calls it carries, so neither can be attributed to an
		// individual call. Recording them anyway would make a batch of N look
		// like N calls that each took the whole POST's time and each returned
		// the whole POST's bytes — inflating any sum or average by roughly N×,
		// silently, in the direction that makes tools look worse than they are.
		// Null instead: absent is honest, wrong is not.
		const isSingleCall = args.plannedCalls.length === 1
		const durationMs = isSingleCall ? args.elapsedMs : null
		const responseBytes = isSingleCall ? args.responseBytes.length : null
		const requestBytes = isSingleCall ? args.requestBytes : null

		await Promise.all(
			args.plannedCalls.map(({ request, toolName, seq, tsMs }) => {
				const response = request.id != null ? responsesById.get(String(request.id)) : undefined
				const error = response ? extractError(response) : undefined
				// A call we could not pair with a response did not succeed, and must
				// not be recorded as though it did. `ok: !error` alone reads a missing
				// response as "no error found" — so a transport-level rejection, a
				// malformed batch, or an id-less `tools/call` would land in analytics
				// as a success, in an event whose whole purpose is surfacing failures.
				// Bucketed separately from a classified error so the two stay
				// distinguishable: this is our own blind spot, not the tool's fault.
				const unpaired = !response
				// A tool that the API refused rethrows "API error N: message". Read the status and a
				// class back from that text, so a failed create_file stops being just unclassified.
				const apiError = error?.message ? parseMcpApiError(error.message) : null
				return captureMcpToolCall(args.workspaceId, {
					sessionId: args.session.id,
					sessionSource: args.session.source,
					seq,
					tsMs,
					toolName,
					argKeys: argKeys(request.params?.arguments),
					ok: !unpaired && !error,
					errorClass: unpaired
						? 'no-response'
						: error
							? (classifyMcpError(error) ?? apiError?.errorClass ?? 'unclassified')
							: null,
					durationMs,
					responseBytes,
					requestBytes,
					httpStatus: apiError?.httpStatus ?? null,
					transport: 'http',
					agentActorId,
					// Whichever credential actually matched: an unknown caller or a bad
					// token is null, never an authenticated-looking value.
					authMethod: actor?.authMethod ?? null,
					client: actor?.oauthClient ?? client,
					actorType: actor?.actorType ?? null,
					mcpEra: args.era?.era,
					mcpProtocolVersion: args.era?.version,
				})
			}),
		)
	} catch (err) {
		logger.warn('mcp trace capture failed', { error: String(err) })
	}

	// ── Handshake: one event per initialize / server/discover, own try block ──
	// Kept apart from the misfire phase below, which returns early when no
	// response carries an error — a successful handshake would never reach it.
	try {
		for (const request of handshakeRequests(args.requestBody)) {
			await captureMcpHandshake(args.workspaceId, {
				handshakeMethod: request.method === 'initialize' ? 'initialize' : 'server_discover',
				outcome: handshakeOutcome(request, responses, responsesById),
				mcpEra: args.era?.era,
				mcpProtocolVersion: args.era?.version,
				client: actor?.oauthClient ?? client,
				transport: 'http',
				authMethod: actor?.authMethod ?? null,
				agentActorId,
			})
		}
	} catch (err) {
		logger.warn('mcp handshake capture failed', { error: String(err) })
	}

	// ── Misfires: unchanged behaviour, one row + event per classified error ──
	try {
		const errored = responses
			.map((r) => ({ message: r, error: extractError(r) }))
			.filter((r): r is { message: JsonRpcMessage; error: JsonRpcErrorLike } => Boolean(r.error))
		if (errored.length === 0) return

		const requestsById = indexRequestsById(args.requestBody)
		const misfireSessionId = args.session.source === 'unknown' ? null : args.session.id
		for (const { message, error } of errored) {
			const kind = classifyMcpError(error)
			if (!kind) continue
			const request = message.id != null ? requestsById.get(String(message.id)) : undefined
			const toolName = extractToolName(request, error.message)
			if (!toolName) continue
			const shape = requestedShape(request?.params?.arguments)
			const misfire: McpMisfire = {
				kind,
				toolName,
				requestedShape: shape,
				errorMessage: error.message ?? '',
				sessionId: misfireSessionId,
				agentActorId,
				mcpEra: args.era?.era,
				mcpProtocolVersion: args.era?.version,
			}
			await recordMcpMisfire(args.db, args.workspaceId, misfire)
		}
	} catch (err) {
		logger.warn('mcp misfire emission failed', { error: String(err) })
	}
}

/**
 * Flatten a request body (single message or JSON-RPC batch) into a list.
 *
 * Elements are FILTERED, not cast: `[null]` is valid JSON and reaches us
 * straight off `c.req.json()`, and reading `.method` off that null throws.
 * `planTracedCalls` runs on the request path *before* the try around
 * `handleRequest`, so an unfiltered cast here turns a malformed body into a
 * 500 on a request the transport would otherwise have rejected cleanly — an
 * analytics-only step failing the tool call itself. Same guard, and the same
 * reason, as `parseJsonRpcResponses` on the response side.
 */
function listRequests(body: unknown): JsonRpcMessage[] {
	if (Array.isArray(body)) return body.filter(isJsonRpcMessage)
	if (isJsonRpcMessage(body)) return [body]
	return []
}

// The requests that open a connection: legacy `initialize` and modern
// `server/discover`. One `mcp_handshake` event is emitted per element.
function handshakeRequests(body: unknown): JsonRpcMessage[] {
	return listRequests(body).filter(
		(r) => r.method === LEGACY_HANDSHAKE_METHOD || r.method === MODERN_HANDSHAKE_METHOD,
	)
}

// How the server answered a handshake. A version the transport refuses comes
// back as an id-less 400 body ("Unsupported protocol version"), and a modern
// `server/discover` reaching the legacy server is "method not found" (-32601);
// both are a bounced client, not a fault, so they get their own outcome.
function handshakeOutcome(
	request: JsonRpcMessage,
	responses: JsonRpcMessage[],
	responsesById: Map<string, JsonRpcMessage>,
): 'ok' | 'rejected_version' | 'error' {
	const refusedVersion = responses.some((r) =>
		/unsupported protocol version/i.test(extractError(r)?.message ?? ''),
	)
	if (refusedVersion) return 'rejected_version'
	const response = request.id != null ? responsesById.get(String(request.id)) : undefined
	if (!response) return 'error'
	const error = extractError(response)
	if (!error) return 'ok'
	return error.code === -32601 ? 'rejected_version' : 'error'
}

// Normalize both shapes the MCP SDK uses for error responses into a
// `{code, message}` object the classifier understands:
//   - Top-level JSON-RPC `error` (e.g. transport-level failures).
//   - `result.isError: true` with `content[0].text = "MCP error -32602: ..."`,
//     which is how `tools/call` returns bad-input / tool-not-found errors
//     on `@modelcontextprotocol/sdk` >= 1.29.
function extractError(message: JsonRpcMessage): JsonRpcErrorLike | undefined {
	if (message.error) return message.error
	const result = message.result
	if (!result || result.isError !== true) return undefined
	const text = result.content?.[0]?.text
	if (typeof text !== 'string' || text.length === 0) return undefined
	const codeMatch = text.match(/-3\d{4}\b/)
	const code = codeMatch ? Number(codeMatch[0]) : undefined
	return { code, message: text }
}

// The MCP SDK writes JSON responses either as a plain JSON body (with
// `enableJsonResponse: true`) or as SSE `event: message\ndata: {...}` frames
// when it needs to stream. Parse both defensively — anything we can't parse
// is silently dropped so a transport quirk can't spam warnings.
function parseJsonRpcResponses(bytes: Buffer): JsonRpcMessage[] {
	if (bytes.length === 0) return []
	const text = bytes.toString('utf8').trim()
	if (text.length === 0) return []

	const asJson = tryParseJson(text)
	// Filter to objects: `[null, {...}]` is valid JSON, and reading `.id` off
	// that null throws — inside an un-awaited emitter, that is an unhandled
	// rejection, i.e. a dead app process. Nothing we ship emits such a body;
	// this is here so a transport quirk cannot escalate into an outage.
	if (asJson) return (Array.isArray(asJson) ? asJson : [asJson]).filter(isJsonRpcMessage)

	const messages: JsonRpcMessage[] = []
	for (const line of text.split('\n')) {
		const trimmed = line.trim()
		if (!trimmed.startsWith('data:')) continue
		const payload = trimmed.slice('data:'.length).trim()
		if (!payload) continue
		const parsed = tryParseJson(payload)
		if (!parsed) continue
		if (Array.isArray(parsed)) messages.push(...parsed.filter(isJsonRpcMessage))
		else if (isJsonRpcMessage(parsed)) messages.push(parsed)
	}
	return messages
}

function isJsonRpcMessage(value: unknown): value is JsonRpcMessage {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function tryParseJson(text: string): JsonRpcMessage | JsonRpcMessage[] | null {
	try {
		return JSON.parse(text)
	} catch {
		return null
	}
}

function indexRequestsById(body: unknown): Map<string, JsonRpcMessage> {
	const out = new Map<string, JsonRpcMessage>()
	// Via `listRequests` so the element filtering lives in exactly one place —
	// this had its own unfiltered cast, with the same null hazard.
	for (const req of listRequests(body)) {
		if (req.id == null) continue
		out.set(String(req.id), req)
	}
	return out
}

// Extract the tool name for a misfire. Prefer the request's `params.name`; if
// the request pairing failed (e.g. batched response reordering) we fall back
// to parsing the tool name out of the error message text, since the SDK
// includes it in "Tool <name> not found" / "Invalid arguments for tool <name>".
function extractToolName(
	request: JsonRpcMessage | undefined,
	errorMessage: string | undefined,
): string | null {
	const fromRequest = request?.params?.name
	if (typeof fromRequest === 'string' && fromRequest.length > 0) return fromRequest
	if (!errorMessage) return null
	const match =
		errorMessage.match(
			/tool\s+([A-Za-z0-9_.-]+)\s+(?:not\s+found|not\s+registered|is\s+unknown)/i,
		) ??
		errorMessage.match(/invalid\s+arguments\s+for\s+tool\s+([A-Za-z0-9_.-]+)/i) ??
		errorMessage.match(/unknown\s+tool:?\s+([A-Za-z0-9_.-]+)/i)
	return match?.[1] ?? null
}

/**
 * The zone tool results show times in: the person calling, or the person in the calling agent's
 * chat, else the default. Looked up on first use (most tool calls never need it) and then kept
 * for the request. A failed lookup costs the zone, never the tool call.
 */
function lazyPersonTimezone(
	db: Database | undefined,
	lookup: ActorLookup,
	session: McpSessionIdentity,
): () => Promise<string> {
	let pending: Promise<string> | undefined
	return () => {
		pending ??= (async () => {
			if (!db || lookup.status !== 'resolved') return DEFAULT_AGENT_TIMEZONE
			try {
				const { actorId, actorType } = lookup.actor
				if (actorType === 'human') return await resolvePersonTimezone(db, actorId)
				if (session.source !== 'maskin-session') return DEFAULT_AGENT_TIMEZONE
				return await resolveSessionTimezone(db, { sessionId: session.id, callerActorId: actorId })
			} catch (err) {
				logger.warn('mcp person timezone lookup failed', { error: String(err) })
				return DEFAULT_AGENT_TIMEZONE
			}
		})()
		return pending
	}
}

/**
 * What the key lookup found. `error` is NOT `unresolved`: a database blip says
 * nothing about the key, so it is never cached and the rate limiter fails open
 * on it instead of dropping real agents into the strict unknown bucket.
 */
type ActorLookup =
	| { status: 'resolved'; actor: ResolvedActor }
	| { status: 'unresolved' }
	| { status: 'error' }

async function resolveAgentActor(db: Database, apiKey: string): Promise<ActorLookup> {
	const key = actorCacheKey(apiKey)
	const cached = actorCache.get(key)
	if (cached && Date.now() - cached.at < ACTOR_CACHE_TTL_MS) {
		return cached.actor ? { status: 'resolved', actor: cached.actor } : { status: 'unresolved' }
	}
	try {
		// The same resolver authMiddleware uses for a Claude connector token, so the label here
		// cannot disagree with what the API accepted: an API key and a token both resolve to the
		// person behind them, and the method is whichever credential actually matched.
		const credential = await resolveMcpCredential(db, apiKey, {
			apiKey: (apiKeyToCheck) => validateApiKey(db, apiKeyToCheck),
		})
		const actor: ResolvedActor | null = credential
			? {
					actorId: credential.actorId,
					actorType: normalizeActorType(credential.actorType),
					authMethod: credential.kind,
					oauthClient: credential.kind === 'oauth' ? oauthClientLabel(credential.clientId) : null,
				}
			: null
		rememberActor(key, actor, Date.now())
		return actor ? { status: 'resolved', actor } : { status: 'unresolved' }
	} catch (err) {
		logger.warn('mcp trace actor lookup failed', { error: String(err) })
		return { status: 'error' }
	}
}

/**
 * The tool groups to list for this request, or undefined to list every tool. Only a tools/list
 * request from an agent, with MASKIN_TOOL_GROUPS on, is narrowed, so a tools/call never meets a
 * disabled tool and what an agent may call does not change. An agent with no
 * maskin_tool_groups list on its tools config (never seeded) lists everything. Any fault reads
 * as "list everything".
 */
async function resolveToolGroups(
	db: Database | undefined,
	lookup: ActorLookup,
	body: unknown,
): Promise<string[] | undefined> {
	if (!db || !isToolGroupsEnabled()) return undefined
	if (lookup.status !== 'resolved' || lookup.actor.actorType !== 'agent') return undefined
	if (!listRequests(body).some((message) => message.method === 'tools/list')) return undefined
	try {
		const [row] = await db
			.select({ tools: actors.tools })
			.from(actors)
			.where(eq(actors.id, lookup.actor.actorId))
			.limit(1)
		return readGrantedToolGroups(row?.tools)
	} catch (err) {
		logger.warn('mcp tool group lookup failed', { error: String(err) })
		return undefined
	}
}

/** Who the /mcp telemetry label attributes a bearer to. Only used in tests. */
export const __resolveAgentActor = resolveAgentActor

/** Clears the memoized API-key → actor mapping. Only used in tests. */
export function __resetMcpActorCache(): void {
	actorCache.clear()
}

/**
 * Resets the per-session sequence numbers. Only used in tests — the counter is
 * module-level (one process, one counter), so without this each test case
 * inherits the numbering left behind by the previous one.
 */
export function __resetMcpTraceSeq(): void {
	maskinSeqCounter.reset()
	untrustedSeqCounter.reset()
}

/**
 * Number of sessions the counter is tracking. Only used in tests, to assert
 * that an unidentified caller consumes no slot.
 */
export function __mcpTraceSeqSize(): number {
	return maskinSeqCounter.size() + untrustedSeqCounter.size()
}

/**
 * Sessions tracked per trust tier. Only used in tests, to assert that
 * unauthenticated callers land in their own map and so cannot evict
 * agent-launched sessions when they exhaust a cap.
 */
export function __mcpTraceSeqSizes(): { maskin: number; untrusted: number } {
	return { maskin: maskinSeqCounter.size(), untrusted: untrustedSeqCounter.size() }
}
