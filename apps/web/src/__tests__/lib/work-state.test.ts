import {
	WORK_STATE_STALLED_MS,
	type WorkItem,
	deriveBetWorkState,
	deriveTaskWorkState,
	formatAge,
} from '@/lib/work-state'
import { describe, expect, it } from 'vitest'

const NOW = new Date('2026-12-01T12:00:00Z')
const HOUR = 60 * 60 * 1000

function item(overrides: Partial<WorkItem> = {}): WorkItem {
	return {
		id: 't1',
		type: 'task',
		title: 'A task',
		status: 'in_progress',
		driver: null,
		updatedAt: NOW.toISOString(),
		activeSessionId: null,
		...overrides,
	}
}

function ago(ms: number): string {
	return new Date(NOW.getTime() - ms).toISOString()
}

describe('deriveTaskWorkState', () => {
	it('reads a live session as working', () => {
		const r = deriveTaskWorkState(
			item({ activeSessionId: 's1', activeSessionState: 'running' }),
			NOW,
		)
		expect(r.state).toBe('working')
	})

	it('reads a queued-only session as idle with the line Queued', () => {
		const r = deriveTaskWorkState(
			item({ activeSessionId: 's1', activeSessionState: 'pending' }),
			NOW,
		)
		expect(r).toEqual({ state: 'idle', line: 'Queued', stalledMs: null })
	})

	it('reads a failed last session on an in-progress task as stalled with the line', () => {
		const r = deriveTaskWorkState(
			item({ lastSession: { id: 's0', status: 'failed', at: ago(HOUR) } }),
			NOW,
		)
		expect(r.state).toBe('stalled')
		expect(r.line).toBe('Last session failed')
	})

	it('reads an open decision or a session awaiting input as waiting', () => {
		expect(deriveTaskWorkState(item({ humanDecision: true }), NOW).state).toBe('waiting')
		expect(
			deriveTaskWorkState(
				item({ activeSessionId: 's1', activeSessionState: 'running', awaitingInput: true }),
				NOW,
			).state,
		).toBe('waiting')
	})

	it('reads a claimed task with no live session and no update for 24 hours as stalled', () => {
		const r = deriveTaskWorkState(item({ updatedAt: ago(WORK_STATE_STALLED_MS + HOUR) }), NOW)
		expect(r.state).toBe('stalled')
		expect(r.line).toBe('Silent for 25 h')
		expect(r.stalledMs).toBe(WORK_STATE_STALLED_MS + HOUR)
	})

	it('does not stall a claimed task that was updated inside 24 hours', () => {
		expect(deriveTaskWorkState(item({ updatedAt: ago(23 * HOUR) }), NOW).state).toBe('idle')
	})

	it('counts the last session time as activity', () => {
		const r = deriveTaskWorkState(
			item({
				updatedAt: ago(5 * 24 * HOUR),
				lastSession: { id: 's0', status: 'completed', at: ago(HOUR) },
			}),
			NOW,
		)
		expect(r.state).toBe('idle')
	})

	it('never stalls backlog or todo', () => {
		for (const status of ['backlog', 'todo']) {
			const r = deriveTaskWorkState(item({ status, updatedAt: ago(30 * 24 * HOUR) }), NOW)
			expect(r.state).toBe('idle')
			expect(r.stalledMs).toBeNull()
		}
	})

	it('reads a done task as done', () => {
		expect(deriveTaskWorkState(item({ status: 'done' }), NOW).state).toBe('done')
	})
})

describe('deriveBetWorkState', () => {
	it('reads a bet with no tasks as idle', () => {
		const r = deriveBetWorkState([], NOW)
		expect(r.state).toBe('idle')
		expect(r.line).toBe('No tasks yet')
	})

	it('reads a bet with one running task as working and counts it', () => {
		const r = deriveBetWorkState(
			[
				item({ id: 'a', activeSessionId: 's', activeSessionState: 'running' }),
				item({ id: 'b', status: 'todo' }),
			],
			NOW,
		)
		expect(r.state).toBe('working')
		expect(r.line).toBe('1 task running')
	})

	it('reads a bet whose tasks are all done as done, ignoring discarded tasks', () => {
		const r = deriveBetWorkState(
			[item({ id: 'a', status: 'done' }), item({ id: 'b', status: 'discarded' })],
			NOW,
		)
		expect(r.state).toBe('done')
		expect(r.line).toBe('All 1 task done')
	})

	it('puts an open decision before a running task', () => {
		const r = deriveBetWorkState(
			[
				item({ id: 'a', activeSessionId: 's', activeSessionState: 'running' }),
				item({ id: 'b', status: 'todo', humanDecision: true, title: 'Pick a price' }),
			],
			NOW,
		)
		expect(r.state).toBe('waiting')
		expect(r.line).toBe('Pick a price')
	})

	it('reads quiet claimed tasks as stalled with the longest silence', () => {
		const r = deriveBetWorkState(
			[
				item({ id: 'a', updatedAt: ago(3 * 24 * HOUR) }),
				item({ id: 'b', updatedAt: ago(2 * 24 * HOUR) }),
			],
			NOW,
		)
		expect(r.state).toBe('stalled')
		expect(r.line).toBe('Silent for 3 days')
	})

	it('does not stall a bet whose only quiet tasks are backlog or todo', () => {
		const r = deriveBetWorkState([item({ status: 'todo', updatedAt: ago(30 * 24 * HOUR) })], NOW)
		expect(r.state).toBe('idle')
		expect(r.line).toBe('Not started')
	})
})

describe('formatAge', () => {
	it('uses minutes, hours then days', () => {
		expect(formatAge(12 * 60 * 1000)).toBe('12 min')
		expect(formatAge(5 * HOUR)).toBe('5 h')
		expect(formatAge(72 * HOUR)).toBe('3 days')
	})
})
