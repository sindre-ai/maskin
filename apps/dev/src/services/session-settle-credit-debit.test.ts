// A session that ends through settleSession is charged for its plan overage there, however it ends
// (a pause excepted).
//
// The debit used to sit only in the exit-watcher paths (handleCompletion and the
// remote completion report). The idle chat close and the helper finish settle a
// session as completed without going through either, and the exit-watcher paths
// then return early because the row is already terminal. Those sessions were
// never charged: the Mesh Firm workspace ran 467 completed plan sessions past its
// cap with no debit. The charge now hangs off settleSession itself.

import { describe, expect, it, vi } from 'vitest'
import type { SettleDependencies, SettleOutcome } from './session-lifecycle'
import { settleSession } from './session-lifecycle'

interface StubRow {
	id: string
	workspaceId: string
	actorId: string
	status: string
	containerId: string | null
	agentServerId: string | null
	result: null
	config: Record<string, unknown> | null
}

function makeDb(row: StubRow, opts: { flips: boolean }) {
	const db = {
		select() {
			return {
				from() {
					return {
						where() {
							return { limit: async () => [row] }
						},
					}
				},
			}
		},
		transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
		insert() {
			return { values: async () => undefined }
		},
		update() {
			return {
				set() {
					return {
						where() {
							return { returning: async () => (opts.flips ? [{ id: row.id }] : []) }
						},
					}
				},
			}
		},
	}
	return db as unknown as SettleDependencies['db']
}

function row(config: Record<string, unknown> | null): StubRow {
	return {
		id: 'session-debit-1',
		workspaceId: 'ws-1',
		actorId: 'actor-1',
		status: 'running',
		containerId: null,
		agentServerId: null,
		result: null,
		config,
	}
}

function outcome(kind: SettleOutcome['kind']): SettleOutcome {
	const classification = {
		complete: 'agent_completed',
		fail: 'sandbox_crash',
		timeout: 'wall_timeout',
		stop: 'human_stop',
		pause: 'idle_timeout',
	}[kind] as SettleOutcome['classification']
	return { kind, classification, source: 'idle-watcher' }
}

function deps(
	db: SettleDependencies['db'],
	debitCredits: SettleDependencies['debitCredits'],
): SettleDependencies {
	return {
		db,
		stopSandbox: vi.fn(async () => 'skipped-none-live' as const),
		pushAgentFiles: vi.fn(async () => 'ok' as const),
		debitCredits,
	}
}

const PLAN = { llm_route: 'maskin_plan' }

describe('settleSession charges the credit balance for a plan session that ends', () => {
	it('debits once when a maskin_plan session is settled as complete', async () => {
		const debit = vi.fn(async () => undefined)
		const r = row(PLAN)
		await settleSession(
			'session-debit-1',
			outcome('complete'),
			deps(makeDb(r, { flips: true }), debit),
		)
		expect(debit).toHaveBeenCalledTimes(1)
		expect(debit).toHaveBeenCalledWith(expect.objectContaining({ id: 'session-debit-1' }))
	})

	it('does not debit a session that is not on the maskin_plan route', async () => {
		const debit = vi.fn(async () => undefined)
		await settleSession(
			'session-debit-1',
			outcome('complete'),
			deps(makeDb(row({ llm_route: 'claude_oauth' }), { flips: true }), debit),
		)
		expect(debit).not.toHaveBeenCalled()
	})

	it('does not debit when another settle already ended the row', async () => {
		const debit = vi.fn(async () => undefined)
		await settleSession(
			'session-debit-1',
			outcome('complete'),
			deps(makeDb(row(PLAN), { flips: false }), debit),
		)
		expect(debit).not.toHaveBeenCalled()
	})

	// A failed, stopped or timed-out session spent real money. Not charging it made
	// run, stop, repeat free for as long as any credit was left.
	it.each(['fail', 'timeout', 'stop'] as const)('debits once on a %s settle', async (kind) => {
		const debit = vi.fn(async () => undefined)
		await settleSession(
			'session-debit-1',
			outcome(kind),
			deps(makeDb(row(PLAN), { flips: true }), debit),
		)
		expect(debit).toHaveBeenCalledTimes(1)
	})

	it('does not debit on a pause settle (a pause is billed by its own path)', async () => {
		const debit = vi.fn(async () => undefined)
		await settleSession(
			'session-debit-1',
			outcome('pause'),
			deps(makeDb(row(PLAN), { flips: true }), debit),
		)
		expect(debit).not.toHaveBeenCalled()
	})

	it('still settles when the debit throws', async () => {
		const debit = vi.fn(async () => {
			throw new Error('ledger write failed')
		})
		const result = await settleSession(
			'session-debit-1',
			outcome('complete'),
			deps(makeDb(row(PLAN), { flips: true }), debit),
		)
		expect(debit).toHaveBeenCalledTimes(1)
		expect(result.alreadySettled).toBe(false)
	})
})
