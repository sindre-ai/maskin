import type { McpEra, McpProtocolVersionLabel } from '@maskin/shared'
import type { McpClient } from './mcp-client'
import type { PosthogEventProps } from './posthog'
import { capturePosthogEvent } from './posthog'

// One PostHog event per Maskin MCP tool call, for reconstructing *which tools
// an agent called, in what order*, within a session. Filter to one
// `session_id`, sort by `seq`, and you have the call sequence.
//
// Privacy contract — this is the whole point of the event's shape: no argument
// VALUES and no result content ever land here. `arg_keys` is the sorted list of
// argument key NAMES and nothing else (see `argKeys` below), which is enough to
// tell a broad `list_objects` from a narrow one without carrying titles, prompt
// text, or comment bodies into analytics. Anything added to this payload later
// must clear the same bar; `mcp-tool-calls.test.ts` asserts it.
export const MCP_TOOL_CALL_EVENT = 'mcp_tool_call'

/** How the session id was obtained — lets a query tell an exact in-Maskin
 *  session trace apart from a best-effort one. */
export type McpSessionSource =
	/** `X-Maskin-Session-Id` — equals `sessions.id`, joinable to a Maskin session. */
	| 'maskin-session'
	/** `Mcp-Session-Id` supplied by an external client. */
	| 'mcp-session'
	/** Per-process id from the stdio MCP server — one process is one client session. */
	| 'process'
	/** No id available (external HTTP client that sends neither header). */
	| 'unknown'

export interface McpToolCallTrace {
	sessionId: string
	sessionSource: McpSessionSource
	/**
	 * 1-based position within the session, or null when this call cannot be
	 * ordered — an unidentified client, or an older sink that sends no seq.
	 * Null rather than 0 so an out-of-band sentinel never sorts ahead of a real
	 * call in an ordering query.
	 */
	seq: number | null
	toolName: string
	argKeys: string[]
	ok: boolean
	/** Bucketed misfire kind when `ok` is false. Never the raw error text. */
	errorClass: string | null
	durationMs: number | null
	responseBytes: number | null
	/**
	 * JSON-RPC request body length. Null for a batched POST, whose body is shared between its
	 * calls, like `responseBytes`. Absent from callers that do not measure it.
	 */
	requestBytes?: number | null
	/**
	 * Status read back from the "API error N: message" text a tool rethrows when the API refused
	 * it. Null for failures that never reached the API, and for successes.
	 */
	httpStatus?: number | null
	transport: 'http' | 'stdio'
	agentActorId: string | null
	/**
	 * How the caller authenticated: `api_key` when a key resolved to an actor,
	 * `oauth` when a Claude connector token did; null when the caller is unknown
	 * or the credential is invalid.
	 * Never inferred from the shape of the header: an unresolved caller must not
	 * read as an authenticated one.
	 */
	authMethod: 'api_key' | 'oauth' | null
	/** MCP client family. A hint from the User-Agent, never the raw header. */
	client: McpClient
	/** Whether the resolved caller is a person or an agent; null when unresolved. */
	actorType: 'human' | 'agent' | null
	/**
	 * When the call was observed, as a coarse tiebreak for the multi-replica
	 * caveat in `lib/mcp-trace-seq.ts`. Supplied by the caller rather than
	 * stamped here, because this function runs after the request path's async
	 * work — reading the clock at capture time would order events by how long
	 * their actor lookup happened to take. `seq` remains authoritative.
	 */
	tsMs?: number
	/** Protocol era of the request. Absent when the classifier faulted. */
	mcpEra?: McpEra
	/** Allowlisted protocol version label. Never the raw header value. */
	mcpProtocolVersion?: McpProtocolVersionLabel
}

/**
 * Reduce an arguments object to its sorted key names. Values are dropped
 * entirely — not stringified, not typed, not truncated. Non-object arguments
 * (a bare string, an array, null) yield an empty list rather than leaking
 * their contents.
 */
// Key names are only a safe thing to record because they are *names*. Nothing
// stops a caller passing `{"Acquire the Nakatomi account": 1}`, which would put
// the very free text this event exists to exclude into analytics under the
// guise of a key. On the HTTP path these args come straight off the wire with
// no schema in between, so the constraint has to be applied here. Mirrors
// `argKeysSchema` in @maskin/shared.
const ARG_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/
const MAX_ARG_KEYS = 64

export function argKeys(args: unknown): string[] {
	if (!args || typeof args !== 'object' || Array.isArray(args)) return []
	return Object.keys(args as Record<string, unknown>)
		.filter((k) => ARG_KEY_RE.test(k))
		.sort()
		.slice(0, MAX_ARG_KEYS)
}

/** Narrow the actors.type column to the two values the event carries. */
export function normalizeActorType(type: string | null | undefined): 'human' | 'agent' | null {
	return type === 'human' || type === 'agent' ? type : null
}

/**
 * Best-effort capture. Never throws and is not awaited by the MCP request
 * path — a PostHog outage must not slow down or fail a tool call.
 */
export async function captureMcpToolCall(
	workspaceId: string,
	trace: McpToolCallTrace,
): Promise<void> {
	const props: PosthogEventProps = {
		workspace_id: workspaceId,
		agent_actor_id: trace.agentActorId,
		auth_method: trace.authMethod,
		client: trace.client,
		actor_type: trace.actorType,
		session_id: trace.sessionId,
		session_source: trace.sessionSource,
		seq: trace.seq,
		tool_name: trace.toolName,
		arg_keys: trace.argKeys,
		arg_count: trace.argKeys.length,
		ok: trace.ok,
		error_class: trace.errorClass,
		duration_ms: trace.durationMs,
		response_bytes: trace.responseBytes,
		request_bytes: trace.requestBytes ?? null,
		http_status: trace.httpStatus ?? null,
		transport: trace.transport,
		// Coarse tiebreak for the multi-replica caveat documented in
		// `lib/mcp-trace-seq.ts`. `seq` remains the authoritative ordering.
		ts_ms: trace.tsMs ?? Date.now(),
		mcp_era: trace.mcpEra,
		mcp_protocol_version: trace.mcpProtocolVersion,
	}
	// distinct_id: the calling agent when we could resolve it, else the
	// workspace — same fallback the misfire path uses.
	await capturePosthogEvent(MCP_TOOL_CALL_EVENT, trace.agentActorId ?? workspaceId, props)
}

// One event per `initialize` or `server/discover` request, including the ones
// the legacy server rejects: a modern client bounced before modern mode is on
// shows up here as adoption demand instead of vanishing. Not sampled — legacy
// stateless clients send `initialize` about once per session, which is small
// next to the tool-call volume.
export const MCP_HANDSHAKE_EVENT = 'mcp_handshake'

/** Distinct id when neither an actor nor a workspace is known. PostHog drops an
 *  empty one silently, so the fallback is a fixed non-empty value. */
export const MCP_HANDSHAKE_ANONYMOUS_DISTINCT_ID = 'mcp-anonymous'

export interface McpHandshakeTrace {
	handshakeMethod: 'initialize' | 'server_discover'
	/** `rejected_version`: the server bounced the version or method. `error`:
	 *  any other failure, including no response at all. */
	outcome: 'ok' | 'rejected_version' | 'error'
	mcpEra?: McpEra
	mcpProtocolVersion?: McpProtocolVersionLabel
	client: McpClient
	transport: 'http'
	authMethod: 'api_key' | 'oauth' | null
	agentActorId: string | null
}

export async function captureMcpHandshake(
	workspaceId: string,
	trace: McpHandshakeTrace,
): Promise<void> {
	await capturePosthogEvent(
		MCP_HANDSHAKE_EVENT,
		trace.agentActorId ?? (workspaceId || MCP_HANDSHAKE_ANONYMOUS_DISTINCT_ID),
		{
			handshake_method: trace.handshakeMethod,
			outcome: trace.outcome,
			mcp_era: trace.mcpEra,
			mcp_protocol_version: trace.mcpProtocolVersion,
			client: trace.client,
			transport: trace.transport,
			auth_method: trace.authMethod,
			workspace_id: workspaceId,
			agent_actor_id: trace.agentActorId,
		},
	)
}
