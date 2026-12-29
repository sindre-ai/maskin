import {
	type BetLike,
	type ChildTaskLike,
	buildBetProgress,
	computeBetProgress,
} from '@/lib/bet-status'
import { describe, expect, it } from 'vitest'

const BET: BetLike = { id: 'bet-1', type: 'bet', status: 'active' }

function task(overrides: Partial<ChildTaskLike> & { id: string }): ChildTaskLike {
	return {
		type: 'task',
		title: `Task ${overrides.id}`,
		status: 'todo',
		driver: null,
		metadata: null,
		updatedAt: '2026-07-02T13:00:00Z',
		activeSessionId: null,
		...overrides,
	}
}

describe('computeBetProgress', () => {
	it('returns zeros for a bet with no tasks', () => {
		expect(computeBetProgress([])).toEqual({
			total: 0,
			done: 0,
			working: 0,
			waiting: 0,
			stalled: 0,
			notStarted: 0,
		})
	})

	it('counts done and completed as done', () => {
		const result = computeBetProgress([
			task({ id: 'a', status: 'done' }),
			task({ id: 'b', status: 'completed' }),
			task({ id: 'c', status: 'todo' }),
		])
		expect(result.done).toBe(2)
		expect(result.total).toBe(3)
	})

	it('does not count discarded or archived tasks', () => {
		const result = computeBetProgress([
			task({ id: 'a', status: 'done' }),
			task({ id: 'b', status: 'discarded' }),
			task({ id: 'c', status: 'archived' }),
		])
		expect(result.total).toBe(1)
		expect(result.done).toBe(1)
	})

	it('splits open tasks into working, waiting, stalled and not started, adding up to the total', () => {
		const now = new Date('2026-07-02T14:00:00Z')
		const result = computeBetProgress(
			[
				task({ id: 'a', status: 'in_progress', activeSessionId: 's1' }),
				// Claimed, no session, updated an hour ago: not stalled yet.
				task({ id: 'b', status: 'in_progress' }),
				task({ id: 'c', status: 'todo', metadata: { human_decision: true } }),
				task({ id: 'd', status: 'backlog' }),
				task({ id: 'e', status: 'done' }),
				// Claimed, no session, silent for two days: stalled.
				task({ id: 'f', status: 'in_review', updatedAt: '2026-06-30T13:00:00Z' }),
			],
			now,
		)
		expect(result).toEqual({
			total: 6,
			done: 1,
			working: 1,
			waiting: 1,
			stalled: 1,
			notStarted: 2,
		})
		expect(result.done + result.working + result.waiting + result.stalled + result.notStarted).toBe(
			result.total,
		)
	})

	it('ignores children that are not tasks', () => {
		expect(computeBetProgress([task({ id: 'a', type: 'insight' })]).total).toBe(0)
	})
})

describe('buildBetProgress', () => {
	it('groups tasks per bet from the breaks_into links', () => {
		const tasks = [
			task({ id: 't1', status: 'done' }),
			task({ id: 't2', status: 'todo' }),
			task({ id: 't3', status: 'done' }),
		]
		const other: BetLike = { id: 'bet-2', type: 'bet', status: 'active' }
		const map = buildBetProgress([BET, other], tasks, [
			{ sourceId: 'bet-1', targetId: 't1' },
			{ sourceId: 'bet-1', targetId: 't2' },
			{ sourceId: 'bet-2', targetId: 't3' },
		])
		expect(map.get('bet-1')).toMatchObject({ total: 2, done: 1 })
		expect(map.get('bet-2')).toMatchObject({ total: 1, done: 1 })
	})

	it('gives a bet with no links zero tasks', () => {
		expect(buildBetProgress([BET], [], []).get('bet-1')?.total).toBe(0)
	})
})
