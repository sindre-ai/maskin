import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
	type DispatchFn,
	type DispatchResult,
	PREVIOUS_RUN_RETRY_MS,
	PREVIOUS_RUN_WAIT_CAP_MS,
	SessionDispatchQueue,
	dispatchIdempotencyKey,
} from '../../services/session-dispatch-queue'

type DispatchRow = {
	id: string
	sessionId: string
	idempotencyKey: string
	attempt: number
	maxAttempts: number
	status: 'pending' | 'failed'
	nextAttemptAt: Date
	lastError: string | null
	createdAt: Date
	updatedAt: Date
}

type SessionRow = {
	id: string
	workspaceId: string
	actorId: string
	status: string
	result: unknown
	completedAt: Date | null
	updatedAt: Date
	attemptNumber?: number
	retryAt?: Date | null
}

type EventRow = {
	workspaceId: string
	actorId: string
	action: string
	entityType: string
	entityId: string
	data: unknown
}

/**
 * Hand-rolled fake of just the drizzle methods the queue calls. Stores rows in
 * memory; transactions reuse the same store (no isolation) — sufficient for
 * single-process queue behavior tests.
 */
function makeFakeDb(
	opts: {
		dispatchRows?: DispatchRow[]
		sessionRows?: SessionRow[]
		/** Makes the `events` insert reject, to exercise its error boundary. */
		failEventInsert?: boolean
	} = {},
) {
	const dispatchRows: DispatchRow[] = [...(opts.dispatchRows ?? [])]
	const sessionRows: SessionRow[] = [...(opts.sessionRows ?? [])]
	const events: EventRow[] = []
	let nextId = 1
	const newId = () => `row-${nextId++}`

	const matchTable = (table: unknown) => {
		const name = (table as { _?: { name?: string } } | undefined)?._?.name
		return name ?? ''
	}

	const buildApi = () => {
		const api = {
			insert(table: unknown) {
				const name = matchTable(table)
				return {
					values(value: Partial<DispatchRow> | EventRow) {
						if (name === 'events') {
							if (opts.failEventInsert) return Promise.reject(new Error('events insert failed'))
							events.push(value as EventRow)
							return Promise.resolve()
						}
						return {
							onConflictDoNothing() {
								if (name === 'session_dispatch_attempts') {
									const v = value as Partial<DispatchRow>
									const existing = dispatchRows.find((r) => r.sessionId === v.sessionId)
									if (!existing) {
										dispatchRows.push({
											id: newId(),
											sessionId: v.sessionId ?? '',
											idempotencyKey: v.idempotencyKey ?? '',
											attempt: 0,
											maxAttempts: v.maxAttempts ?? 5,
											status: 'pending',
											nextAttemptAt: v.nextAttemptAt ?? new Date(),
											lastError: null,
											createdAt: new Date(),
											updatedAt: new Date(),
										})
									}
								}
								return Promise.resolve()
							},
						}
					},
				}
			},
			select(_columns?: unknown) {
				return {
					from(table: unknown) {
						const name = matchTable(table)
						const ctx: {
							rows: (DispatchRow | SessionRow)[]
							sorted: boolean
							predicate: ((r: DispatchRow | SessionRow) => boolean) | null
						} = {
							rows:
								name === 'session_dispatch_attempts'
									? dispatchRows.slice()
									: name === 'sessions'
										? sessionRows.slice()
										: [],
							sorted: false,
							predicate: null,
						}
						const chain = {
							where(predicate: { __pred: (r: DispatchRow | SessionRow) => boolean }) {
								ctx.predicate = predicate.__pred
								return chain
							},
							orderBy(_o: unknown) {
								ctx.sorted = true
								return chain
							},
							limit(n: number) {
								let out = ctx.predicate ? ctx.rows.filter(ctx.predicate) : ctx.rows
								if (ctx.sorted && name === 'session_dispatch_attempts') {
									out = (out as DispatchRow[])
										.slice()
										.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
								}
								const limited = out.slice(0, n)
								const promise: Promise<unknown> & {
									for: (_lock: string, _opts?: { skipLocked?: boolean }) => Promise<unknown>
								} = Object.assign(Promise.resolve(limited), {
									for: (_lock: string, _opts?: { skipLocked?: boolean }) =>
										Promise.resolve(limited),
								})
								return promise
							},
						}
						return chain
					},
				}
			},
			update(table: unknown) {
				const name = matchTable(table)
				return {
					set(values: Partial<DispatchRow & SessionRow>) {
						const chain = {
							where(predicate: { __pred: (r: DispatchRow | SessionRow) => boolean }) {
								const arr =
									name === 'session_dispatch_attempts'
										? dispatchRows
										: name === 'sessions'
											? sessionRows
											: []
								const matches: (DispatchRow | SessionRow)[] = []
								for (const r of arr) {
									if (predicate.__pred(r)) {
										Object.assign(r, values)
										matches.push(r)
									}
								}
								const returningPromise: Promise<unknown> & {
									returning: (_columns?: unknown) => Promise<unknown>
								} = Object.assign(Promise.resolve(matches), {
									returning: (_columns?: unknown) => Promise.resolve(matches),
								})
								return returningPromise
							},
						}
						return chain
					},
				}
			},
			delete(table: unknown) {
				const name = matchTable(table)
				return {
					where(predicate: { __pred: (r: DispatchRow | SessionRow) => boolean }) {
						if (name === 'session_dispatch_attempts') {
							for (let i = dispatchRows.length - 1; i >= 0; i--) {
								const row = dispatchRows[i]
								if (row && predicate.__pred(row)) dispatchRows.splice(i, 1)
							}
						}
						return Promise.resolve()
					},
				}
			},
			transaction<T>(cb: (tx: typeof api) => Promise<T>): Promise<T> {
				return cb(api)
			},
		}
		return api
	}

	const api = buildApi()
	return { db: api, dispatchRows, sessionRows, events }
}

/**
 * settleSession revokes the session's API keys after its terminal write. That query runs against
 * the api_keys table, which the schema and drizzle stubs below don't model, so it is stubbed out
 * here; its own behaviour is covered in packages/auth.
 */
vi.mock('@maskin/auth', () => ({
	revokeSessionKeys: vi.fn(async () => []),
}))

/**
 * Replace drizzle's opaque predicate types with a `__pred` function the fake
 * DB can evaluate against rows in memory. Real drizzle ignores the body — only
 * the fake reads `__pred`.
 */
vi.mock('drizzle-orm', async () => {
	const eq = (col: { __name: string }, v: unknown) => ({
		__pred: (r: Record<string, unknown>) => r[col.__name] === v,
	})
	// Like drizzle's `and`, skips an `undefined` condition.
	const and = (...preds: ({ __pred: (r: Record<string, unknown>) => boolean } | undefined)[]) => ({
		__pred: (r: Record<string, unknown>) => preds.every((p) => !p || p.__pred(r)),
	})
	const lte = (col: { __name: string }, v: Date) => ({
		__pred: (r: Record<string, unknown>) =>
			(r[col.__name] as Date | undefined)?.getTime?.() !== undefined &&
			(r[col.__name] as Date).getTime() <= v.getTime(),
	})
	const asc = (_col: unknown) => ({})
	// settleSession uses notInArray for its CAS on non-terminal statuses —
	// mirror the same predicate shape so the fake DB can honour it.
	const notInArray = (col: { __name: string }, values: unknown[]) => ({
		__pred: (r: Record<string, unknown>) => !values.includes(r[col.__name]),
	})
	// The queue has exactly one raw-SQL predicate: the
	// `status NOT IN ('completed','failed')` guard that stops markSessionFailed
	// from overwriting a session the dispatcher already finished. Modelling it
	// rather than returning `true` is what lets a test assert the guard holds —
	// a blanket-true `sql` silently makes every already-terminal case look
	// writable, which is the opposite of what the code does.
	const sql = (strings: TemplateStringsArray, ..._args: unknown[]) => {
		const text = Array.isArray(strings) ? strings.join('') : String(strings)
		if (text.includes("NOT IN ('completed','failed')")) {
			return {
				__pred: (r: Record<string, unknown>) => r.status !== 'completed' && r.status !== 'failed',
			}
		}
		return { __pred: () => true }
	}
	// relationship-links builds `isNull(relationships.endedAt)` when it loads.
	const isNull = (col: { __name: string }) => ({
		__pred: (r: Record<string, unknown>) => r[col.__name] == null,
	})
	return { eq, and, lte, asc, notInArray, isNull, sql }
})

/**
 * Replace `@maskin/db/schema` with stub column objects whose `__name` matches
 * the fake DB's row property names, plus a `_.name` on each table the fake
 * uses to route operations.
 */
vi.mock('@maskin/db/schema', () => {
	const col = (name: string) => ({ __name: name })
	return {
		relationships: { endedAt: col('endedAt') },
		sessionDispatchAttempts: {
			_: { name: 'session_dispatch_attempts' },
			id: col('id'),
			sessionId: col('sessionId'),
			idempotencyKey: col('idempotencyKey'),
			attempt: col('attempt'),
			maxAttempts: col('maxAttempts'),
			status: col('status'),
			nextAttemptAt: col('nextAttemptAt'),
			lastError: col('lastError'),
			createdAt: col('createdAt'),
		},
		sessions: {
			_: { name: 'sessions' },
			id: col('id'),
			workspaceId: col('workspaceId'),
			actorId: col('actorId'),
			status: col('status'),
			containerId: col('containerId'),
			agentServerId: col('agentServerId'),
			result: col('result'),
			attemptNumber: col('attemptNumber'),
			retryAt: col('retryAt'),
			// Columns settleSession's usage overlay names via `sql\`\`` — the
			// fake DB never applies the SQL delta, but the column stubs still
			// need to exist so the template interpolation doesn't reference
			// `undefined`.
			inputTokens: col('inputTokens'),
			outputTokens: col('outputTokens'),
			cacheReadInputTokens: col('cacheReadInputTokens'),
			cacheCreationInputTokens: col('cacheCreationInputTokens'),
			totalCostUsd: col('totalCostUsd'),
		},
		events: {
			_: { name: 'events' },
		},
		// work-read-service builds its column map from workItems when session-lifecycle loads, and
		// work-service names both tables. The queue never reads them, so any column name is a stub.
		workItems: new Proxy({ _: { name: 'work_items' } } as Record<string, unknown>, {
			get: (target, prop) => (prop in target ? target[prop as string] : col(String(prop))),
		}),
		workItemClaims: new Proxy({ _: { name: 'work_item_claims' } } as Record<string, unknown>, {
			get: (target, prop) => (prop in target ? target[prop as string] : col(String(prop))),
		}),
		// chat-notifications reads actors.metadata when it loads (the support relay marker), so the
		// stub needs the column even though this queue never touches the actors table.
		actors: {
			_: { name: 'actors' },
			metadata: col('metadata'),
		},
	}
})

function makeQueue(db: unknown, dispatchFn: DispatchFn, opts = {}) {
	return new SessionDispatchQueue(db as never, dispatchFn, {
		tickMs: 1_000_000,
		baseBackoffMs: 1_000,
		maxBackoffMs: 60_000,
		noCapacityBackoffMs: 5_000,
		maxAttempts: 3,
		batchSize: 5,
		leaseMs: 30_000,
		...opts,
	})
}

function aDispatchRow(overrides: Partial<DispatchRow> = {}): DispatchRow {
	return {
		id: 'd-1',
		sessionId: 's-1',
		idempotencyKey: dispatchIdempotencyKey('s-1'),
		attempt: 0,
		maxAttempts: 3,
		status: 'pending',
		nextAttemptAt: new Date('2026-06-12T08:00:00Z'),
		lastError: null,
		createdAt: new Date('2026-06-12T07:59:00Z'),
		updatedAt: new Date('2026-06-12T07:59:00Z'),
		...overrides,
	}
}

function aSessionRow(overrides: Partial<SessionRow> = {}): SessionRow {
	return {
		id: 's-1',
		workspaceId: 'ws-1',
		actorId: 'a-1',
		status: 'pending',
		result: null,
		completedAt: null,
		updatedAt: new Date('2026-06-12T07:59:00Z'),
		attemptNumber: 1,
		retryAt: null,
		...overrides,
	}
}

describe('dispatchIdempotencyKey', () => {
	it('is stable for the same session', () => {
		const a = dispatchIdempotencyKey('session-abc')
		const b = dispatchIdempotencyKey('session-abc')
		expect(a).toBe(b)
		expect(a).toBe('dispatch:session-abc')
	})

	it('differs across sessions', () => {
		expect(dispatchIdempotencyKey('a')).not.toBe(dispatchIdempotencyKey('b'))
	})
})

describe('SessionDispatchQueue.enqueue', () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date('2026-06-12T08:00:00Z'))
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it('inserts a row for a new session', async () => {
		const { db, dispatchRows } = makeFakeDb()
		const queue = makeQueue(db, async () => ({ kind: 'dispatched' }))

		const row = await queue.enqueue('session-new')

		expect(dispatchRows).toHaveLength(1)
		expect(row.sessionId).toBe('session-new')
		expect(row.idempotencyKey).toBe('dispatch:session-new')
		expect(row.attempt).toBe(0)
		expect(row.status).toBe('pending')
	})

	it('is a no-op when the session is already enqueued', async () => {
		const existing = aDispatchRow({ sessionId: 's-x', attempt: 2 })
		const { db, dispatchRows } = makeFakeDb({ dispatchRows: [existing] })
		const queue = makeQueue(db, async () => ({ kind: 'dispatched' }))

		const row = await queue.enqueue('s-x')

		expect(dispatchRows).toHaveLength(1)
		expect(row.attempt).toBe(2) // existing row left as-is
	})
})

describe('SessionDispatchQueue.tick — outcomes', () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date('2026-06-12T08:00:00Z'))
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	it('deletes the row on dispatched', async () => {
		const row = aDispatchRow()
		const { db, dispatchRows } = makeFakeDb({ dispatchRows: [row] })
		const dispatchFn = vi.fn(async () => ({ kind: 'dispatched' }) satisfies DispatchResult)
		const queue = makeQueue(db, dispatchFn)

		await queue.tick()

		expect(dispatchFn).toHaveBeenCalledWith('s-1', 'dispatch:s-1')
		expect(dispatchRows).toHaveLength(0)
	})

	it('parks the row on no_capacity without consuming an attempt', async () => {
		const row = aDispatchRow({ attempt: 1 })
		const { db, dispatchRows } = makeFakeDb({ dispatchRows: [row] })
		const queue = makeQueue(db, async () => ({ kind: 'no_capacity' }), {
			noCapacityBackoffMs: 5_000,
		})

		await queue.tick()

		expect(dispatchRows).toHaveLength(1)
		const updated = dispatchRows[0]
		if (!updated) throw new Error('row missing')
		expect(updated.attempt).toBe(1) // unchanged
		expect(updated.status).toBe('pending')
		// Default base backoff is 1000ms — no_capacity uses noCapacityBackoffMs (5000ms).
		// Lease pushes the row to now+leaseMs first, then handleNoCapacity overwrites
		// to now+noCapacityBackoffMs. The latter is what we assert.
		expect(updated.nextAttemptAt.getTime()).toBe(Date.now() + 5_000)
	})

	it('parks the row for the delay a held launch asks for', async () => {
		const row = aDispatchRow({ attempt: 1 })
		const { db, dispatchRows } = makeFakeDb({ dispatchRows: [row] })
		const queue = makeQueue(db, async () => ({ kind: 'no_capacity', retryInMs: 15_000 }), {
			noCapacityBackoffMs: 5_000,
		})

		await queue.tick()

		const updated = dispatchRows[0]
		if (!updated) throw new Error('row missing')
		expect(updated.attempt).toBe(1)
		expect(updated.nextAttemptAt.getTime()).toBe(Date.now() + 15_000)
	})

	it('schedules an exponential-backoff retry on transient_failure', async () => {
		const row = aDispatchRow({ attempt: 0 })
		const { db, dispatchRows } = makeFakeDb({ dispatchRows: [row] })
		const queue = makeQueue(
			db,
			async () => ({ kind: 'transient_failure', error: 'connection refused' }),
			{ baseBackoffMs: 1_000, maxBackoffMs: 60_000 },
		)

		await queue.tick()
		const after1 = dispatchRows[0]
		if (!after1) throw new Error('row missing')
		expect(after1.attempt).toBe(1)
		expect(after1.status).toBe('pending')
		expect(after1.lastError).toBe('connection refused')
		// attempt 1 → 1000ms backoff
		expect(after1.nextAttemptAt.getTime()).toBe(Date.now() + 1_000)
	})

	it('keeps waiting without spending attempts while the previous run is still ending', async () => {
		const row = aDispatchRow({ attempt: 2, maxAttempts: 3 })
		const { db, dispatchRows, sessionRows } = makeFakeDb({
			dispatchRows: [row],
			sessionRows: [aSessionRow()],
		})
		const queue = makeQueue(db, async () => ({
			kind: 'transient_failure',
			error: 'agent-server returned 409: previous_run_still_ending',
			previousRunEnding: true,
		}))

		await queue.tick()

		const after = dispatchRows[0]
		if (!after) throw new Error('row missing')
		expect(after.status).toBe('pending')
		expect(after.attempt).toBe(2) // the attempt claimed for this try was handed back
		expect(after.nextAttemptAt.getTime()).toBe(Date.now() + PREVIOUS_RUN_RETRY_MS)
		expect(sessionRows[0]?.status).not.toBe('failed')
	})

	it('spends attempts again once the previous run has not ended within the wait cap', async () => {
		const row = aDispatchRow({
			attempt: 2,
			maxAttempts: 3,
			createdAt: new Date(Date.now() - PREVIOUS_RUN_WAIT_CAP_MS - 1_000),
		})
		const { db, dispatchRows, sessionRows } = makeFakeDb({
			dispatchRows: [row],
			sessionRows: [aSessionRow()],
		})
		const queue = makeQueue(db, async () => ({
			kind: 'transient_failure',
			error: 'agent-server returned 409: previous_run_still_ending',
			previousRunEnding: true,
		}))

		await queue.tick()

		expect(dispatchRows[0]?.status).toBe('failed')
		expect(sessionRows[0]?.status).toBe('failed')
	})

	it('exhausting maxAttempts marks the row and the session failed', async () => {
		const row = aDispatchRow({ attempt: 2, maxAttempts: 3 })
		const session = aSessionRow()
		const { db, dispatchRows, sessionRows, events } = makeFakeDb({
			dispatchRows: [row],
			sessionRows: [session],
		})
		const queue = makeQueue(db, async () => ({
			kind: 'transient_failure',
			error: 'still failing',
		}))

		await queue.tick()

		const finalRow = dispatchRows[0]
		if (!finalRow) throw new Error('row missing')
		expect(finalRow.status).toBe('failed')
		expect(finalRow.attempt).toBe(3)
		expect(finalRow.lastError).toBe('still failing')

		const finalSession = sessionRows[0]
		if (!finalSession) throw new Error('session missing')
		expect(finalSession.status).toBe('failed')
		const result = finalSession.result as { error: string }
		expect(result.error).toContain('Dispatch exhausted after 3 attempts')
		expect(result.error).toContain('still failing')

		expect(events).toHaveLength(1)
		expect(events[0]?.action).toBe('session_failed')
		expect((events[0]?.data as { source: string }).source).toBe('dispatch-queue')
	})

	it('writes a user-facing failure_reason and log line when dispatch is exhausted', async () => {
		// A bare `result.error` string renders nowhere in the UI — the session
		// detail panel's FailureCard and use-conversation-activity both read
		// `result.failure_reason`. Without both of these the user's session just
		// stops, with the reason visible only in Sentry (MASKIN-DEV-4).
		const row = aDispatchRow({ attempt: 2, maxAttempts: 3 })
		const session = aSessionRow()
		const { db, sessionRows } = makeFakeDb({ dispatchRows: [row], sessionRows: [session] })
		const appendSystemLog = vi.fn().mockResolvedValue(undefined)
		const queue = makeQueue(
			db,
			async () => ({ kind: 'transient_failure', error: 'still failing' }),
			{ appendSystemLog },
		)

		await queue.tick()

		const finalSession = sessionRows[0]
		if (!finalSession) throw new Error('session missing')
		const result = finalSession.result as {
			failure_reason: { reason_code: string; human_message: string; verbatim_output: string }
		}
		expect(result.failure_reason.reason_code).toBe('dispatch_failed')
		expect(result.failure_reason.human_message).toMatch(/start a new session/i)
		expect(result.failure_reason.verbatim_output).toContain('still failing')

		expect(appendSystemLog).toHaveBeenCalledWith(session.id, result.failure_reason.human_message)
	})

	it('re-queues a first attempt that never started, once, about 10 minutes later', async () => {
		const row = aDispatchRow({ attempt: 2, maxAttempts: 3 })
		const { db, sessionRows } = makeFakeDb({
			dispatchRows: [row],
			sessionRows: [aSessionRow({ attemptNumber: 1 })],
		})
		const queue = makeQueue(db, async () => ({ kind: 'transient_failure', error: 'refused' }))

		const before = Date.now()
		await queue.tick()

		const session = sessionRows[0]
		expect(session?.status).toBe('failed')
		const retryMs = session?.retryAt?.getTime() ?? 0
		expect(retryMs).toBeGreaterThanOrEqual(before + 10 * 60_000)
		expect(retryMs).toBeLessThanOrEqual(Date.now() + 10 * 60_000)
	})

	it('does not re-queue a rerun that fails to start again', async () => {
		const row = aDispatchRow({ attempt: 2, maxAttempts: 3 })
		const { db, sessionRows } = makeFakeDb({
			dispatchRows: [row],
			sessionRows: [aSessionRow({ attemptNumber: 2 })],
		})
		const queue = makeQueue(db, async () => ({ kind: 'transient_failure', error: 'refused' }))

		await queue.tick()

		expect(sessionRows[0]?.status).toBe('failed')
		expect(sessionRows[0]?.retryAt).toBeNull()
	})

	it('does not re-queue a permanent failure', async () => {
		const { db, sessionRows } = makeFakeDb({
			dispatchRows: [aDispatchRow()],
			sessionRows: [aSessionRow({ attemptNumber: 1 })],
		})
		const queue = makeQueue(db, async () => ({ kind: 'permanent_failure', error: 'bad request' }))

		await queue.tick()

		expect(sessionRows[0]?.status).toBe('failed')
		expect(sessionRows[0]?.retryAt).toBeNull()
	})

	it('still marks the session failed when the system-log write throws', async () => {
		// The log line is a courtesy; a session left non-terminal holds its
		// agent-server capacity slot until the timeout backstop.
		const row = aDispatchRow({ attempt: 2, maxAttempts: 3 })
		const session = aSessionRow()
		const { db, sessionRows } = makeFakeDb({ dispatchRows: [row], sessionRows: [session] })
		const queue = makeQueue(
			db,
			async () => ({ kind: 'transient_failure', error: 'still failing' }),
			{ appendSystemLog: vi.fn().mockRejectedValue(new Error('log write failed')) },
		)

		await queue.tick()

		expect(sessionRows[0]?.status).toBe('failed')
	})

	it('marks the row failed immediately on permanent_failure', async () => {
		const row = aDispatchRow({ attempt: 0, maxAttempts: 10 })
		const session = aSessionRow()
		const { db, dispatchRows, sessionRows } = makeFakeDb({
			dispatchRows: [row],
			sessionRows: [session],
		})
		const queue = makeQueue(db, async () => ({
			kind: 'permanent_failure',
			error: 'unknown session id',
		}))

		await queue.tick()

		const finalRow = dispatchRows[0]
		if (!finalRow) throw new Error('row missing')
		expect(finalRow.status).toBe('failed')
		const finalSession = sessionRows[0]
		if (!finalSession) throw new Error('session missing')
		expect(finalSession.status).toBe('failed')
	})

	// The dispatcher reports failures as return values, and SessionManager has
	// already returned by the time they happen, so this hook is the only way a
	// workspace-level cause reaches a caller that can stop re-provoking it —
	// TriggerRunner's credential suppression (Sentry MASKIN-DEV-6).
	it('notifies onPermanentFailure with the workspace id and reason code', async () => {
		const row = aDispatchRow({ attempt: 0, maxAttempts: 10 })
		const session = aSessionRow({ workspaceId: 'ws-nocreds' })
		const { db } = makeFakeDb({ dispatchRows: [row], sessionRows: [session] })
		const onPermanentFailure = vi.fn()
		const queue = makeQueue(
			db,
			async () => ({
				kind: 'permanent_failure',
				error: 'no credentials configured',
				failureReason: {
					provider: 'maskin',
					reason_code: 'not_logged_in',
					human_message: 'Connect a Claude subscription.',
					http_status: null,
					reset_at: null,
					verbatim_output: 'no credentials configured',
				},
			}),
			{ onPermanentFailure },
		)

		await queue.tick()

		expect(onPermanentFailure).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: session.id,
				workspaceId: 'ws-nocreds',
				reasonCode: 'not_logged_in',
			}),
		)
	})

	it('passes noCredentialsConfigured through to onPermanentFailure', async () => {
		const row = aDispatchRow({ attempt: 0, maxAttempts: 10 })
		const session = aSessionRow({ workspaceId: 'ws-empty' })
		const { db } = makeFakeDb({ dispatchRows: [row], sessionRows: [session] })
		const onPermanentFailure = vi.fn()
		const queue = makeQueue(
			db,
			async () => ({
				kind: 'permanent_failure',
				error: 'nothing configured',
				noCredentialsConfigured: true,
			}),
			{ onPermanentFailure },
		)

		await queue.tick()

		expect(onPermanentFailure).toHaveBeenCalledWith(
			expect.objectContaining({ workspaceId: 'ws-empty', noCredentialsConfigured: true }),
		)
	})

	it('does not notify onPermanentFailure when the session was already terminal', async () => {
		// Nothing was failed by us — the dispatcher raced us to the row — so
		// there is no live session to attribute the workspace state to.
		const row = aDispatchRow({ attempt: 0, maxAttempts: 10 })
		const session = aSessionRow({ status: 'failed' })
		const { db } = makeFakeDb({ dispatchRows: [row], sessionRows: [session] })
		const onPermanentFailure = vi.fn()
		const queue = makeQueue(db, async () => ({ kind: 'permanent_failure', error: 'gone' }), {
			onPermanentFailure,
		})

		await queue.tick()

		expect(onPermanentFailure).not.toHaveBeenCalled()
	})

	// Regression: a worker that lost claimSlot to a slow first dispatch returned
	// permanent_failure, and the queue overwrote the now-running session to
	// failed. settleSession only refuses four terminal statuses, so the queue
	// has to refuse every status that is not pending, queued or starting.
	it.each(['running', 'paused', 'timeout', 'snapshotting', 'waiting_for_input'])(
		'leaves a %s session alone when dispatch reports a permanent failure',
		async (status) => {
			const row = aDispatchRow({ attempt: 0, maxAttempts: 10 })
			const session = aSessionRow({ status })
			const { db, dispatchRows, events } = makeFakeDb({
				dispatchRows: [row],
				sessionRows: [session],
			})
			const onPermanentFailure = vi.fn()
			const queue = makeQueue(
				db,
				async () => ({
					kind: 'permanent_failure',
					error: 'Session s-1 not in dispatchable state',
				}),
				{ onPermanentFailure },
			)

			await queue.tick()

			expect(session.status).toBe(status)
			expect(session.result).toBeNull()
			expect(events).toHaveLength(0)
			expect(onPermanentFailure).not.toHaveBeenCalled()
			expect(dispatchRows[0]?.status).toBe('failed')
		},
	)

	it('leaves a running session alone when dispatch exhausts its retries', async () => {
		const row = aDispatchRow({ attempt: 2, maxAttempts: 3 })
		const session = aSessionRow({ status: 'running' })
		const { db } = makeFakeDb({ dispatchRows: [row], sessionRows: [session] })
		const queue = makeQueue(db, async () => ({ kind: 'transient_failure', error: 'boom' }))

		await queue.tick()

		expect(session.status).toBe('running')
	})

	// A start the agent server accepted can look failed here (lost answer, or a write that failed
	// after it), and every retry is then refused while that first run is still going. Giving up
	// has to end that run, or its VM stays until the server restarts.
	it('stops the agent-server run when it gives up after exhausted retries', async () => {
		const row = aDispatchRow({ attempt: 2, maxAttempts: 3 })
		const session = aSessionRow()
		const { db } = makeFakeDb({ dispatchRows: [row], sessionRows: [session] })
		const stopRemoteRun = vi.fn().mockResolvedValue(undefined)
		const queue = makeQueue(
			db,
			async () => ({ kind: 'transient_failure', error: 'previous_run_still_ending' }),
			{ stopRemoteRun },
		)

		await queue.tick()

		expect(session.status).toBe('failed')
		expect(stopRemoteRun).toHaveBeenCalledTimes(1)
		expect(stopRemoteRun).toHaveBeenCalledWith(session.id)
	})

	it('does not stop the run while retries are left', async () => {
		const row = aDispatchRow({ attempt: 1, maxAttempts: 3 })
		const { db } = makeFakeDb({ dispatchRows: [row], sessionRows: [aSessionRow()] })
		const stopRemoteRun = vi.fn().mockResolvedValue(undefined)
		const queue = makeQueue(db, async () => ({ kind: 'transient_failure', error: 'refused' }), {
			stopRemoteRun,
		})

		await queue.tick()

		expect(stopRemoteRun).not.toHaveBeenCalled()
	})

	it('does not stop the run of a session that already left the dispatchable states', async () => {
		const row = aDispatchRow({ attempt: 2, maxAttempts: 3 })
		const { db } = makeFakeDb({
			dispatchRows: [row],
			sessionRows: [aSessionRow({ status: 'running' })],
		})
		const stopRemoteRun = vi.fn().mockResolvedValue(undefined)
		const queue = makeQueue(db, async () => ({ kind: 'transient_failure', error: 'boom' }), {
			stopRemoteRun,
		})

		await queue.tick()

		expect(stopRemoteRun).not.toHaveBeenCalled()
	})

	it('still fails the session when stopping the run throws', async () => {
		const row = aDispatchRow({ attempt: 2, maxAttempts: 3 })
		const session = aSessionRow()
		const { db, dispatchRows } = makeFakeDb({ dispatchRows: [row], sessionRows: [session] })
		const stopRemoteRun = vi.fn().mockRejectedValue(new Error('agent server unreachable'))
		const queue = makeQueue(db, async () => ({ kind: 'transient_failure', error: 'boom' }), {
			stopRemoteRun,
		})

		await queue.tick()

		expect(stopRemoteRun).toHaveBeenCalledTimes(1)
		expect(session.status).toBe('failed')
		expect(dispatchRows[0]?.status).toBe('failed')
	})

	// Regression: the UPDATE and the `session_failed` insert used to share one
	// try/catch, so an insert failure returned null and was read by
	// handlePermanentFailure as "already terminal — nothing to notify about".
	// The workspace-level pause then silently never opened and the trigger kept
	// firing at full rate — the exact flood the hook exists to stop.
	it('still notifies onPermanentFailure when the session_failed event insert throws', async () => {
		const row = aDispatchRow({ attempt: 0, maxAttempts: 10 })
		const session = aSessionRow({ workspaceId: 'ws-nocreds' })
		const { db, sessionRows } = makeFakeDb({
			dispatchRows: [row],
			sessionRows: [session],
			failEventInsert: true,
		})
		const onPermanentFailure = vi.fn()
		const queue = makeQueue(
			db,
			async () => ({
				kind: 'permanent_failure',
				error: 'no credentials configured',
				failureReason: {
					provider: 'maskin',
					reason_code: 'not_logged_in',
					human_message: 'Connect a Claude subscription.',
					http_status: null,
					reset_at: null,
					verbatim_output: 'no credentials configured',
				},
			}),
			{ onPermanentFailure },
		)

		await queue.tick()

		// The session really was failed by us, so the workspace id is known and
		// the pause must still open despite the bookkeeping write failing.
		expect(sessionRows[0]?.status).toBe('failed')
		expect(onPermanentFailure).toHaveBeenCalledWith(
			expect.objectContaining({ workspaceId: 'ws-nocreds', reasonCode: 'not_logged_in' }),
		)
	})

	it('keeps marking the session failed when onPermanentFailure throws', async () => {
		const row = aDispatchRow({ attempt: 0, maxAttempts: 10 })
		const session = aSessionRow()
		const { db, dispatchRows, sessionRows } = makeFakeDb({
			dispatchRows: [row],
			sessionRows: [session],
		})
		const queue = makeQueue(db, async () => ({ kind: 'permanent_failure', error: 'nope' }), {
			onPermanentFailure: () => {
				throw new Error('listener exploded')
			},
		})

		await queue.tick()

		expect(sessionRows[0]?.status).toBe('failed')
		expect(dispatchRows[0]?.status).toBe('failed')
	})

	it('treats thrown errors as transient_failure', async () => {
		const row = aDispatchRow({ attempt: 0, maxAttempts: 5 })
		const { db, dispatchRows } = makeFakeDb({ dispatchRows: [row] })
		const queue = makeQueue(db, async () => {
			throw new Error('dispatcher crashed')
		})

		await queue.tick()

		const updated = dispatchRows[0]
		if (!updated) throw new Error('row missing')
		expect(updated.attempt).toBe(1)
		expect(updated.status).toBe('pending')
		expect(updated.lastError).toBe('dispatcher crashed')
	})

	it('passes the same idempotency key on every retry of the same session', async () => {
		const row = aDispatchRow({ attempt: 0 })
		const { db } = makeFakeDb({ dispatchRows: [row] })
		const observedKeys: string[] = []
		const queue = makeQueue(db, async (sessionId, key) => {
			observedKeys.push(key)
			return { kind: 'transient_failure', error: 'still broken' }
		})

		// First attempt
		await queue.tick()
		// Advance time enough that the backoff has elapsed — fake DB stores
		// next_attempt_at directly so we rewrite it to "now".
		vi.setSystemTime(new Date(Date.now() + 60_000))
		await queue.tick()
		vi.setSystemTime(new Date(Date.now() + 60_000))
		await queue.tick()

		expect(observedKeys).toHaveLength(3)
		expect(observedKeys.every((k) => k === 'dispatch:s-1')).toBe(true)
	})

	it('skips rows whose next_attempt_at is in the future', async () => {
		const future = new Date(Date.now() + 60_000)
		const row = aDispatchRow({ nextAttemptAt: future })
		const { db } = makeFakeDb({ dispatchRows: [row] })
		const dispatchFn = vi.fn(async () => ({ kind: 'dispatched' }) satisfies DispatchResult)
		const queue = makeQueue(db, dispatchFn)

		await queue.tick()

		expect(dispatchFn).not.toHaveBeenCalled()
	})

	it('does not re-enter while a tick is in flight', async () => {
		vi.useRealTimers() // microtasks need to drain between the two ticks
		const row = aDispatchRow()
		const { db } = makeFakeDb({ dispatchRows: [row] })
		let release: (() => void) | null = null
		const dispatchFn = vi.fn(
			(): Promise<DispatchResult> =>
				new Promise((resolve) => {
					release = () => resolve({ kind: 'dispatched' })
				}),
		)
		const queue = makeQueue(db, dispatchFn)

		const first = queue.tick()
		// Let the first tick reach `await this.dispatchFn(...)` so the running
		// flag is set and dispatchFn has been invoked.
		await vi.waitFor(() => expect(dispatchFn).toHaveBeenCalledTimes(1))
		await queue.tick() // should bail because running=true
		expect(dispatchFn).toHaveBeenCalledTimes(1)

		release?.()
		await first
	})
})

describe('SessionDispatchQueue.tick — timeout', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it('abandons a dispatch that never settles so the next tick can run', async () => {
		const stuck = aDispatchRow({
			id: 'r-stuck',
			sessionId: 's-stuck',
			idempotencyKey: dispatchIdempotencyKey('s-stuck'),
		})
		const { db, dispatchRows } = makeFakeDb({ dispatchRows: [stuck] })
		const dispatchFn = vi.fn(
			(sessionId: string): Promise<DispatchResult> =>
				sessionId === 's-stuck' ? new Promise(() => {}) : Promise.resolve({ kind: 'dispatched' }),
		)
		const queue = makeQueue(db, dispatchFn, { tickTimeoutMs: 20, batchSize: 1 })

		await queue.tick()

		dispatchRows.push(
			aDispatchRow({
				id: 'r-next',
				sessionId: 's-next',
				idempotencyKey: dispatchIdempotencyKey('s-next'),
			}),
		)
		await queue.tick()
		expect(dispatchFn).toHaveBeenCalledWith('s-next', dispatchIdempotencyKey('s-next'))
		expect(dispatchRows.find((r) => r.id === 'r-next')).toBeUndefined()
	})

	it('spends an attempt on a tick that times out and gives up once none are left', async () => {
		const { db, dispatchRows, sessionRows } = makeFakeDb({
			dispatchRows: [aDispatchRow({ maxAttempts: 2 })],
			sessionRows: [aSessionRow()],
		})
		const dispatchFn = vi.fn((): Promise<DispatchResult> => new Promise(() => {}))
		const queue = makeQueue(db, dispatchFn, { tickTimeoutMs: 20, batchSize: 1 })

		for (const attempt of [1, 2]) {
			await queue.tick()
			expect(dispatchRows[0]?.attempt).toBe(attempt)
			expect(dispatchRows[0]?.status).toBe('pending')
			// The lease runs out, so the next tick may claim the row again.
			if (dispatchRows[0]) dispatchRows[0].nextAttemptAt = new Date(Date.now() - 1_000)
		}

		await queue.tick()

		expect(dispatchFn).toHaveBeenCalledTimes(2)
		expect(dispatchRows[0]?.status).toBe('failed')
		expect(sessionRows[0]?.status).toBe('failed')
		const result = sessionRows[0]?.result as { failure_reason: { human_message: string } }
		expect(result.failure_reason.human_message).toContain('did not answer the start request')
	})

	it('abandons a claim whose DB call never settles so the next tick can run', async () => {
		const { db } = makeFakeDb({ dispatchRows: [aDispatchRow()] })
		const realTransaction = db.transaction.bind(db)
		let hang = true
		vi.spyOn(db, 'transaction').mockImplementation(((fn: never) =>
			hang ? new Promise(() => {}) : realTransaction(fn)) as never)
		const dispatchFn = vi.fn(async (): Promise<DispatchResult> => ({ kind: 'dispatched' }))
		const queue = makeQueue(db, dispatchFn, { tickTimeoutMs: 20 })

		await queue.tick()
		expect(dispatchFn).not.toHaveBeenCalled()

		hang = false
		await queue.tick()
		expect(dispatchFn).toHaveBeenCalledTimes(1)
	})
})

describe('SessionDispatchQueue — exponential backoff caps', () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date('2026-06-12T08:00:00Z'))
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it('clamps the backoff at maxBackoffMs', async () => {
		const row = aDispatchRow({ maxAttempts: 20 })
		const { db, dispatchRows } = makeFakeDb({ dispatchRows: [row] })
		const queue = makeQueue(db, async () => ({ kind: 'transient_failure', error: 'e' }), {
			baseBackoffMs: 1_000,
			maxBackoffMs: 4_000,
			maxAttempts: 20,
		})

		// 6 attempts so the doubling exceeds the cap: 1s, 2s, 4s, 8s→4s, 16s→4s, 32s→4s.
		const deltas: number[] = []
		for (let i = 0; i < 6; i++) {
			const before = Date.now()
			await queue.tick()
			const current = dispatchRows[0]
			if (!current) throw new Error('row missing')
			deltas.push(current.nextAttemptAt.getTime() - before)
			vi.setSystemTime(new Date(before + 10_000))
		}

		expect(deltas).toEqual([1_000, 2_000, 4_000, 4_000, 4_000, 4_000])
	})
})

describe('SessionDispatchQueue.setDispatchFn', () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date('2026-06-12T08:00:00Z'))
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it('swaps the dispatch callback used by subsequent ticks', async () => {
		const { db } = makeFakeDb({ dispatchRows: [aDispatchRow()] })
		const original = vi.fn(async () => ({ kind: 'no_capacity' }) satisfies DispatchResult)
		const swapped = vi.fn(async () => ({ kind: 'dispatched' }) satisfies DispatchResult)
		const queue = makeQueue(db, original)

		queue.setDispatchFn(swapped)
		await queue.tick()

		expect(swapped).toHaveBeenCalledTimes(1)
		expect(original).not.toHaveBeenCalled()
	})
})
