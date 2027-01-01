import { agentServers, sessions } from '@maskin/db/schema'
import { describe, expect, it, vi } from 'vitest'
import { ClaudeRefreshHoldError } from '../../lib/claude-oauth'
import { LlmCredentialsUnavailableError } from '../../lib/llm-routing'
import {
	AgentServerAuthError,
	type AgentServerClient,
	AgentServerHttpError,
	type AgentServerRow,
	type ServerHealth,
	type StartSessionRequest,
	type StartSessionResponse,
} from '../../services/agent-server-client'
import { SessionDispatcher } from '../../services/session-dispatcher'

type ServerStub = AgentServerRow & { max: number }

type SessionStub = {
	id: string
	status: string
	agentServerId: string | null
	containerId: string | null
	startedAt: Date | null
	sessionState?: string
}

function fakeDb(servers: ServerStub[], sessionsRows: SessionStub[]) {
	const sessionsById = new Map(sessionsRows.map((s) => [s.id, s]))
	const insertedEvents: Array<Record<string, unknown>> = []

	// pickLeastLoadedServer issues .select({...}).from(agentServers).where(...).
	// We satisfy that one shape and compute `active` from sessionsRows directly.
	const select = (_columns?: Record<string, unknown>) => ({
		from: (_table: unknown) => ({
			where: (_predicate: unknown) => {
				// stopOrphanedSandbox re-reads just the row's status.
				if (_columns && Object.keys(_columns).join() === 'status') {
					const rows = [...sessionsById.values()].map((r) => ({ status: r.status }))
					return { limit: (n: number) => Promise.resolve(rows.slice(0, n)) }
				}
				// claimSlot re-reads the row's status and pin after a zero-row claim.
				if (_columns && Object.keys(_columns).join() === 'status,agentServerId') {
					const rows = [...sessionsById.values()].map((r) => ({
						status: r.status,
						agentServerId: r.agentServerId,
					}))
					return { limit: (n: number) => Promise.resolve(rows.slice(0, n)) }
				}
				// markDispatched reads the row's prior startedAt (first start vs resume).
				if (_columns && Object.keys(_columns).join() === 'config,workspaceId,actorId,startedAt') {
					const rows = [...sessionsById.values()].map((r) => ({
						config: {},
						workspaceId: 'w-1',
						actorId: 'a-1',
						startedAt: r.startedAt,
					}))
					return { limit: (n: number) => Promise.resolve(rows.slice(0, n)) }
				}
				const rows = servers
					.filter((s) => (s.status as unknown as string) === 'active')
					.map((s) => {
						const active = sessionsRows.filter(
							(row) =>
								row.agentServerId === s.id &&
								(row.status === 'starting' || row.status === 'running'),
						).length
						return { id: s.id, url: s.url, secret: s.secret, max: s.max, active }
					})
				const promise = Promise.resolve(rows) as Promise<typeof rows> & {
					limit: (n: number) => Promise<typeof rows>
				}
				promise.limit = (n: number) => Promise.resolve(rows.slice(0, n))
				return promise
			},
		}),
	})

	// The dispatcher issues three distinct UPDATEs against `sessions`:
	//   1. claimSlot     — set agentServerId=<string> (no status, no containerId)
	//   2. markDispatched — set status='running' + containerId
	//   3. releaseSlot   — set agentServerId=null
	// Route each by patch content; the fake holds one row per session_id and
	// applies the patch when the row is in a state the real WHERE would match.
	const update = (_table: unknown) => ({
		set: (patch: Record<string, unknown>) => ({
			where: (_predicate: unknown) => {
				const apply = (): Array<{ id: string }> => {
					const updated: Array<{ id: string }> = []
					for (const row of sessionsById.values()) {
						if (
							typeof patch.agentServerId === 'string' &&
							patch.status === undefined &&
							patch.containerId === undefined
						) {
							// claimSlot: dispatchable + (NULL or already pinned to serverId)
							const dispatchable =
								row.status === 'pending' || row.status === 'queued' || row.status === 'starting'
							if (
								dispatchable &&
								(row.agentServerId === null || row.agentServerId === patch.agentServerId)
							) {
								row.agentServerId = patch.agentServerId
								updated.push({ id: row.id })
								break
							}
						} else if (patch.status === 'running') {
							// markDispatched: row was just claimed and is still dispatchable
							if (
								row.agentServerId &&
								(row.status === 'pending' || row.status === 'queued' || row.status === 'starting')
							) {
								row.status = 'running'
								row.sessionState = patch.sessionState as string | undefined
								row.containerId = (patch.containerId as string) ?? row.containerId
								row.startedAt = new Date()
								updated.push({ id: row.id })
								break
							}
						} else if (patch.agentServerId === null) {
							// releaseSlot: undo claim
							if (row.agentServerId) {
								row.agentServerId = null
								updated.push({ id: row.id })
								break
							}
						}
					}
					return updated
				}
				const promise = Promise.resolve().then(() => {
					apply()
				}) as Promise<unknown> & {
					returning: (proj?: unknown) => Promise<Array<{ id: string }>>
				}
				promise.returning = (_proj?: unknown) => Promise.resolve(apply())
				return promise
			},
		}),
	})

	// markDispatched inserts an `events` row (entityType 'session') once a
	// session reaches 'running' — the frontend's live-activity surfaces (e.g.
	// the chat typing indicator) rely on this to refetch past a stale
	// 'pending' snapshot. No-op the write but record it for assertions.
	const insert = (_table: unknown) => ({
		values: (row: Record<string, unknown>) => {
			insertedEvents.push(row)
			return Promise.resolve()
		},
	})

	// claimSlot takes a per-server advisory lock (execute) inside a transaction.
	// The fake is single-threaded, so the lock is a no-op and tx is the fake itself.
	const fake = {
		select,
		update,
		insert,
		execute: () => Promise.resolve([]),
		transaction: <T>(fn: (tx: unknown) => Promise<T>) => fn(fake),
		_sessions: sessionsById,
		_insertedEvents: insertedEvents,
	}
	return fake
}

function defaultStartReq(sessionId: string): StartSessionRequest {
	return { sessionId, image: 'agent-base:latest', env: { SESSION_ID: sessionId } }
}

function startResponse(sessionId: string): StartSessionResponse {
	return {
		sessionId,
		sandboxName: `sb-${sessionId}`,
		connection: { host: 'agent-finland.maskin.test', port: 3001 },
	}
}

function makeClient(impl: Partial<AgentServerClient> = {}): AgentServerClient {
	return {
		startSession: vi.fn(),
		postJson: vi.fn(),
		...impl,
	} as unknown as AgentServerClient
}

describe('SessionDispatcher.pickLeastLoadedServer', () => {
	it('returns null when no active servers exist', async () => {
		const db = fakeDb([], [])
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: db as any,
			buildStartRequest: async () => null,
		})
		await expect(dispatcher.pickLeastLoadedServer()).resolves.toBeNull()
	})

	it('returns null when every active server is at capacity', async () => {
		const servers: ServerStub[] = [
			{ id: 'a', url: 'https://a.test', secret: 'sa', status: 'active' as never, max: 1 },
		]
		const sessionsRows: SessionStub[] = [
			{
				id: 's-pin',
				status: 'running',
				agentServerId: 'a',
				containerId: null,
				startedAt: null,
			},
		]
		const db = fakeDb(servers, sessionsRows)
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: db as any,
			buildStartRequest: async () => null,
		})
		await expect(dispatcher.pickLeastLoadedServer()).resolves.toBeNull()
	})

	it('picks the lowest-load server (load = active / max)', async () => {
		const servers: ServerStub[] = [
			{ id: 'a', url: 'https://a.test', secret: 'sa', status: 'active' as never, max: 10 },
			{ id: 'b', url: 'https://b.test', secret: 'sb', status: 'active' as never, max: 4 },
		]
		// a: 5/10 = 0.5, b: 1/4 = 0.25 → b wins
		const sessionsRows: SessionStub[] = [
			...Array.from({ length: 5 }, (_, i) => ({
				id: `pin-a-${i}`,
				status: 'running',
				agentServerId: 'a',
				containerId: null,
				startedAt: null,
			})),
			{
				id: 'pin-b-0',
				status: 'starting',
				agentServerId: 'b',
				containerId: null,
				startedAt: null,
			},
		]
		const db = fakeDb(servers, sessionsRows)
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: db as any,
			buildStartRequest: async () => null,
		})
		const picked = await dispatcher.pickLeastLoadedServer()
		expect(picked?.server.id).toBe('b')
		expect(picked?.active).toBe(1)
		expect(picked?.max).toBe(4)
	})

	it('breaks load ties by server id ascending', async () => {
		const servers: ServerStub[] = [
			{ id: 'b', url: 'https://b.test', secret: 'sb', status: 'active' as never, max: 4 },
			{ id: 'a', url: 'https://a.test', secret: 'sa', status: 'active' as never, max: 4 },
		]
		const db = fakeDb(servers, [])
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: db as any,
			buildStartRequest: async () => null,
		})
		const picked = await dispatcher.pickLeastLoadedServer()
		expect(picked?.server.id).toBe('a')
	})

	it('counts both starting and running sessions toward load', async () => {
		const servers: ServerStub[] = [
			{ id: 'a', url: 'https://a.test', secret: 'sa', status: 'active' as never, max: 10 },
		]
		const sessionsRows: SessionStub[] = [
			{ id: 'r1', status: 'running', agentServerId: 'a', containerId: null, startedAt: null },
			{ id: 's1', status: 'starting', agentServerId: 'a', containerId: null, startedAt: null },
			// completed should not count
			{ id: 'c1', status: 'completed', agentServerId: 'a', containerId: null, startedAt: null },
		]
		const db = fakeDb(servers, sessionsRows)
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: db as any,
			buildStartRequest: async () => null,
		})
		const picked = await dispatcher.pickLeastLoadedServer()
		expect(picked?.active).toBe(2)
	})

	it('excludes non-active servers (draining, disabled)', async () => {
		const servers: ServerStub[] = [
			{ id: 'a', url: 'https://a.test', secret: 'sa', status: 'draining' as never, max: 10 },
			{ id: 'b', url: 'https://b.test', secret: 'sb', status: 'disabled' as never, max: 10 },
		]
		const db = fakeDb(servers, [])
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: db as any,
			buildStartRequest: async () => null,
		})
		await expect(dispatcher.pickLeastLoadedServer()).resolves.toBeNull()
	})
})

describe('SessionDispatcher.pickLeastLoadedServer with health checks', () => {
	const twoServers = (): ServerStub[] => [
		{ id: 'a', url: 'https://a.test', secret: 'sa', status: 'active' as never, max: 4 },
		{ id: 'b', url: 'https://b.test', secret: 'sb', status: 'active' as never, max: 4 },
	]
	const make = (
		checkServerHealth: (server: { id: string; url: string }) => Promise<ServerHealth>,
	) =>
		new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: fakeDb(twoServers(), []) as any,
			buildStartRequest: async () => null,
			checkServerHealth,
		})

	it('skips a server that reports red and takes the next one', async () => {
		const dispatcher = make(async (s) =>
			s.id === 'a' ? { status: 'red', reason: 'disk_low' } : { status: 'green' },
		)
		const picked = await dispatcher.pickLeastLoadedServer()
		expect(picked?.server.id).toBe('b')
	})

	it('uses the server again once it answers green', async () => {
		let aHealth: ServerHealth = { status: 'red', reason: 'storage_unavailable' }
		const dispatcher = make(async (s) => (s.id === 'a' ? aHealth : { status: 'green' }))
		expect((await dispatcher.pickLeastLoadedServer())?.server.id).toBe('b')
		aHealth = { status: 'green' }
		expect((await dispatcher.pickLeastLoadedServer())?.server.id).toBe('a')
	})

	it('treats an unknown answer (timeout, network error) like green', async () => {
		const dispatcher = make(async () => ({ status: 'unknown' }))
		expect((await dispatcher.pickLeastLoadedServer())?.server.id).toBe('a')
	})

	it('parks the start (null) when every server is red', async () => {
		const dispatcher = make(async () => ({ status: 'red', reason: 'disk_low' }))
		await expect(dispatcher.pickLeastLoadedServer()).resolves.toBeNull()
	})

	it('dispatch returns no_capacity when every server is red', async () => {
		const dispatcher = make(async () => ({ status: 'red', reason: 'disk_low' }))
		await expect(dispatcher.dispatch('sess-1', 'key-1')).resolves.toEqual({ kind: 'no_capacity' })
	})

	it('reports every red server to onNoEligibleServer when none can start a session', async () => {
		const onNoEligibleServer = vi.fn(async () => {})
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: fakeDb(twoServers(), []) as any,
			buildStartRequest: async () => null,
			checkServerHealth: async (s) => ({ status: 'red', reason: `disk_low on ${s.id}` }),
			onNoEligibleServer,
		})
		await expect(dispatcher.dispatch('sess-1', 'key-1')).resolves.toEqual({ kind: 'no_capacity' })
		expect(onNoEligibleServer).toHaveBeenCalledWith({
			sessionId: 'sess-1',
			idempotencyKey: 'key-1',
			red: [
				{ id: 'a', url: 'https://a.test', reason: 'disk_low on a' },
				{ id: 'b', url: 'https://b.test', reason: 'disk_low on b' },
			],
		})
	})

	it('does not call onNoEligibleServer when one server is red and one is green', async () => {
		const onNoEligibleServer = vi.fn(async () => {})
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: fakeDb(twoServers(), []) as any,
			buildStartRequest: async () => null,
			checkServerHealth: async (s) =>
				s.id === 'a' ? { status: 'red', reason: 'disk_low' } : { status: 'green' },
			onNoEligibleServer,
		})
		await dispatcher.dispatch('sess-1', 'key-1')
		expect(onNoEligibleServer).not.toHaveBeenCalled()
	})

	it('does not call onNoEligibleServer when the pool is simply full', async () => {
		const onNoEligibleServer = vi.fn(async () => {})
		const full = Array.from({ length: 4 }, (_, i) => ({
			id: `pin-${i}`,
			status: 'running',
			agentServerId: 'a',
			containerId: null,
			startedAt: null,
		}))
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: fakeDb([twoServers()[0]], full) as any,
			buildStartRequest: async () => null,
			checkServerHealth: async () => ({ status: 'red', reason: 'disk_low' }),
			onNoEligibleServer,
		})
		await expect(dispatcher.dispatch('sess-1', 'key-1')).resolves.toEqual({ kind: 'no_capacity' })
		expect(onNoEligibleServer).not.toHaveBeenCalled()
	})

	it('still parks the start when onNoEligibleServer throws', async () => {
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: fakeDb(twoServers(), []) as any,
			buildStartRequest: async () => null,
			checkServerHealth: async () => ({ status: 'red', reason: 'disk_low' }),
			onNoEligibleServer: async () => {
				throw new Error('boom')
			},
		})
		await expect(dispatcher.dispatch('sess-1', 'key-1')).resolves.toEqual({ kind: 'no_capacity' })
	})

	it('does not ask a server that is already full', async () => {
		const seen: string[] = []
		const servers = twoServers()
		const db = fakeDb(servers, [
			...Array.from({ length: 4 }, (_, i) => ({
				id: `pin-a-${i}`,
				status: 'running',
				agentServerId: 'a',
				containerId: null,
				startedAt: null,
			})),
		])
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: db as any,
			buildStartRequest: async () => null,
			checkServerHealth: async (s) => {
				seen.push(s.id)
				return { status: 'green' }
			},
		})
		expect((await dispatcher.pickLeastLoadedServer())?.server.id).toBe('b')
		expect(seen).toEqual(['b'])
	})
})

describe('SessionDispatcher.dispatch', () => {
	const SERVER: ServerStub = {
		id: 'srv-1',
		url: 'https://agent-finland.maskin.test:3001',
		secret: 'bearer-secret',
		status: 'active' as never,
		max: 10,
	}

	function setup(sessionsRows: SessionStub[], clientImpl: Partial<AgentServerClient> = {}) {
		const db = fakeDb([SERVER], sessionsRows)
		const client = makeClient(clientImpl)
		const buildStartRequest = vi.fn(async (sessionId: string) => defaultStartReq(sessionId))
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: db as any,
			buildStartRequest,
			clientFactory: () => client,
		})
		return { dispatcher, db, client, buildStartRequest }
	}

	it('returns no_capacity when no server has free capacity', async () => {
		const db = fakeDb(
			[{ ...SERVER, max: 1 }],
			[
				{
					id: 'pin',
					status: 'running',
					agentServerId: SERVER.id,
					containerId: null,
					startedAt: null,
				},
			],
		)
		const client = makeClient()
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: db as any,
			buildStartRequest: async () => defaultStartReq('s'),
			clientFactory: () => client,
		})
		const result = await dispatcher.dispatch('s-new', 'dispatch:s-new')
		expect(result).toEqual({ kind: 'no_capacity' })
		expect(client.startSession).not.toHaveBeenCalled()
	})

	it('dispatches and marks the session running + container=sandboxName on 2xx', async () => {
		const sess: SessionStub = {
			id: 's-1',
			status: 'starting',
			agentServerId: null,
			containerId: null,
			startedAt: null,
		}
		const startSession = vi.fn(async (_req: StartSessionRequest) => startResponse('s-1'))
		const { dispatcher, client, db } = setup([sess], { startSession })

		const result = await dispatcher.dispatch('s-1', 'dispatch:s-1')

		expect(result).toEqual({ kind: 'dispatched' })
		expect(client.startSession).toHaveBeenCalledTimes(1)
		expect(client.startSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's-1' }))
		expect(sess.agentServerId).toBe(SERVER.id)
		expect(sess.status).toBe('running')
		// Regression guard: the reaper reads session_state, not status. A row
		// that goes running without it is later failed as startup_stalled.
		expect(sess.sessionState).toBe('running')
		expect(sess.containerId).toBe('sb-s-1')
		// Regression guard: without this event, live-activity surfaces (e.g.
		// the chat typing indicator) never learn the session left 'pending'.
		expect(db._insertedEvents).toContainEqual(
			expect.objectContaining({
				action: 'session_started',
				entityType: 'session',
				entityId: 's-1',
			}),
		)
	})

	// Regression: markDispatched used to guard on status NOT IN (completed,
	// failed), so it resurrected paused/snapshotting rows to running, and ignored a
	// miss on a terminal row, leaving the freshly created sandbox with no owner.
	it.each(['paused', 'snapshotting', 'waiting_for_input'])(
		'does not resurrect a %s session to running',
		async (status) => {
			const sess: SessionStub = {
				id: 's-1',
				status: 'starting',
				agentServerId: null,
				containerId: null,
				startedAt: null,
			}
			const startSession = vi.fn(async (_req: StartSessionRequest) => {
				sess.status = status
				return startResponse('s-1')
			})
			const stopSession = vi.fn()
			const seedInteractiveTurn = vi.fn()
			const db = fakeDb([SERVER], [sess])
			const client = makeClient({ startSession, stopSession })
			const dispatcher = new SessionDispatcher({
				// biome-ignore lint/suspicious/noExplicitAny: fake DB
				db: db as any,
				buildStartRequest: async (id) => defaultStartReq(id),
				clientFactory: () => client,
				seedInteractiveTurn,
			})

			const result = await dispatcher.dispatch('s-1', 'dispatch:s-1')

			expect(result.kind).toBe('permanent_failure')
			expect(sess.status).toBe(status)
			expect(sess.containerId).toBeNull()
			expect(db._insertedEvents).toHaveLength(0)
			expect(seedInteractiveTurn).not.toHaveBeenCalled()
			// Another worker may own this session id; stopping by id would kill its sandbox.
			expect(stopSession).not.toHaveBeenCalled()
		},
	)

	it.each(['completed', 'failed', 'timeout', 'user_stopped'])(
		'stops the orphaned sandbox when the session went %s while startSession was in flight',
		async (status) => {
			const sess: SessionStub = {
				id: 's-1',
				status: 'starting',
				agentServerId: null,
				containerId: null,
				startedAt: null,
			}
			const startSession = vi.fn(async (_req: StartSessionRequest) => {
				sess.status = status
				return startResponse('s-1')
			})
			const stopSession = vi.fn(async () => ({ stopped: 'sandbox-stopped' as const }))
			const { dispatcher, db } = setup([sess], { startSession, stopSession })

			const result = await dispatcher.dispatch('s-1', 'dispatch:s-1')

			expect(result.kind).toBe('permanent_failure')
			expect(sess.status).toBe(status)
			expect(db._insertedEvents).toHaveLength(0)
			expect(stopSession).toHaveBeenCalledWith('s-1', { reason: 'stop', source: 'dispatch-queue' })
		},
	)

	it('still returns permanent_failure when stopping the orphaned sandbox throws', async () => {
		const sess: SessionStub = {
			id: 's-1',
			status: 'starting',
			agentServerId: null,
			containerId: null,
			startedAt: null,
		}
		const startSession = vi.fn(async (_req: StartSessionRequest) => {
			sess.status = 'completed'
			return startResponse('s-1')
		})
		const stopSession = vi.fn(async () => {
			throw new Error('agent-server unreachable')
		})
		const { dispatcher } = setup([sess], { startSession, stopSession })

		const result = await dispatcher.dispatch('s-1', 'dispatch:s-1')

		expect(result.kind).toBe('permanent_failure')
		expect(stopSession).toHaveBeenCalledTimes(1)
	})

	it('maps 401 to permanent_failure and releases the slot', async () => {
		const sess: SessionStub = {
			id: 's-1',
			status: 'starting',
			agentServerId: null,
			containerId: null,
			startedAt: null,
		}
		const startSession = vi.fn(async () => {
			throw new AgentServerAuthError({ id: SERVER.id, url: SERVER.url })
		})
		const { dispatcher } = setup([sess], { startSession })

		const result = await dispatcher.dispatch('s-1', 'dispatch:s-1')

		expect(result.kind).toBe('permanent_failure')
		if (result.kind === 'permanent_failure') {
			expect(result.error).toContain('rejected bearer token')
		}
		// slot released so another dispatcher can re-pick this server
		expect(sess.agentServerId).toBeNull()
		expect(sess.status).toBe('starting')
	})

	it('marks a 409 previous_run_still_ending refusal so the queue waits for the old run', async () => {
		const sess: SessionStub = {
			id: 's-1',
			status: 'starting',
			agentServerId: null,
			containerId: null,
			startedAt: null,
		}
		const startSession = vi.fn(async () => {
			throw new AgentServerHttpError(
				{ id: SERVER.id, url: SERVER.url },
				409,
				'{"error":"previous_run_still_ending"}',
			)
		})
		const { dispatcher } = setup([sess], { startSession })

		const result = await dispatcher.dispatch('s-1', 'dispatch:s-1')

		expect(result).toMatchObject({ kind: 'transient_failure', previousRunEnding: true })
	})

	it('maps generic HTTP failures to transient_failure and releases the slot', async () => {
		const sess: SessionStub = {
			id: 's-1',
			status: 'starting',
			agentServerId: null,
			containerId: null,
			startedAt: null,
		}
		const startSession = vi.fn(async () => {
			throw new AgentServerHttpError({ id: SERVER.id, url: SERVER.url }, 503, 'unavailable')
		})
		const { dispatcher } = setup([sess], { startSession })

		const result = await dispatcher.dispatch('s-1', 'dispatch:s-1')

		expect(result.kind).toBe('transient_failure')
		if (result.kind === 'transient_failure') {
			expect(result.error).toContain('503')
		}
		expect(sess.agentServerId).toBeNull()
	})

	it('returns permanent_failure when buildStartRequest returns null', async () => {
		const sess: SessionStub = {
			id: 's-1',
			status: 'starting',
			agentServerId: null,
			containerId: null,
			startedAt: null,
		}
		const startSession = vi.fn()
		const { dispatcher, buildStartRequest } = setup([sess], { startSession })
		buildStartRequest.mockResolvedValueOnce(null)

		const result = await dispatcher.dispatch('s-1', 'dispatch:s-1')

		expect(result.kind).toBe('permanent_failure')
		expect(startSession).not.toHaveBeenCalled()
		// slot released
		expect(sess.agentServerId).toBeNull()
	})

	// The dispatcher's permanent-vs-transient split is itself a classification
	// decision, so the two branches below are where a regression would be both
	// silent and directly on the incident path: getting it wrong either strands
	// a recoverable session or tells a user to reconnect a working subscription.
	it('fails a dead credential permanently, with the reason attached', async () => {
		const sess: SessionStub = {
			id: 's-1',
			status: 'starting',
			agentServerId: null,
			containerId: null,
			startedAt: null,
		}
		const startSession = vi.fn()
		const { dispatcher, buildStartRequest } = setup([sess], { startSession })
		buildStartRequest.mockRejectedValueOnce(
			new LlmCredentialsUnavailableError('the connected Claude subscription was rejected', false),
		)

		const result = await dispatcher.dispatch('s-1', 'dispatch:s-1')

		expect(result.kind).toBe('permanent_failure')
		if (result.kind === 'permanent_failure') {
			expect(result.failureReason?.reason_code).toBe('not_logged_in')
			// The actionable half: this is the message that sends the user to
			// Settings → Keys, and it must only appear for a credential we have
			// actually seen rejected.
			expect(result.failureReason?.human_message).toMatch(/Connect a Claude subscription/i)
		}
		expect(startSession).not.toHaveBeenCalled()
		expect(sess.agentServerId).toBeNull()
	})

	it('keeps an unreachable credential check transient so the retry can recover it', async () => {
		const sess: SessionStub = {
			id: 's-1',
			status: 'starting',
			agentServerId: null,
			containerId: null,
			startedAt: null,
		}
		const startSession = vi.fn()
		const { dispatcher, buildStartRequest } = setup([sess], { startSession })
		// What the 15s CLAUDE_CREDENTIAL_TIMEOUT_MS abort produces: we never
		// learned anything about the credential, only that we could not ask.
		buildStartRequest.mockRejectedValueOnce(
			new LlmCredentialsUnavailableError(
				'the Claude token endpoint could not be reached to refresh an expired token',
				true,
			),
		)

		const result = await dispatcher.dispatch('s-1', 'dispatch:s-1')

		// Transient, so the queue's backoff gets another attempt at it rather
		// than closing the session out on our own network blip.
		expect(result.kind).toBe('transient_failure')
		expect(sess.agentServerId).toBeNull()
	})

	it('seeds the initial interactive turn after a successful dispatch', async () => {
		const sess: SessionStub = {
			id: 's-1',
			status: 'starting',
			agentServerId: null,
			containerId: null,
			startedAt: null,
		}
		const startSession = vi.fn(async (_req: StartSessionRequest) => startResponse('s-1'))
		const db = fakeDb([SERVER], [sess])
		const client = makeClient({ startSession })
		const seedInteractiveTurn = vi.fn(async () => {})
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: db as any,
			buildStartRequest: async (sessionId) => defaultStartReq(sessionId),
			clientFactory: () => client,
			seedInteractiveTurn,
		})

		const result = await dispatcher.dispatch('s-1', 'dispatch:s-1')

		expect(result).toEqual({ kind: 'dispatched' })
		expect(seedInteractiveTurn).toHaveBeenCalledTimes(1)
		expect(seedInteractiveTurn).toHaveBeenCalledWith('s-1', { firstStart: true })
	})

	it('tells the seed turn a resumed row is not a first start', async () => {
		// A resume reuses the row: it already has a startedAt from the first dispatch.
		const sess: SessionStub = {
			id: 's-1',
			status: 'pending',
			agentServerId: null,
			containerId: null,
			startedAt: new Date('2026-12-03T08:00:00.000Z'),
		}
		const startSession = vi.fn(async (_req: StartSessionRequest) => startResponse('s-1'))
		const db = fakeDb([SERVER], [sess])
		const client = makeClient({ startSession })
		const seedInteractiveTurn = vi.fn(async () => {})
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: db as any,
			buildStartRequest: async (sessionId) => defaultStartReq(sessionId),
			clientFactory: () => client,
			seedInteractiveTurn,
		})

		await dispatcher.dispatch('s-1', 'dispatch:s-1')

		expect(seedInteractiveTurn).toHaveBeenCalledWith('s-1', { firstStart: false })
	})

	it('still reports dispatched when seedInteractiveTurn throws', async () => {
		const sess: SessionStub = {
			id: 's-1',
			status: 'starting',
			agentServerId: null,
			containerId: null,
			startedAt: null,
		}
		const startSession = vi.fn(async (_req: StartSessionRequest) => startResponse('s-1'))
		const db = fakeDb([SERVER], [sess])
		const client = makeClient({ startSession })
		const seedInteractiveTurn = vi.fn(async () => {
			throw new Error('agent-server unreachable')
		})
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: db as any,
			buildStartRequest: async (sessionId) => defaultStartReq(sessionId),
			clientFactory: () => client,
			seedInteractiveTurn,
		})

		const result = await dispatcher.dispatch('s-1', 'dispatch:s-1')

		// Sandbox is already up — a seed failure must not undo the dispatch or
		// release the slot back to the pool.
		expect(result).toEqual({ kind: 'dispatched' })
		expect(sess.status).toBe('running')
		expect(sess.agentServerId).toBe(SERVER.id)
	})

	it('returns transient_failure when buildStartRequest throws', async () => {
		const sess: SessionStub = {
			id: 's-1',
			status: 'starting',
			agentServerId: null,
			containerId: null,
			startedAt: null,
		}
		const startSession = vi.fn()
		const { dispatcher, buildStartRequest } = setup([sess], { startSession })
		buildStartRequest.mockRejectedValueOnce(new Error('LLM routing blew up'))

		const result = await dispatcher.dispatch('s-1', 'dispatch:s-1')

		expect(result.kind).toBe('transient_failure')
		expect(startSession).not.toHaveBeenCalled()
		expect(sess.agentServerId).toBeNull()
	})

	it('parks a launch held for a token refresh with its own retry delay and frees the slot', async () => {
		const sess: SessionStub = {
			id: 's-1',
			status: 'starting',
			agentServerId: null,
			containerId: null,
			startedAt: null,
		}
		const startSession = vi.fn()
		const { dispatcher, buildStartRequest } = setup([sess], { startSession })
		buildStartRequest.mockRejectedValueOnce(new ClaudeRefreshHoldError(15_000, 2, Date.now()))

		const result = await dispatcher.dispatch('s-1', 'dispatch:s-1')

		expect(result).toEqual({ kind: 'no_capacity', retryInMs: 15_000 })
		expect(startSession).not.toHaveBeenCalled()
		expect(sess.agentServerId).toBeNull()
	})
})

describe('SessionDispatcher.dispatch — sticky assignment', () => {
	/**
	 * getStickyAssignment() must not honor a pin to a server that has since
	 * been taken out of rotation — a bare id lookup with no status filter
	 * would otherwise route a brand-new session start to a server the
	 * operator is draining/disabling, unlike pickLeastLoadedServer()'s
	 * `status = 'active'` filter.
	 */
	it('releases a pin to a non-active server and falls back to a fresh pick', async () => {
		const pinnedId = 'draining-server'
		const freshId = 'fresh-server'
		let released = false
		const db = {
			select: (_columns?: Record<string, unknown>) => ({
				from: (table: unknown) => ({
					where: (_predicate: unknown) => {
						const rows =
							table === sessions
								? [{ agentServerId: pinnedId }]
								: table === agentServers
									? released
										? [
												{
													id: freshId,
													url: 'https://fresh.test',
													secret: 'fresh-secret',
													max: 10,
													active: 0,
												},
											]
										: [
												{
													id: pinnedId,
													url: 'https://draining.test',
													secret: 'draining-secret',
													status: 'draining',
													max: 10,
												},
											]
									: []
						const promise = Promise.resolve(rows) as Promise<typeof rows> & {
							limit: (n: number) => Promise<typeof rows>
						}
						promise.limit = (n: number) => Promise.resolve(rows.slice(0, n))
						return promise
					},
				}),
			}),
			update: (_table: unknown) => ({
				set: (patch: Record<string, unknown>) => ({
					where: (_predicate: unknown) => {
						if (patch.agentServerId === null) released = true
						const promise = Promise.resolve() as Promise<unknown> & {
							returning: (proj?: unknown) => Promise<Array<{ id: string }>>
						}
						promise.returning = () => Promise.resolve([{ id: 's-1' }])
						return promise
					},
				}),
			}),
			insert: (_table: unknown) => ({
				values: (_row: Record<string, unknown>) => Promise.resolve(),
			}),
			execute: () => Promise.resolve([]),
			transaction: <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
		}
		const client = makeClient({
			startSession: vi.fn(async (_req: StartSessionRequest) => startResponse('s-1')),
		})
		let targetedServer: AgentServerRow | undefined
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: db as any,
			buildStartRequest: async (sessionId) => defaultStartReq(sessionId),
			clientFactory: (server) => {
				targetedServer = server
				return client
			},
		})

		const result = await dispatcher.dispatch('s-1', 'dispatch:s-1')

		expect(released).toBe(true)
		expect(targetedServer?.id).toBe(freshId)
		expect(result).toEqual({ kind: 'dispatched' })
	})

	/**
	 * If releasing a stale/non-active sticky pin itself fails (e.g. a DB
	 * blip), that failure must not propagate out of dispatch() as an
	 * unhandled rejection — every other failure mode in dispatch() resolves
	 * to a typed DispatchResult, and this one must too.
	 */
	it('does not throw when releasing a stale sticky pin fails', async () => {
		const db = {
			select: (_columns?: Record<string, unknown>) => ({
				from: (table: unknown) => ({
					where: (_predicate: unknown) => {
						// sessions lookup: pinned to a server whose row no longer exists.
						// agentServers lookup: empty, both for the sticky check and the
						// fresh pickLeastLoadedServer() fallback.
						const rows = table === sessions ? [{ agentServerId: 'ghost-server' }] : []
						const promise = Promise.resolve(rows) as Promise<typeof rows> & {
							limit: (n: number) => Promise<typeof rows>
						}
						promise.limit = (n: number) => Promise.resolve(rows.slice(0, n))
						return promise
					},
				}),
			}),
			update: (_table: unknown) => ({
				set: (patch: Record<string, unknown>) => ({
					where: (_predicate: unknown) => {
						if (patch.agentServerId === null) {
							return Promise.reject(new Error('connection reset'))
						}
						const promise = Promise.resolve() as Promise<unknown> & {
							returning: (proj?: unknown) => Promise<Array<{ id: string }>>
						}
						promise.returning = () => Promise.resolve([])
						return promise
					},
				}),
			}),
		}
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: db as any,
			buildStartRequest: async () => defaultStartReq('s-ghost'),
		})

		const result = await dispatcher.dispatch('s-ghost', 'dispatch:s-ghost')

		// No active servers exist once the (failed) stale-pin release falls
		// through to a fresh pick — the call still resolves, it never throws.
		expect(result).toEqual({ kind: 'no_capacity' })
	})
})

describe('SessionDispatcher.stopRun', () => {
	const SERVERS: ServerStub[] = [
		{ id: 'a', url: 'https://a.test', secret: 'sa', status: 'active' as never, max: 5 },
		{ id: 'b', url: 'https://b.test', secret: 'sb', status: 'active' as never, max: 5 },
	]
	const unpinned = (): SessionStub => ({
		id: 's-1',
		status: 'failed',
		agentServerId: null,
		containerId: null,
		startedAt: null,
	})

	it('asks every active server to stop a session that is not pinned to one', async () => {
		const stopSession = vi.fn(async () => ({ stopped: 'sandbox-stopped' as const }))
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: fakeDb(SERVERS, [unpinned()]) as any,
			buildStartRequest: async () => null,
			clientFactory: () => makeClient({ stopSession }),
		})

		await dispatcher.stopRun('s-1')

		expect(stopSession).toHaveBeenCalledTimes(2)
		expect(stopSession).toHaveBeenCalledWith('s-1', { reason: 'fail', source: 'dispatch-queue' })
	})

	it('keeps going when one server does not answer', async () => {
		const stopSession = vi
			.fn()
			.mockRejectedValueOnce(new Error('connection refused'))
			.mockResolvedValueOnce({ stopped: 'sandbox-stopped' })
		const dispatcher = new SessionDispatcher({
			// biome-ignore lint/suspicious/noExplicitAny: fake DB
			db: fakeDb(SERVERS, [unpinned()]) as any,
			buildStartRequest: async () => null,
			clientFactory: () => makeClient({ stopSession }),
		})

		await expect(dispatcher.stopRun('s-1')).resolves.toBeUndefined()

		expect(stopSession).toHaveBeenCalledTimes(2)
	})
})
