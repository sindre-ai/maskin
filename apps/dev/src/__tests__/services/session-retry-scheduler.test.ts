import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
	KILLSWITCH_ENV_VAR,
	MAX_RETRIES_PER_TICK,
	MAX_RETRY_ATTEMPTS,
	RETRY_DEFER_MS,
	SessionRetryScheduler,
} from '../../services/session-retry-scheduler'

const NOW = new Date('2026-09-29T20:00:00Z')

vi.mock('../../services/session-lifecycle', () => ({
	startSession: vi.fn(async () => ({
		sessionId: 'retry-11111111-1111-1111-1111-111111111111',
		state: 'queued',
		createdAt: new Date(),
	})),
}))

vi.mock('../../services/retry-prompt', () => ({
	planRetry: vi.fn(async (_db: unknown, input: { actionPrompt: string }) => ({
		actionPrompt: input.actionPrompt,
	})),
}))

vi.mock('../../services/run-death-alerts', () => ({
	alertOwnersOncePerDay: vi.fn(async () => true),
}))

vi.mock('../../lib/logger', () => ({
	logger: {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
	},
}))

import { logger } from '../../lib/logger'
import { planRetry } from '../../services/retry-prompt'
import { alertOwnersOncePerDay } from '../../services/run-death-alerts'
import { BACKOFF_BASE_MS, SessionNotAdmittedError } from '../../services/self-start-limits'
import { startSession } from '../../services/session-lifecycle'

interface FakeUpdateBuilder {
	set: (patch: Record<string, unknown>) => FakeUpdateBuilder
	where: (clause: unknown) => FakeUpdateBuilder
	returning: () => Promise<Array<{ id: string }>>
}

function buildDueRow(overrides: Partial<Record<string, unknown>> = {}) {
	return {
		id: 'session-00000000-0000-0000-0000-000000000001',
		workspaceId: 'ws-00000000-0000-0000-0000-000000000001',
		actorId: 'actor-00000000-0000-0000-0000-000000000001',
		conversationId: null,
		triggerId: null,
		actionPrompt: 'do the thing',
		config: null,
		attemptNumber: 1,
		retryAt: new Date('2026-09-29T19:59:00Z'),
		result: null,
		...overrides,
	}
}

function fakeDb(dueRows: Array<Record<string, unknown>>) {
	const updates: Array<Record<string, unknown>> = []
	const inserts: Array<Record<string, unknown>> = []
	const whereClauses: Array<unknown> = []
	let claimAllowed = true

	const db = {
		select: () => ({
			from: () => ({
				where: () => ({
					limit: async () => dueRows,
				}),
			}),
		}),
		update: () => {
			const builder: FakeUpdateBuilder = {
				set(patch) {
					updates.push(patch)
					return builder
				},
				where(clause: unknown) {
					whereClauses.push(clause)
					return builder
				},
				async returning() {
					return claimAllowed ? [{ id: 'ok' }] : []
				},
			}
			return builder
		},
		insert: () => ({
			values: async (row: Record<string, unknown>) => {
				inserts.push(row)
			},
		}),
	}

	return {
		db,
		updates,
		inserts,
		whereClauses,
		setClaimAllowed(v: boolean) {
			claimAllowed = v
		},
	}
}

describe('SessionRetryScheduler', () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it('starts the retry with the prompt built from the failure and the note', async () => {
		vi.mocked(planRetry).mockResolvedValueOnce({
			actionPrompt: 'FAILURE BLOCK\n\ndo the thing',
			retryOfWorkItemId: 'item-1',
		})
		const { db } = fakeDb([
			buildDueRow({
				result: { failure_reason: { reason_code: 'timeout', human_message: 'Too slow.' } },
			}),
		])
		await new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv).tick(NOW)

		expect(planRetry).toHaveBeenCalledWith(
			db,
			expect.objectContaining({
				sessionId: 'session-00000000-0000-0000-0000-000000000001',
				actionPrompt: 'do the thing',
				failure: { reasonCode: 'timeout', reasonLine: 'Too slow.' },
			}),
		)
		expect(vi.mocked(startSession).mock.calls[0][0].actionPrompt).toBe(
			'FAILURE BLOCK\n\ndo the thing',
		)
		// The retry runs on the claim the failed attempt held, and still restores the snapshot.
		expect(vi.mocked(startSession).mock.calls[0][0].retryOfWorkItemId).toBe('item-1')
		expect(vi.mocked(startSession).mock.calls[0][0].parentSessionId).toBe(
			'session-00000000-0000-0000-0000-000000000001',
		)
	})

	it('still retries with the old prompt when building the failure block throws', async () => {
		vi.mocked(planRetry).mockRejectedValueOnce(new Error('db down'))
		const { db } = fakeDb([buildDueRow()])
		await new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv).tick(NOW)

		expect(vi.mocked(startSession).mock.calls[0][0].actionPrompt).toBe('do the thing')
	})

	it('fires startSession with the retry-of + attemptNumber+1', async () => {
		const { db, updates, inserts } = fakeDb([buildDueRow()])
		const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv)

		await scheduler.tick(NOW)

		expect(startSession).toHaveBeenCalledTimes(1)
		const call = vi.mocked(startSession).mock.calls[0][0]
		expect(call.retryOf).toBe('session-00000000-0000-0000-0000-000000000001')
		expect(call.attemptNumber).toBe(2)
		// Workspace-restore source: the retry starts from the failed session's /agent files
		expect(call.parentSessionId).toBe('session-00000000-0000-0000-0000-000000000001')
		expect(call.callerKind).toBe('internal')

		// CAS-clear retry_at + link retried_session_id both happened
		expect(updates.some((u) => 'retryAt' in u && u.retryAt === null)).toBe(true)
		expect(updates.some((u) => 'retriedSessionId' in u)).toBe(true)

		// telemetry event emitted
		expect(inserts.some((r) => r.action === 'session_retry_scheduled')).toBe(true)
	})

	it.each(['session_limit', 'weekly_limit', 'opus_limit', 'max_plan_rate_limit'])(
		'marks the rerun of a %s failure as subscription only',
		async (reasonCode) => {
			const { db } = fakeDb([
				buildDueRow({
					config: { llm_route: 'claude_oauth' },
					result: { failure_reason: { provider: 'anthropic', reason_code: reasonCode } },
				}),
			])
			const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv)

			await scheduler.tick(NOW)

			const call = vi.mocked(startSession).mock.calls[0][0]
			expect(call.config).toEqual({ llm_route: 'claude_oauth', retry_subscription_only: true })
		},
	)

	it('leaves the config alone for a rerun of any other failure', async () => {
		const { db } = fakeDb([
			buildDueRow({
				config: { llm_route: 'claude_oauth' },
				result: { failure_reason: { provider: 'anthropic', reason_code: 'credit_balance_low' } },
			}),
		])
		const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv)

		await scheduler.tick(NOW)

		const call = vi.mocked(startSession).mock.calls[0][0]
		expect(call.config).toEqual({ llm_route: 'claude_oauth' })
	})

	it('hands the rerun to whoever handed the original work over', async () => {
		const { db } = fakeDb([
			buildDueRow({ spawnedBySessionId: 'session-sender', spawnedByMessageId: 17903 }),
		])
		const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv)

		await scheduler.tick(NOW)

		const call = vi.mocked(startSession).mock.calls[0][0]
		expect(call.spawnedBySessionId).toBe('session-sender')
		expect(call.spawnedByMessageId).toBe(17903)
	})

	it('caps at MAX_RETRY_ATTEMPTS and emits session_retry_capped', async () => {
		const { db, inserts } = fakeDb([buildDueRow({ attemptNumber: MAX_RETRY_ATTEMPTS })])
		const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv)

		await scheduler.tick(NOW)

		expect(startSession).not.toHaveBeenCalled()
		expect(inserts.some((r) => r.action === 'session_retry_capped')).toBe(true)
	})

	it('tells the owners at the cap, with the Claude limit wording when the run died on a limit', async () => {
		const { db } = fakeDb([
			buildDueRow({
				attemptNumber: MAX_RETRY_ATTEMPTS,
				result: {
					failure_reason: {
						provider: 'anthropic',
						reason_code: 'weekly_limit',
						human_message: 'Claude weekly limit reached',
						http_status: null,
						reset_at: null,
						verbatim_output: null,
					},
				},
			}),
		])
		const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv)

		await scheduler.tick(NOW)

		expect(alertOwnersOncePerDay).toHaveBeenCalledTimes(1)
		expect(vi.mocked(alertOwnersOncePerDay).mock.calls[0][1]).toMatchObject({
			workspaceId: 'ws-00000000-0000-0000-0000-000000000001',
			causeKey: 'retry_cap:actor-00000000-0000-0000-0000-000000000001',
			headline: `Gave up waiting on Claude's limit after ${MAX_RETRY_ATTEMPTS} starts`,
		})
	})

	it('uses the neutral wording at the cap when the run did not die on a limit', async () => {
		const { db } = fakeDb([buildDueRow({ attemptNumber: MAX_RETRY_ATTEMPTS })])
		const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv)

		await scheduler.tick(NOW)

		expect(vi.mocked(alertOwnersOncePerDay).mock.calls[0][1].headline).toBe(
			`Gave up retrying after ${MAX_RETRY_ATTEMPTS} starts`,
		)
	})

	it('puts retry_at back when the retry fails to start, so the next tick finds it', async () => {
		const dueRow = buildDueRow()
		const { db, updates } = fakeDb([dueRow])
		vi.mocked(startSession).mockRejectedValueOnce(new Error('wake hold'))
		const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv)

		await scheduler.tick(NOW)

		// First the claim clears it, then the failed start restores the original time.
		const retryAtWrites = updates.filter((u) => 'retryAt' in u).map((u) => u.retryAt)
		expect(retryAtWrites).toEqual([null, dueRow.retryAt])
		// No retry started, so nothing was linked and no attempt was spent.
		expect(updates.some((u) => 'retriedSessionId' in u)).toBe(false)
		expect(updates.some((u) => 'attemptNumber' in u)).toBe(false)
	})

	it('does not log an error when the gate refuses the retry, and waits until it would admit it', async () => {
		const dueRow = buildDueRow()
		const { db, updates } = fakeDb([dueRow])
		const retryAt = new Date(NOW.getTime() + 2 * 60 * 60_000)
		vi.mocked(startSession).mockRejectedValueOnce(
			new SessionNotAdmittedError(
				'no_change_backoff',
				'deferred',
				'retry',
				retryAt,
				'Not started yet',
			),
		)
		const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv)

		await scheduler.tick(NOW)

		// Only the retry-start message: this fake db also makes the put-back and the task
		// restarter sweep log their own unrelated errors.
		expect(logger.error).not.toHaveBeenCalledWith(
			'SessionRetryScheduler failed to start retry session',
			expect.anything(),
		)
		const retryAtWrites = updates.filter((u) => 'retryAt' in u).map((u) => u.retryAt)
		expect(retryAtWrites).toEqual([null, retryAt])
	})

	it('looks again in an hour when the gate refuses without a time', async () => {
		const dueRow = buildDueRow()
		const { db, updates } = fakeDb([dueRow])
		vi.mocked(startSession).mockRejectedValueOnce(
			new SessionNotAdmittedError('no_change_decision', 'blocked', 'retry', null, 'Not started'),
		)
		const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv)

		const before = Date.now()
		await scheduler.tick(NOW)

		expect(logger.error).not.toHaveBeenCalledWith(
			'SessionRetryScheduler failed to start retry session',
			expect.anything(),
		)
		const writes = updates.filter((u) => 'retryAt' in u).map((u) => u.retryAt as Date | null)
		expect(writes[0]).toBeNull()
		const restored = writes[1] as Date
		expect(restored.getTime()).toBeGreaterThanOrEqual(before + BACKOFF_BASE_MS)
		expect(restored.getTime()).toBeLessThanOrEqual(Date.now() + BACKOFF_BASE_MS)
	})

	it('honours the FEATURE_RETRY_SCHEDULER=0 killswitch', async () => {
		const { db } = fakeDb([buildDueRow()])
		const scheduler = new SessionRetryScheduler(
			db as never,
			{
				[KILLSWITCH_ENV_VAR]: '0',
			} as NodeJS.ProcessEnv,
		)

		await scheduler.tick(NOW)

		expect(startSession).not.toHaveBeenCalled()
	})

	it('reruns a chat session into the same conversation, without a second notice', async () => {
		const { db, inserts } = fakeDb([
			buildDueRow({ conversationId: 'conv-00000000-0000-0000-0000-000000000001' }),
		])
		const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv)

		await scheduler.tick(NOW)

		expect(vi.mocked(startSession).mock.calls[0][0].conversationId).toBe(
			'conv-00000000-0000-0000-0000-000000000001',
		)
		// The notice is posted when the limit is hit (settleSession), not when the retry fires.
		expect(inserts.some((r) => r.action === 'chat_resume_interim_posted')).toBe(false)
	})

	it('skips firing when the CAS UPDATE loses (competing scheduler already claimed)', async () => {
		const { db, inserts, setClaimAllowed } = fakeDb([buildDueRow()])
		setClaimAllowed(false)
		const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv)

		await scheduler.tick(NOW)

		expect(startSession).not.toHaveBeenCalled()
		expect(inserts.some((r) => r.action === 'session_retry_scheduled')).toBe(false)
	})

	it('carries reset_source + reset_confidence from failure_reason onto the audit event', async () => {
		const { db, inserts } = fakeDb([
			buildDueRow({
				result: {
					exit_code: 1,
					failure_reason: {
						provider: 'anthropic',
						reason_code: 'session_limit',
						human_message: 'Claude session limit reached',
						http_status: null,
						reset_at: '2026-09-29T21:30:00Z',
						verbatim_output: 'Resets 9:30pm',
						reset_source: 'cli-banner',
						reset_confidence: 'advisory',
					},
				},
			}),
		])
		const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv)

		await scheduler.tick(NOW)

		const scheduled = inserts.find((r) => r.action === 'session_retry_scheduled')
		expect(scheduled).toBeDefined()
		expect((scheduled?.data as Record<string, unknown>).source).toBe('cli-banner')
		expect((scheduled?.data as Record<string, unknown>).confidence).toBe('advisory')
	})

	it('omits source/confidence from the audit event when failure_reason has no reset parse', async () => {
		const { db, inserts } = fakeDb([buildDueRow()])
		const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv)

		await scheduler.tick(NOW)

		const scheduled = inserts.find((r) => r.action === 'session_retry_scheduled')
		expect(scheduled).toBeDefined()
		const data = scheduled?.data as Record<string, unknown>
		expect(data.source).toBeUndefined()
		expect(data.confidence).toBeUndefined()
	})

	describe('per-tick allowance', () => {
		function buildDueRows(count: number, overrides: Partial<Record<string, unknown>> = {}) {
			return Array.from({ length: count }, (_, i) =>
				buildDueRow({
					id: `session-00000000-0000-0000-0000-00000000${String(i + 1).padStart(4, '0')}`,
					...overrides,
				}),
			)
		}

		it('starts only the allowance when more retries are due, and defers the rest a tick ahead', async () => {
			const { db, updates } = fakeDb(buildDueRows(10))
			const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv, {
				maxRetriesPerTick: 2,
			})

			await scheduler.tick(NOW)

			expect(startSession).toHaveBeenCalledTimes(2)
			const deferred = updates.filter(
				(u) => u.retryAt instanceof Date && (u.retryAt as Date).getTime() > NOW.getTime(),
			)
			expect(deferred).toHaveLength(8)
			expect(
				deferred.every((u) => (u.retryAt as Date).getTime() === NOW.getTime() + RETRY_DEFER_MS),
			).toBe(true)
		})

		it('starts the next allowance on the following tick', async () => {
			const nextTick = new Date(NOW.getTime() + RETRY_DEFER_MS)
			const { db } = fakeDb(buildDueRows(10, { retryAt: nextTick }))
			const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv, {
				maxRetriesPerTick: 2,
			})

			await scheduler.tick(nextTick)

			expect(startSession).toHaveBeenCalledTimes(2)
		})

		it('starts at most MAX_RETRIES_PER_TICK when no allowance is given', async () => {
			const { db } = fakeDb(buildDueRows(MAX_RETRIES_PER_TICK + 3))
			const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv)

			await scheduler.tick(NOW)

			expect(startSession).toHaveBeenCalledTimes(MAX_RETRIES_PER_TICK)
		})

		it('starts a single due retry on its own tick, with nothing deferred', async () => {
			const { db, updates } = fakeDb([buildDueRow()])
			const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv, {
				maxRetriesPerTick: 2,
			})

			await scheduler.tick(NOW)

			expect(startSession).toHaveBeenCalledTimes(1)
			expect(updates.some((u) => u.retryAt instanceof Date)).toBe(false)
		})

		it('still clears and alerts a capped row on the tick it comes due, without spending the allowance', async () => {
			const { db, inserts } = fakeDb([
				buildDueRow({ attemptNumber: MAX_RETRY_ATTEMPTS }),
				buildDueRow({ id: 'session-00000000-0000-0000-0000-000000000002' }),
			])
			const scheduler = new SessionRetryScheduler(db as never, {} as NodeJS.ProcessEnv, {
				maxRetriesPerTick: 1,
			})

			await scheduler.tick(NOW)

			expect(inserts.some((r) => r.action === 'session_retry_capped')).toBe(true)
			expect(alertOwnersOncePerDay).toHaveBeenCalledTimes(1)
			expect(startSession).toHaveBeenCalledTimes(1)
		})
	})
})
