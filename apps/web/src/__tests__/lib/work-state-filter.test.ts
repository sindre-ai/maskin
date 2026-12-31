import type { ObjectResponse } from '@/lib/api'
import { STALLED_CLAIMED_TASK_MS, buildBetStatuses, rowWorkState } from '@/lib/bet-status'
import {
	WORK_STATE_ORDER,
	buildRowWorkStates,
	countWorkStates,
	filterByWorkState,
} from '@/lib/work-state-filter'
import { describe, expect, it } from 'vitest'

const NOW = new Date('2026-07-02T13:00:00Z')
const HOURS = 60 * 60 * 1000

function row(overrides: Partial<ObjectResponse> & { id: string }): ObjectResponse {
	return {
		workspaceId: 'w',
		type: 'task',
		title: `Row ${overrides.id}`,
		content: null,
		status: 'todo',
		metadata: null,
		driver: null,
		activeSessionId: null,
		createdBy: 'a',
		createdAt: NOW.toISOString(),
		updatedAt: NOW.toISOString(),
		...overrides,
	}
}

const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString()

describe('rowWorkState', () => {
	it('reads a task with a live session as working, whatever its status', () => {
		expect(rowWorkState(row({ id: 't', status: 'todo', activeSessionId: 's' }), NOW)?.state).toBe(
			'progressing',
		)
	})

	it('reads a done task as done even with a stale session id', () => {
		expect(rowWorkState(row({ id: 't', status: 'done', activeSessionId: 's' }), NOW)?.state).toBe(
			'done',
		)
	})

	it('reads an open human decision as waiting', () => {
		const r = rowWorkState(
			row({ id: 't', status: 'in_progress', metadata: { human_decision: true } }),
			NOW,
		)
		expect(r?.state).toBe('waiting_on_human')
	})

	it('stalls a claimed task silent for more than 24 hours, and not before', () => {
		const stale = row({
			id: 't',
			status: 'in_progress',
			updatedAt: ago(STALLED_CLAIMED_TASK_MS + 1),
		})
		expect(rowWorkState(stale, NOW)?.state).toBe('stalled')
		expect(rowWorkState(stale, NOW)?.mutedLine).toBe('Silent for 1 day')
		const fresh = row({ id: 't', status: 'in_review', updatedAt: ago(STALLED_CLAIMED_TASK_MS - 1) })
		expect(rowWorkState(fresh, NOW)?.state).toBe('idle')
	})

	it('never stalls backlog or todo, however old', () => {
		for (const status of ['backlog', 'todo']) {
			const r = rowWorkState(row({ id: 't', status, updatedAt: ago(30 * 24 * HOURS) }), NOW)
			expect(r?.state).toBe('idle')
			expect(r?.mutedLine).toBe('Not claimed')
		}
	})

	it('gives discarded and archived tasks no state', () => {
		expect(rowWorkState(row({ id: 't', status: 'discarded' }), NOW)).toBeNull()
		expect(rowWorkState(row({ id: 't', status: 'archived' }), NOW)).toBeNull()
	})

	it('gives other types a state only for a live session or an open decision', () => {
		expect(rowWorkState(row({ id: 'i', type: 'insight', status: 'new' }), NOW)).toBeNull()
		expect(
			rowWorkState(row({ id: 'i', type: 'insight', status: 'new', activeSessionId: 's' }), NOW)
				?.state,
		).toBe('progressing')
		expect(
			rowWorkState(
				row({ id: 'i', type: 'insight', status: 'new', metadata: { human_decision: true } }),
				NOW,
			),
		).toBeNull()
	})
})

describe('work-state chips: count, filter and row word read one function', () => {
	// 10 bets and 10 tasks covering every state.
	const tasks: ObjectResponse[] = [
		row({ id: 't1', status: 'in_progress', activeSessionId: 's1' }),
		row({ id: 't2', status: 'in_progress', updatedAt: ago(50 * HOURS) }),
		row({ id: 't3', status: 'in_review', updatedAt: ago(30 * HOURS) }),
		row({ id: 't4', status: 'todo', updatedAt: ago(90 * HOURS) }),
		row({ id: 't5', status: 'backlog' }),
		row({ id: 't6', status: 'done' }),
		row({ id: 't7', status: 'in_progress', metadata: { human_decision: true } }),
		row({ id: 't8', status: 'in_progress', updatedAt: ago(2 * HOURS) }),
		row({ id: 't9', status: 'discarded' }),
		row({ id: 't10', status: 'done' }),
	]
	const bets: ObjectResponse[] = Array.from({ length: 10 }, (_, i) =>
		row({ id: `b${i + 1}`, type: 'bet', status: 'active' }),
	)
	// Each bet owns one of the tasks, except the last two, which have none.
	const rels = tasks.slice(0, 8).map((t, i) => ({ sourceId: `b${i + 1}`, targetId: t.id }))
	const betStatuses = buildBetStatuses(bets, tasks, rels, NOW, { workState: true })
	const rows = [...bets, ...tasks]
	const states = buildRowWorkStates(rows, betStatuses, NOW)

	it('counts each state over exactly the rows a pressed chip shows', () => {
		const counts = countWorkStates(rows, states)
		for (const state of WORK_STATE_ORDER) {
			expect(filterByWorkState(rows, states, state)).toHaveLength(counts[state])
		}
	})

	it('Stalled lists exactly the rows whose state function returns stalled', () => {
		const stalled = filterByWorkState(rows, states, 'stalled').map((r) => r.id)
		const expected = rows
			.filter((r) =>
				r.type === 'bet'
					? betStatuses.get(r.id)?.state === 'stalled'
					: rowWorkState(r, NOW)?.state === 'stalled',
			)
			.map((r) => r.id)
		expect(stalled).toEqual(expected)
		expect(stalled).toEqual(expect.arrayContaining(['t2', 't3', 'b2', 'b3']))
		// no backlog or todo row is ever in it
		expect(stalled).not.toContain('t4')
		expect(stalled).not.toContain('t5')
	})

	it('leaves a row with no state out of every chip, and no chip keeps every row', () => {
		expect(states.has('t9')).toBe(false)
		const counts = countWorkStates(rows, states)
		const total = Object.values(counts).reduce((a, b) => a + b, 0)
		expect(total).toBe(states.size)
		expect(filterByWorkState(rows, states, undefined)).toHaveLength(rows.length)
	})
})
