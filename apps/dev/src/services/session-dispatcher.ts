import type { Database } from '@maskin/db'
import { agentServers, sessions } from '@maskin/db/schema'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { ClaudeRefreshHoldError } from '../lib/claude-oauth'
import { recordEvent } from '../lib/events/record-event'
import { LlmCredentialsUnavailableError } from '../lib/llm-routing'
import { logger } from '../lib/logger'
import {
	AgentServerAuthError,
	AgentServerClient,
	AgentServerHttpError,
	type AgentServerRow,
	type ServerHealth,
	type StartSessionRequest,
} from './agent-server-client'
import type { DispatchResult } from './session-dispatch-queue'

const TERMINAL_STATUSES: readonly string[] = ['completed', 'failed', 'timeout', 'user_stopped']
const DISPATCHABLE_STATUSES: readonly string[] = ['pending', 'queued', 'starting']

type ClaimResult = 'claimed' | 'server_full' | 'not_dispatchable'

/**
 * Routes a session-start over HTTPS to the least-loaded `active`
 * `agent_servers` row. The dispatcher is the `DispatchFn` the T12 queue calls
 * when a row becomes ready — it does not poll the queue itself.
 *
 * Load is `count(sessions WHERE agent_server_id = $ AND status IN
 * ('starting','running')) / max_concurrent_sessions`. Rows already at or above
 * capacity are excluded; if the candidate set is empty the dispatcher returns
 * `no_capacity` so the queue parks the row at its backoff.
 *
 * The session row's `agent_server_id` is set BEFORE the POST so any concurrent
 * dispatcher sees the slot consumed when computing load. The set is one
 * conditional UPDATE that also checks the server's capacity (see `claimSlot`),
 * so a stale pick cannot push a server past `max_concurrent_sessions`. If the
 * POST fails the field is rolled back, freeing the slot before the queue retries.
 *
 * If a dispatch attempt is interrupted after claiming a slot but before it
 * either completes or rolls back (e.g. the process is killed mid-dispatch by
 * a deploy), the session is left pinned to that server. A retry MUST target
 * the same server it's already pinned to — `dispatch()` checks for this via
 * `getStickyAssignment()` before falling back to `pickLeastLoadedServer()`.
 * Without this, a retry that picks a different (now less-loaded) server would
 * have its claim rejected by `claimSlot`'s same-server check and be wrongly
 * reported as a `permanent_failure`, discarding a session that was likely
 * still recoverable. See MASKIN-DEV-6.
 */

export type StartSessionRequestBuilder = (sessionId: string) => Promise<StartSessionRequest | null>

export type AgentServerClientFactory = (server: AgentServerRow) => AgentServerClient

/**
 * Delivers a session's opening turn once it's dispatched. Mirrors the
 * local-Docker `launchContainer()` path in session-manager.ts, which calls
 * `writeInput()` right after `attachStdin()` — interactive sessions have no
 * `ACTION_PROMPT` env var (see buildLaunchSpec), so `agent-run.sh`'s
 * interactive branch blocks forever reading `claude`'s stdin from
 * `/sessions/:id/input/stream` until something POSTs `/sessions/:id/input`.
 * No-ops for non-interactive sessions (their prompt already went in via env).
 *
 * `firstStart` is false when the row had already been dispatched before (a resume
 * after a pause reuses the same row), so the caller can tell a first start from a
 * resume.
 */
export type SeedInteractiveTurnFn = (
	sessionId: string,
	opts: { firstStart: boolean },
) => Promise<void>

export interface SessionDispatcherDeps {
	db: Database
	/**
	 * Builds the `StartSessionRequest` (image, env, memory, cpus) for a session.
	 * Returns `null` when the session row vanished or is no longer in a
	 * dispatchable state — the dispatcher treats that as a permanent failure
	 * so the queue stops retrying a session that can't be built.
	 */
	buildStartRequest: StartSessionRequestBuilder
	/** Constructs an `AgentServerClient` for a chosen server row. */
	clientFactory?: AgentServerClientFactory
	/** See `SeedInteractiveTurnFn`. Optional so tests that don't exercise interactive dispatch can omit it. */
	seedInteractiveTurn?: SeedInteractiveTurnFn
	/**
	 * Asked once per candidate when a fresh server is picked. A server that answers
	 * `red` is skipped; `green` and `unknown` are used. Omitted → no health check,
	 * which is how every server was picked before this existed.
	 */
	checkServerHealth?: (server: { id: string; url: string }) => Promise<ServerHealth>
	/**
	 * Called when a start finds servers with free capacity and every one of them answered
	 * red, so nothing can start. The dispatcher still parks the start; this is the hook
	 * that turns a silent skip into an alert. A throw is logged and ignored.
	 */
	onNoEligibleServer?: (info: NoEligibleServerInfo) => Promise<unknown>
}

export interface RedServer {
	id: string
	url: string
	reason: string
}

export interface NoEligibleServerInfo {
	sessionId: string
	idempotencyKey: string
	red: RedServer[]
}

export interface PickedServer {
	server: { id: string; url: string }
	active: number
	max: number
}

export class SessionDispatcher {
	private readonly db: Database
	private readonly buildStartRequest: StartSessionRequestBuilder
	private readonly clientFactory: AgentServerClientFactory
	private readonly seedInteractiveTurn?: SeedInteractiveTurnFn
	private readonly checkServerHealth?: SessionDispatcherDeps['checkServerHealth']
	private readonly onNoEligibleServer?: SessionDispatcherDeps['onNoEligibleServer']

	constructor(deps: SessionDispatcherDeps) {
		this.db = deps.db
		this.buildStartRequest = deps.buildStartRequest
		this.clientFactory = deps.clientFactory ?? ((server) => new AgentServerClient({ server }))
		this.seedInteractiveTurn = deps.seedInteractiveTurn
		this.checkServerHealth = deps.checkServerHealth
		this.onNoEligibleServer = deps.onNoEligibleServer
	}

	/**
	 * `DispatchFn` for the T12 session-dispatch queue. Picks a server, claims
	 * the session row's slot on it, dispatches over HTTPS, and rolls back the
	 * slot on failure.
	 */
	dispatch = async (sessionId: string, idempotencyKey: string): Promise<DispatchResult> => {
		let picked = await this.getStickyAssignment(sessionId)
		if (!picked) {
			const pick = await this.pickServer()
			picked = pick.picked
			if (!picked) {
				if (pick.red.length > 0)
					await this.reportNoEligibleServer(sessionId, idempotencyKey, pick.red)
				return { kind: 'no_capacity' }
			}
		}

		const claim = await this.claimSlot(sessionId, picked.server.id)
		if (claim === 'server_full') {
			// Another dispatch took the last slot between our pick and our claim.
			// Nothing was written, so park the row like any other full pool.
			logger.info('Agent-server filled up before the slot claim', {
				sessionId,
				agentServerId: picked.server.id,
			})
			return { kind: 'no_capacity' }
		}
		if (claim === 'not_dispatchable') {
			// The session row is gone or already terminal — refuse the dispatch
			// permanently so the queue stops retrying.
			return {
				kind: 'permanent_failure',
				error: `Session ${sessionId} not in dispatchable state`,
			}
		}

		// Fetch the secret only after committing to this server so the full pool's
		// bearer tokens are never in memory at the same time.
		let secret: string | null
		try {
			secret = await this.fetchSecret(picked.server.id)
		} catch (err) {
			await this.releaseSlot(sessionId, picked.server.id)
			return {
				kind: 'transient_failure',
				error: `fetchSecret threw: ${err instanceof Error ? err.message : String(err)}`,
			}
		}
		if (!secret) {
			await this.releaseSlot(sessionId, picked.server.id)
			return {
				kind: 'transient_failure',
				error: `agent-server ${picked.server.id} no longer in DB`,
			}
		}
		const serverRow: AgentServerRow = { ...picked.server, secret }

		let request: StartSessionRequest | null
		try {
			request = await this.buildStartRequest(sessionId)
		} catch (err) {
			await this.releaseSlot(sessionId, picked.server.id)
			// The launch must wait for running sessions before the Claude token is
			// refreshed (a refresh would revoke their token). Not a failure and not
			// a full pool: park the row and ask again after the hold's own interval.
			if (err instanceof ClaudeRefreshHoldError) {
				logger.info('Session launch held until running sessions finish', {
					sessionId,
					runningSessions: err.runningSessions,
				})
				return { kind: 'no_capacity', retryInMs: err.retryInMs }
			}
			// A workspace whose credentials are actually dead fails identically on
			// every server, every attempt. Retrying it five times with backoff only
			// delays the explanation the user needs — and the generic
			// "dispatch exhausted" message it eventually lands on actively points
			// away from the real cause. Fail once, with the reason attached.
			//
			// But only when the credential was shown to be dead. When we merely
			// could not reach Anthropic to check (our own 15s timeout, a 5xx from
			// the token endpoint), the retry is exactly what recovers it — and
			// hard-failing would tell the user to reconnect a subscription that
			// was never broken. Those stay transient.
			if (err instanceof LlmCredentialsUnavailableError && !err.transient) {
				return {
					kind: 'permanent_failure',
					error: err.detail,
					failureReason: err.toFailureReason(),
					noCredentialsConfigured: err.noCredentialsConfigured,
				}
			}
			return {
				kind: 'transient_failure',
				error: `buildStartRequest threw: ${err instanceof Error ? err.message : String(err)}`,
			}
		}
		if (!request) {
			await this.releaseSlot(sessionId, picked.server.id)
			return {
				kind: 'permanent_failure',
				error: `Session ${sessionId} not dispatchable (gone or terminal)`,
			}
		}

		const client = this.clientFactory(serverRow)
		let startAccepted = false
		try {
			const response = await client.startSession(request)
			startAccepted = true
			const marked = await this.markDispatched(sessionId, picked.server.id, response.sandboxName)
			if (!marked) {
				// The row left pending/queued/starting while startSession was in
				// flight, so the sandbox we just created may have no owner.
				await this.stopOrphanedSandbox(client, sessionId, picked.server.id)
				return {
					kind: 'permanent_failure',
					error: `Session ${sessionId} left a dispatchable state while its sandbox was starting`,
				}
			}
			if (this.seedInteractiveTurn) {
				try {
					await this.seedInteractiveTurn(sessionId, { firstStart: marked.firstStart })
				} catch (err) {
					// Don't fail the dispatch over this — the sandbox is already up and
					// the session is still usable via a later /input call, just without
					// its opening turn. Same rationale as launchContainer's local path.
					logger.error('Failed to seed initial interactive turn after remote dispatch', {
						sessionId,
						agentServerId: picked.server.id,
						error: err instanceof Error ? err.message : String(err),
					})
				}
			}
			logger.info('Session dispatched to agent-server', {
				sessionId,
				idempotencyKey,
				agentServerId: picked.server.id,
				agentServerUrl: picked.server.url,
				sandboxName: response.sandboxName,
				load: picked.active / picked.max,
			})
			return { kind: 'dispatched' }
		} catch (err) {
			await this.releaseSlot(sessionId, picked.server.id)
			if (err instanceof AgentServerAuthError) {
				logger.error('agent-server rejected bearer token — secret rotation race', {
					sessionId,
					agentServerId: picked.server.id,
					agentServerUrl: picked.server.url,
				})
				// 401 won't fix itself by retrying — needs an operator to rotate
				// the secret in the `agent_servers` row. Permanent failure stops
				// the queue from burning attempts on it.
				return {
					kind: 'permanent_failure',
					error: `agent-server ${picked.server.url} rejected bearer token`,
				}
			}
			const message = err instanceof Error ? err.message : String(err)
			logger.warn('agent-server dispatch transient failure', {
				sessionId,
				agentServerId: picked.server.id,
				agentServerUrl: picked.server.url,
				// true: the server accepted the start and this side failed afterwards, so a
				// run exists there that the retries will be refused against (409).
				startAccepted,
				error: message,
			})
			return {
				kind: 'transient_failure',
				error: message,
				previousRunEnding:
					err instanceof AgentServerHttpError &&
					err.status === 409 &&
					err.body.includes('previous_run_still_ending'),
			}
		}
	}

	/**
	 * If `sessionId` is already pinned to a server from an earlier, interrupted
	 * dispatch attempt, returns that server so the retry stays sticky to it
	 * instead of `pickLeastLoadedServer()` choosing a different one (which
	 * `claimSlot` would then correctly refuse — see the class-level doc
	 * comment / MASKIN-DEV-6). Returns `null` when the session isn't pinned
	 * yet. If it's pinned to a server row that no longer exists (e.g.
	 * decommissioned mid-dispatch) or that has since transitioned away from
	 * `active` (e.g. an operator started draining/disabling it while the
	 * session was pinned), releases the stale pin and returns `null` so the
	 * caller falls through to a fresh `pickLeastLoadedServer()` pick — mirrors
	 * that method's own `status = 'active'` filter so a retry never lands on a
	 * server the operator has intentionally taken out of rotation.
	 */
	private async getStickyAssignment(sessionId: string): Promise<PickedServer | null> {
		const [session] = await this.db
			.select({ agentServerId: sessions.agentServerId })
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)
		if (!session?.agentServerId) return null

		const serverId = session.agentServerId
		const [row] = await this.db
			.select({
				id: agentServers.id,
				url: agentServers.url,
				status: agentServers.status,
				max: agentServers.maxConcurrentSessions,
				active: sql<number>`COALESCE((
					SELECT COUNT(*)::int
					FROM sessions
					WHERE sessions.agent_server_id = agent_servers.id
					  AND sessions.status IN ('starting','running')
				), 0)`,
			})
			.from(agentServers)
			.where(eq(agentServers.id, serverId))
			.limit(1)

		if (!row || row.status !== 'active') {
			await this.releaseStickyPin(sessionId, serverId)
			return null
		}

		return {
			server: { id: row.id, url: row.url },
			active: Number(row.active) || 0,
			max: row.max,
		}
	}

	/**
	 * Releases a stale sticky pin found by `getStickyAssignment()`. Unlike the
	 * `releaseSlot()` calls in `dispatch()` (which run inside branches that
	 * already return a typed `DispatchResult` on failure), this one runs
	 * *before* `dispatch()` has committed to a server for this attempt — so a
	 * DB error here must not throw out of `getStickyAssignment()` and propagate
	 * as an unhandled rejection. On failure we log and still return, and the
	 * caller falls through to `pickLeastLoadedServer()` regardless; the stale
	 * pin is retried on the next dispatch attempt.
	 */
	private async releaseStickyPin(sessionId: string, serverId: string): Promise<void> {
		try {
			await this.releaseSlot(sessionId, serverId)
		} catch (err) {
			logger.warn('Failed to release stale sticky pin', {
				sessionId,
				agentServerId: serverId,
				error: err instanceof Error ? err.message : String(err),
			})
		}
	}

	/**
	 * Returns the `active` agent-server with the lowest load (active sessions
	 * over its `max_concurrent_sessions`). Servers at or above capacity are
	 * excluded. Ties break by `id` for stability so a flapping seed order
	 * doesn't pingpong between equally-loaded hosts.
	 */
	async pickLeastLoadedServer(): Promise<PickedServer | null> {
		return (await this.pickServer()).picked
	}

	/**
	 * `red` is filled only when no server was picked because every server with free
	 * capacity answered red. A full pool leaves it empty: that is plain backpressure.
	 */
	private async pickServer(): Promise<{ picked: PickedServer | null; red: RedServer[] }> {
		const rows = await this.db
			.select({
				id: agentServers.id,
				url: agentServers.url,
				max: agentServers.maxConcurrentSessions,
				active: sql<number>`COALESCE((
					SELECT COUNT(*)::int
					FROM sessions
					WHERE sessions.agent_server_id = agent_servers.id
					  AND sessions.status IN ('starting','running')
				), 0)`,
			})
			.from(agentServers)
			.where(eq(agentServers.status, 'active'))

		const candidates: PickedServer[] = []
		for (const row of rows) {
			const active = Number(row.active) || 0
			const max = row.max
			if (max <= 0 || active >= max) continue
			candidates.push({ server: { id: row.id, url: row.url }, active, max })
		}
		// Least loaded first; ties break by id so equally-loaded hosts don't pingpong.
		candidates.sort(
			(a, b) => a.active / a.max - b.active / b.max || (a.server.id < b.server.id ? -1 : 1),
		)

		if (!this.checkServerHealth) return { picked: candidates[0] ?? null, red: [] }
		// Walk down the list until one is not red. All red → null, so the caller parks
		// the start like a full pool and tries again on the queue's backoff.
		const red: RedServer[] = []
		for (const candidate of candidates) {
			const health = await this.checkServerHealth(candidate.server)
			if (health.status !== 'red') return { picked: candidate, red: [] }
			red.push({ ...candidate.server, reason: health.reason })
			logger.warn('Skipping agent-server that reports red', {
				agentServerId: candidate.server.id,
				agentServerUrl: candidate.server.url,
				reason: health.reason,
			})
		}
		return { picked: null, red }
	}

	private async reportNoEligibleServer(
		sessionId: string,
		idempotencyKey: string,
		red: RedServer[],
	): Promise<void> {
		if (!this.onNoEligibleServer) return
		try {
			await this.onNoEligibleServer({ sessionId, idempotencyKey, red })
		} catch (err) {
			logger.warn('No-eligible-server alert failed', {
				sessionId,
				error: err instanceof Error ? err.message : String(err),
			})
		}
	}

	private async fetchSecret(serverId: string): Promise<string | null> {
		const [row] = await this.db
			.select({ secret: agentServers.secret })
			.from(agentServers)
			.where(eq(agentServers.id, serverId))
			.limit(1)
		return row?.secret ?? null
	}

	/**
	 * Claim the session's slot on `serverId` in one conditional UPDATE: the row
	 * gets `agent_server_id` only if it is still pending/queued/starting, not
	 * pinned to another server, and the server's other starting/running sessions
	 * number fewer than its `max_concurrent_sessions` at the moment of the update.
	 * The count excludes this session, so re-claiming the same (session, server)
	 * stays idempotent and a sticky retry never needs a second slot.
	 *
	 * Under READ COMMITTED, two concurrent UPDATEs for different sessions each
	 * count against their own snapshot and would both pass the check. The
	 * per-server advisory lock serializes them; the UPDATE is a separate
	 * statement so it takes a fresh snapshot that sees the previous claim.
	 *
	 * `claimed` — the slot is held. `server_full` — the session is dispatchable
	 * but the server has no free slot (or is no longer active); nothing was
	 * written. `not_dispatchable` — the session row is gone, terminal, or pinned
	 * elsewhere. The follow-up read only picks which of the last two to report.
	 */
	private async claimSlot(sessionId: string, serverId: string): Promise<ClaimResult> {
		const claimed = await this.db.transaction(async (tx) => {
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent_server_slot:${serverId}`}::text, 0))`,
			)
			const [row] = await tx
				.update(sessions)
				.set({ agentServerId: serverId, updatedAt: new Date() })
				.where(
					and(
						eq(sessions.id, sessionId),
						inArray(sessions.status, ['pending', 'queued', 'starting']),
						sql`(${sessions.agentServerId} IS NULL OR ${sessions.agentServerId} = ${serverId})`,
						// Literal, table-qualified columns: see the correlated-subquery entry
						// in .claude/rules/known-pitfalls.md.
						sql`(
							SELECT COUNT(*)
							FROM sessions AS held
							WHERE held.agent_server_id = ${serverId}::uuid
							  AND held.status IN ('starting','running')
							  AND held.id <> sessions.id
						) < (
							SELECT agent_servers.max_concurrent_sessions
							FROM agent_servers
							WHERE agent_servers.id = ${serverId}::uuid
							  AND agent_servers.status = 'active'
						)`,
					),
				)
				.returning({ id: sessions.id })
			return Boolean(row)
		})
		if (claimed) return 'claimed'

		const [session] = await this.db
			.select({ status: sessions.status, agentServerId: sessions.agentServerId })
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)
		const dispatchable =
			session !== undefined &&
			DISPATCHABLE_STATUSES.includes(session.status) &&
			(session.agentServerId === null || session.agentServerId === serverId)
		return dispatchable ? 'server_full' : 'not_dispatchable'
	}

	private async releaseSlot(sessionId: string, serverId: string): Promise<void> {
		await this.db
			.update(sessions)
			.set({ agentServerId: null, updatedAt: new Date() })
			.where(and(eq(sessions.id, sessionId), eq(sessions.agentServerId, serverId)))
	}

	private async markDispatched(
		sessionId: string,
		serverId: string,
		sandboxName: string,
	): Promise<{ firstStart: boolean } | null> {
		const [session] = await this.db
			.select({
				config: sessions.config,
				workspaceId: sessions.workspaceId,
				actorId: sessions.actorId,
				startedAt: sessions.startedAt,
			})
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)
		const config = (session?.config ?? {}) as Record<string, unknown>
		const timeoutSeconds = (config.timeout_seconds as number) ?? 7200
		const now = new Date()
		const [updated] = await this.db
			.update(sessions)
			.set({
				status: 'running',
				// The reaper reads session_state, not status. Without this the row
				// keeps its default 'queued' and is later rescued into 'starting'
				// and failed as startup_stalled while the sandbox is alive.
				sessionState: 'running',
				stateEnteredAt: now,
				agentServerId: serverId,
				containerId: sandboxName,
				startedAt: now,
				timeoutAt: new Date(now.getTime() + timeoutSeconds * 1000),
				updatedAt: now,
			})
			.where(
				and(
					eq(sessions.id, sessionId),
					inArray(sessions.status, ['pending', 'queued', 'starting']),
				),
			)
			.returning({ id: sessions.id })

		// Same rationale as the local-container path in session-manager.ts —
		// without this, the frontend never learns the session left 'pending'
		// and live-activity surfaces (e.g. the chat typing indicator) never
		// refetch to pick it up.
		if (updated && session) {
			await recordEvent(this.db, {
				workspaceId: session.workspaceId,
				actorId: session.actorId,
				action: 'session_started',
				entityType: 'session',
				entityId: sessionId,
				data: {},
			})
		}
		// A row that already had a startedAt is a resume (same row, re-queued after a pause).
		return updated ? { firstStart: !session?.startedAt } : null
	}

	/**
	 * Stops whatever run an agent server holds for `sessionId`. Used when the queue gives up on
	 * a start: the session row may no longer name a server (a failed attempt releases its slot),
	 * so with no pin every active server is asked. Stopping is idempotent and answers
	 * `sandbox-not-found` where the session never ran. One server failing to answer is logged
	 * and does not stop the others.
	 */
	stopRun = async (sessionId: string): Promise<void> => {
		const [session] = await this.db
			.select({ agentServerId: sessions.agentServerId })
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)
		const servers = await this.db
			.select({ id: agentServers.id, url: agentServers.url, secret: agentServers.secret })
			.from(agentServers)
			.where(
				session?.agentServerId
					? eq(agentServers.id, session.agentServerId)
					: eq(agentServers.status, 'active'),
			)
		for (const server of servers) {
			try {
				const { stopped } = await this.clientFactory(server).stopSession(sessionId, {
					reason: 'fail',
					source: 'dispatch-queue',
				})
				if (stopped !== 'sandbox-not-found') {
					logger.warn('Stopped the agent-server run of a session whose start was given up', {
						sessionId,
						agentServerId: server.id,
						stopped,
					})
				}
			} catch (err) {
				logger.error('Failed to stop the agent-server run of a session whose start was given up', {
					sessionId,
					agentServerId: server.id,
					error: err instanceof Error ? err.message : String(err),
				})
			}
		}
	}

	/**
	 * Called when markDispatched matched nothing: the sandbox startSession just
	 * created is not tied to a live row. Stops it only when the row is truly
	 * terminal. A running, paused or waiting_for_input row means another worker
	 * owns the same session id, and stopping by id would kill its sandbox.
	 * Best-effort: a failed stop is logged, never thrown, so the caller still
	 * returns a typed DispatchResult.
	 */
	private async stopOrphanedSandbox(
		client: AgentServerClient,
		sessionId: string,
		serverId: string,
	): Promise<void> {
		try {
			const [row] = await this.db
				.select({ status: sessions.status })
				.from(sessions)
				.where(eq(sessions.id, sessionId))
				.limit(1)
			if (row && !TERMINAL_STATUSES.includes(row.status)) return
			await client.stopSession(sessionId, { reason: 'stop', source: 'dispatch-queue' })
			logger.warn('Stopped orphaned sandbox for a session that left a dispatchable state', {
				sessionId,
				agentServerId: serverId,
			})
		} catch (err) {
			logger.error('Failed to stop orphaned sandbox', {
				sessionId,
				agentServerId: serverId,
				error: err instanceof Error ? err.message : String(err),
			})
		}
	}
}
