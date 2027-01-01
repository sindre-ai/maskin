import type {
	PushAgentFilesRequest,
	PushAgentFilesResponse,
	StopSessionRequest,
	StopSessionResponse,
} from '@maskin/shared'

// The shape of a row from the `agent_servers` table (T5). Kept inline so this
// client doesn't depend on the schema export landing on `bet/session-infra-scale`
// in any particular order — any caller can satisfy it with a Drizzle row, a
// seed fixture, or a hand-built object in a test.
export type AgentServerRow = {
	id: string
	url: string
	secret: string
}

// Client-side budget for the stop RPC. Must stay above the agent-server's own
// worst case for /sessions/:id/stop: listSandboxNames (10s) then `msb stop`
// (20s) in apps/agent-server/src/services/microsandbox.ts, so a slow but
// healthy stop is never cut short. The reaper runs its steps in series every
// 60s, so without a bound a hung agent-server would stall the whole pass.
// Applies to the stop call only; dispatch (startSession) can legitimately
// take about 70s and stays unbounded.
export const STOP_SESSION_TIMEOUT_MS = 45_000

// Budget for the dispatcher's health probe. Short on purpose: the probe runs on
// every session start, and a slow server must not slow the whole pool.
export const SERVER_HEALTH_TIMEOUT_MS = 2_000

export type ServerHealth =
	| { status: 'green' }
	| { status: 'red'; reason: string }
	| { status: 'unknown' }

/**
 * Asks an agent-server's unauthenticated GET /health. Only an explicit red
 * answer counts as red: a 503 whose body carries a `reason` (disk low, storage
 * down). A timeout, a network error, a 401 or any other reply is `unknown`,
 * which callers treat like green, so a network blip never takes a server out.
 */
export async function fetchServerHealth(
	server: { url: string },
	opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<ServerHealth> {
	const fetchImpl = opts.fetchImpl ?? fetch
	try {
		const res = await fetchImpl(joinUrl(server.url, '/health'), {
			signal: AbortSignal.timeout(opts.timeoutMs ?? SERVER_HEALTH_TIMEOUT_MS),
		})
		if (res.ok) return { status: 'green' }
		if (res.status !== 503) return { status: 'unknown' }
		const body = (await res.json()) as { reason?: unknown }
		return typeof body.reason === 'string' && body.reason !== ''
			? { status: 'red', reason: body.reason }
			: { status: 'unknown' }
	} catch {
		return { status: 'unknown' }
	}
}

export class AgentServerAuthError extends Error {
	readonly kind = 'unauthorized' as const
	constructor(readonly server: { id: string; url: string }) {
		super(`agent-server ${server.url} rejected bearer token`)
		this.name = 'AgentServerAuthError'
	}
}

export class AgentServerHttpError extends Error {
	constructor(
		readonly server: { id: string; url: string },
		readonly status: number,
		readonly body: string,
	) {
		super(`agent-server ${server.url} returned ${status}: ${body.slice(0, 200)}`)
		this.name = 'AgentServerHttpError'
	}
}

/**
 * One skill in the dispatch-payload manifest. Every attached workspace skill
 * lands as one of these; agent-server iterates the array, fetches each
 * `files[*].storageKey` from S3, and writes it to
 * `<sessionDir>/skills/<name>/<files[*].relativePath>` — reconstructing the
 * same on-disk shape `pullWorkspaceSkillsForAgent` builds on the dev-fallback
 * path, but on the host that actually mounts `<sessionDir>` as `/agent`
 * inside the guest.
 *
 * Kept structurally identical to
 * `WorkspaceSkillManifestEntry` in `agent-storage.ts`; treating them as
 * type-compatible lets `buildStartRequest` pass the resolver's output
 * straight through to `StartSessionRequest.skills` with no re-shaping.
 */
export type StartSessionSkillManifestEntry = {
	name: string
	files: { relativePath: string; storageKey: string }[]
}

export type StartSessionRequest = {
	sessionId: string
	image: string
	env?: Record<string, string>
	/**
	 * Keys the box must hold only a stand-in for (hidden saved keys). Each is declared to the
	 * sandbox engine with the sites its real value may go to, and is NOT in `env`. Omitted when
	 * empty, so an agent-server that predates the field gets the request it always got.
	 */
	secrets?: Array<{
		name: string
		value: string
		hosts: string[]
		query?: boolean
		body?: boolean
	}>
	memoryMib?: number
	cpus?: number
	sourceSessionId?: string
	/**
	 * Workspace skills to stage into `<sessionDir>/skills/` host-side, before
	 * `spawnSession` mounts the dir as `/agent` in the guest. Optional and
	 * omitted-when-empty so an agent-server image predating the field ignores
	 * it and boots identically to today (see agent-server SESSION_REQUEST_SCHEMA
	 * — the field passes through Zod's default-empty semantics).
	 */
	skills?: StartSessionSkillManifestEntry[]
}

export type StartSessionResponse = {
	sessionId: string
	sandboxName: string
	connection: { host: string; port: number }
	env_overflow_spilled?: number
	env_sanitized?: number
}

export type AgentServerClientDeps = {
	server: AgentServerRow
	fetchImpl?: typeof fetch
}

// Single dispatch surface for apps/dev → apps/agent-server. Always sets the
// shared bearer token and Content-Type so no caller can dispatch without auth.
// Surfaces 401 as a typed error so the dispatcher (T6) can distinguish a
// rotation race from a generic HTTP failure.
export class AgentServerClient {
	private readonly fetchImpl: typeof fetch

	constructor(private readonly deps: AgentServerClientDeps) {
		this.fetchImpl = deps.fetchImpl ?? fetch
	}

	startSession(req: StartSessionRequest): Promise<StartSessionResponse> {
		return this.postJson<StartSessionResponse>('/sessions', req)
	}

	async sendInput(
		sessionId: string,
		payload: { type: string; message: { role: string; content: string } },
		/** Shown to the agent with the turn; the agent-server builds the content blocks. */
		images?: Array<{ mediaType: string; data: string }>,
	): Promise<void> {
		await this.postJson<{ ok: boolean }>(`/sessions/${sessionId}/input`, {
			content: payload.message.content,
			...(images && images.length > 0
				? { images: images.map((i) => ({ media_type: i.mediaType, data: i.data })) }
				: {}),
		})
	}

	/**
	 * Switch the session's CLI onto another model for its next turns. The
	 * agent-server writes the control request in order with the user turns
	 * around it, so a switch followed by a turn applies to that turn.
	 */
	async setModel(sessionId: string, model: string): Promise<void> {
		await this.postJson<{ ok: boolean }>(`/sessions/${sessionId}/input`, { model })
	}

	/**
	 * Stop the remote sandbox for a session. Request carries the settle-side
	 * `{ reason, source }` so the agent-server can log a legible provenance
	 * on the forced-stop marker path. Response reports whether a sandbox was
	 * actually stopped, already gone, or never found — a non-error outcome
	 * for both `agent-completed` and `sandbox-exit` sources.
	 */
	async stopSession(sessionId: string, req: StopSessionRequest): Promise<StopSessionResponse> {
		return this.postJson<StopSessionResponse>(`/sessions/${sessionId}/stop`, req, {
			timeoutMs: STOP_SESSION_TIMEOUT_MS,
		})
	}

	/**
	 * Push the guest-side `learnings/` and `memory/` directories back to S3.
	 * Reads from the agent-server host's `<sessionDir>/{learnings,memory}/`
	 * (bind-mounted as `/agent/` inside the guest) and uploads to the S3
	 * prefixes documented in §6.4 of the settle-session spec. Missing
	 * directories are tolerated — the response reports zero-file entries
	 * with no error.
	 */
	async pushAgentFiles(
		sessionId: string,
		req: PushAgentFilesRequest,
	): Promise<PushAgentFilesResponse> {
		return this.postJson<PushAgentFilesResponse>(`/sessions/${sessionId}/push-agent-files`, req)
	}

	// Public to let lifecycle-route callers (T3 stop/snapshot/restore) reuse the
	// bearer + content-type plumbing without re-implementing it.
	async postJson<T>(path: string, body: unknown, opts: { timeoutMs?: number } = {}): Promise<T> {
		const url = joinUrl(this.deps.server.url, path)
		const res = await this.fetchImpl(url, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${this.deps.server.secret}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify(body),
			...(opts.timeoutMs ? { signal: AbortSignal.timeout(opts.timeoutMs) } : {}),
		})
		if (res.status === 401) {
			throw new AgentServerAuthError({ id: this.deps.server.id, url: this.deps.server.url })
		}
		if (!res.ok) {
			const text = await res.text().catch(() => '<unreadable body>')
			throw new AgentServerHttpError(
				{ id: this.deps.server.id, url: this.deps.server.url },
				res.status,
				text,
			)
		}
		return (await res.json()) as T
	}
}

function joinUrl(base: string, path: string): string {
	const trimmedBase = base.replace(/\/+$/, '')
	const trimmedPath = path.startsWith('/') ? path : `/${path}`
	return `${trimmedBase}${trimmedPath}`
}
