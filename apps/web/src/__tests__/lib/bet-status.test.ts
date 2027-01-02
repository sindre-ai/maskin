import {
	type BetLike,
	type ChildTaskLike,
	STALLED_CLAIMED_TASK_MS,
	STALLED_THRESHOLD_MS,
	buildBetStatuses,
	classifyBetStatus,
	computeBetProgress,
	rollUpBetWorkState,
	rowWorkState,
} from '@/lib/bet-status'
import { deriveTaskWorkState } from '@/lib/work-state'
import { describe, expect, it } from 'vitest'

const BET: BetLike = { id: 'bet-1', type: 'bet', status: 'active' }
const NOW = new Date('2026-07-02T13:00:00Z')

function task(overrides: Partial<ChildTaskLike> & { id: string }): ChildTaskLike {
	return {
		type: 'task',
		title: `Task ${overrides.id}`,
		status: 'todo',
		driver: null,
		metadata: null,
		updatedAt: NOW.toISOString(),
		activeSessionId: null,
		...overrides,
	}
}

// Flag off (work-state-roll-up): the rule that shipped before the flag, kept as is (72 hours, no done).
describe('classifyBetStatus (flag off, 72 hour rule)', () => {
	it('returns idle when there are no child tasks', () => {
		const result = classifyBetStatus(BET, [], NOW)
		expect(result.state).toBe('idle')
		expect(result.pendingAction).toBeNull()
		expect(result.decisionsSoFar).toEqual([])
	})

	it('returns idle when all child tasks are todo and recent', () => {
		const tasks = [task({ id: 't1', status: 'todo' })]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('idle')
		expect(result.pendingAction).toBeNull()
	})

	it('returns progressing when a child task is in_progress with a live agent session', () => {
		const tasks = [
			task({
				id: 't1',
				status: 'in_progress',
				title: 'Ship it',
				driver: 'agent-1',
				activeSessionId: 'session-1',
			}),
			task({ id: 't2', status: 'todo' }),
		]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('progressing')
		expect(result.pendingAction?.kind).toBe('progressing')
		expect(result.pendingAction?.tasks).toEqual([
			{ id: 't1', title: 'Ship it', driver: 'agent-1', status: 'in_progress' },
		])
	})

	it('returns progressing when a child task is in_review with a live agent session', () => {
		const tasks = [task({ id: 't1', status: 'in_review', activeSessionId: 'session-1' })]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('progressing')
		expect(result.pendingAction?.tasks).toHaveLength(1)
	})

	it('does not treat in_progress as progressing when there is no live agent session', () => {
		const tasks = [task({ id: 't1', status: 'in_progress', activeSessionId: null })]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('idle')
		expect(result.pendingAction).toBeNull()
	})

	it('falls through to stalled when an in_progress task lost its session and gone stale', () => {
		const oldTimestamp = new Date(NOW.getTime() - STALLED_THRESHOLD_MS - 1000).toISOString()
		const tasks = [
			task({
				id: 't1',
				status: 'in_progress',
				activeSessionId: null,
				updatedAt: oldTimestamp,
			}),
		]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('stalled')
	})

	it('returns waiting_on_human when an open task has metadata.human_decision', () => {
		const tasks = [
			task({ id: 't1', status: 'in_progress' }),
			task({
				id: 't2',
				status: 'todo',
				title: 'Approve deploy?',
				metadata: { human_decision: true },
			}),
		]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('waiting_on_human')
		expect(result.pendingAction?.kind).toBe('waiting_on_human')
		expect(result.pendingAction?.tasks.map((t) => t.id)).toEqual(['t2'])
	})

	it('waiting_on_human wins over progressing when both signals are present', () => {
		const tasks = [
			task({ id: 't1', status: 'in_progress', activeSessionId: 'session-1' }),
			task({ id: 't2', status: 'in_review', activeSessionId: 'session-2' }),
			task({ id: 't3', status: 'todo', metadata: { human_decision: true } }),
		]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('waiting_on_human')
	})

	it('does not treat a resolved human_decision as waiting', () => {
		const tasks = [task({ id: 't1', status: 'done', metadata: { human_decision: true } })]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('idle')
	})

	it('waiting_on_human only fires when metadata.human_decision === true', () => {
		const tasks = [task({ id: 't1', status: 'todo', metadata: { human_decision: false } })]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('idle')
	})

	it('narrow-gate boundary: a truthy but non-true value does not count as waiting', () => {
		const tasks = [
			task({ id: 't1', status: 'todo', metadata: { human_decision: 'true' } }),
			task({ id: 't2', status: 'todo', metadata: { human_decision: 1 } }),
		]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('idle')
	})

	it('returns stalled when no WIP and newest task is older than 72h', () => {
		const oldTimestamp = new Date(NOW.getTime() - STALLED_THRESHOLD_MS - 1000).toISOString()
		const tasks = [task({ id: 't1', status: 'todo', updatedAt: oldTimestamp })]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('stalled')
		expect(result.pendingAction).toBeNull()
	})

	it('stays idle when newest task is exactly at the 72h threshold', () => {
		const boundary = new Date(NOW.getTime() - STALLED_THRESHOLD_MS).toISOString()
		const tasks = [task({ id: 't1', status: 'todo', updatedAt: boundary })]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('idle')
	})

	it('progressing wins over stalled when a WIP task with a live session is old', () => {
		const oldTimestamp = new Date(NOW.getTime() - STALLED_THRESHOLD_MS - 1000).toISOString()
		const tasks = [
			task({
				id: 't1',
				status: 'in_progress',
				activeSessionId: 'session-1',
				updatedAt: oldTimestamp,
			}),
		]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('progressing')
	})

	it('decisionsSoFar lists resolved human_decision tasks newest first', () => {
		const tasks = [
			task({
				id: 't1',
				status: 'done',
				title: 'Older decision',
				metadata: { human_decision: true },
				updatedAt: '2026-06-01T00:00:00Z',
			}),
			task({
				id: 't2',
				status: 'done',
				title: 'Newer decision',
				metadata: { human_decision: true },
				updatedAt: '2026-06-15T00:00:00Z',
			}),
			task({ id: 't3', status: 'done', metadata: { human_decision: false } }),
		]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.decisionsSoFar).toEqual([
			{ taskId: 't2', title: 'Newer decision', decidedAt: '2026-06-15T00:00:00Z' },
			{ taskId: 't1', title: 'Older decision', decidedAt: '2026-06-01T00:00:00Z' },
		])
	})

	it('decisionsSoFar is returned alongside every state, not only waiting', () => {
		const tasks = [
			task({ id: 't1', status: 'in_progress', activeSessionId: 'session-1' }),
			task({
				id: 't2',
				status: 'done',
				metadata: { human_decision: true },
				updatedAt: '2026-06-10T00:00:00Z',
			}),
		]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('progressing')
		expect(result.decisionsSoFar).toHaveLength(1)
		expect(result.decisionsSoFar[0].taskId).toBe('t2')
	})

	it('ignores child objects that are not tasks', () => {
		const tasks: ChildTaskLike[] = [
			{ ...task({ id: 'i1', status: 'in_progress' }), type: 'insight' },
		]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('idle')
	})

	it('handles a null updatedAt without throwing when computing staleness', () => {
		const tasks = [task({ id: 't1', status: 'todo', updatedAt: null })]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('idle')
	})
})

describe('classifyBetStatus work-state popover data', () => {
	it('lists the tasks with a live session, with the session id, for the popover', () => {
		const tasks = [
			task({ id: 't1', status: 'in_progress', activeSessionId: 's1' }),
			task({ id: 't2', status: 'in_progress', activeSessionId: null }),
			task({ id: 't3', status: 'in_review', activeSessionId: 's3' }),
		]
		const result = classifyBetStatus(BET, tasks, NOW)
		expect(result.state).toBe('progressing')
		expect(result.runningTasks?.map((t) => [t.id, t.activeSessionId])).toEqual([
			['t1', 's1'],
			['t3', 's3'],
		])
	})

	it('names the task that moved last, so a stalled bet can open its last session', () => {
		const old = new Date(NOW.getTime() - STALLED_THRESHOLD_MS - 2 * 3600_000).toISOString()
		const older = new Date(NOW.getTime() - STALLED_THRESHOLD_MS - 5 * 3600_000).toISOString()
		const result = classifyBetStatus(
			BET,
			[
				task({ id: 't1', status: 'in_progress', updatedAt: older }),
				task({ id: 't2', status: 'in_review', updatedAt: old }),
			],
			NOW,
		)
		expect(result.state).toBe('stalled')
		expect(result.latestTask?.id).toBe('t2')
		expect(result.runningTasks).toEqual([])
	})
})

const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 60 * 60 * 1000).toISOString()

describe('rollUpBetWorkState (flag on)', () => {
	it('reads idle with "No tasks yet" for a bet with no tasks', () => {
		const result = rollUpBetWorkState([], NOW)
		expect(result.state).toBe('idle')
		expect(result.mutedLine).toBe('No tasks yet')
		expect(result.workState).toBe(true)
	})

	it('reads working when any task has a live session, whatever its status', () => {
		const result = rollUpBetWorkState(
			[
				task({ id: 't1', status: 'todo', activeSessionId: 's1' }),
				task({ id: 't2', status: 'in_progress', activeSessionId: 's2' }),
				task({ id: 't3', status: 'done' }),
			],
			NOW,
		)
		expect(result.state).toBe('progressing')
		expect(result.mutedLine).toBe('2 tasks running')
	})

	it('carries the running tasks and the task that moved last, for the work-state popover', () => {
		const result = rollUpBetWorkState(
			[
				task({ id: 't1', status: 'in_progress', activeSessionId: 's1', updatedAt: hoursAgo(1) }),
				task({ id: 't2', status: 'in_review', updatedAt: hoursAgo(5) }),
			],
			NOW,
		)
		expect(result.runningTasks?.map((t) => [t.id, t.activeSessionId])).toEqual([['t1', 's1']])
		expect(result.latestTask?.id).toBe('t1')
	})

	it('says "1 task running" for a single live session', () => {
		const result = rollUpBetWorkState([task({ id: 't1', activeSessionId: 's1' })], NOW)
		expect(result.mutedLine).toBe('1 task running')
	})

	it('reads done with "All 3 tasks done" when every task is done', () => {
		const result = rollUpBetWorkState(
			[
				task({ id: 't1', status: 'done' }),
				task({ id: 't2', status: 'completed' }),
				task({ id: 't3', status: 'done' }),
			],
			NOW,
		)
		expect(result.state).toBe('done')
		expect(result.mutedLine).toBe('All 3 tasks done')
	})

	it('ignores discarded and archived tasks when deciding done', () => {
		const result = rollUpBetWorkState(
			[task({ id: 't1', status: 'done' }), task({ id: 't2', status: 'discarded' })],
			NOW,
		)
		expect(result.state).toBe('done')
		expect(result.mutedLine).toBe('All 1 task done')
	})

	it('reads waiting when a task holds an open human decision and nothing is running', () => {
		const result = rollUpBetWorkState(
			[
				task({
					id: 't1',
					status: 'todo',
					metadata: { human_decision: true },
					updatedAt: hoursAgo(3),
				}),
			],
			NOW,
		)
		expect(result.state).toBe('waiting_on_human')
		expect(result.mutedLine).toBe('Waiting 3 h')
	})

	it('reads stalled for a claimed task with no session and no update for more than 24 hours', () => {
		const stale = new Date(NOW.getTime() - STALLED_CLAIMED_TASK_MS - 1000).toISOString()
		const result = rollUpBetWorkState(
			[task({ id: 't1', status: 'in_progress', updatedAt: stale })],
			NOW,
		)
		expect(result.state).toBe('stalled')
		expect(result.mutedLine).toBe('Silent for 1 day')
	})

	it('reads stalled for an in_review task silent for 3 days', () => {
		const result = rollUpBetWorkState(
			[task({ id: 't1', status: 'in_review', updatedAt: hoursAgo(80) })],
			NOW,
		)
		expect(result.state).toBe('stalled')
		expect(result.mutedLine).toBe('Silent for 3 days')
	})

	it('does not stall a claimed task at exactly 24 hours', () => {
		const boundary = new Date(NOW.getTime() - STALLED_CLAIMED_TASK_MS).toISOString()
		const result = rollUpBetWorkState(
			[task({ id: 't1', status: 'in_progress', updatedAt: boundary })],
			NOW,
		)
		expect(result.state).toBe('idle')
	})

	it('never stalls on backlog or todo tasks, however old', () => {
		const result = rollUpBetWorkState(
			[
				task({ id: 't1', status: 'backlog', updatedAt: hoursAgo(500) }),
				task({ id: 't2', status: 'todo', updatedAt: hoursAgo(500) }),
			],
			NOW,
		)
		expect(result.state).toBe('idle')
		expect(result.mutedLine).toBe('Not claimed')
	})

	it('a live session wins over a stale claimed task', () => {
		const result = rollUpBetWorkState(
			[
				task({ id: 't1', status: 'in_progress', updatedAt: hoursAgo(200) }),
				task({ id: 't2', status: 'in_progress', activeSessionId: 's1' }),
			],
			NOW,
		)
		expect(result.state).toBe('progressing')
	})

	it('skips non-task children', () => {
		const result = rollUpBetWorkState([task({ id: 'i1', type: 'insight', status: 'done' })], NOW)
		expect(result.state).toBe('idle')
		expect(result.mutedLine).toBe('No tasks yet')
	})
})

describe('classifyBetStatus and buildBetStatuses with the work-state option', () => {
	it('keeps the old rule when the option is off (72 hours, not 24)', () => {
		const tasks = [task({ id: 't1', status: 'in_progress', updatedAt: hoursAgo(30) })]
		expect(classifyBetStatus(BET, tasks, NOW).state).toBe('idle')
		expect(classifyBetStatus(BET, tasks, NOW, { workState: true }).state).toBe('stalled')
	})

	it('groups tasks per bet from one task list and one relationship list', () => {
		const bets: BetLike[] = [BET, { id: 'bet-2', type: 'bet', status: 'active' }]
		const tasks = [
			task({ id: 't1', status: 'in_progress', activeSessionId: 's1' }),
			task({ id: 't2', status: 'done' }),
		]
		const map = buildBetStatuses(
			bets,
			tasks,
			[
				{ sourceId: 'bet-1', targetId: 't1' },
				{ sourceId: 'bet-2', targetId: 't2' },
			],
			NOW,
			{ workState: true },
		)
		expect(map.get('bet-1')?.state).toBe('progressing')
		expect(map.get('bet-2')?.state).toBe('done')
	})
})

// A claimed task whose last session failed was Not started in the bar and the list but Stalled on
// its own page. Every surface now reads the same rule, with a fresh update (no silence).
describe('a claimed task with a failed last session reads stalled everywhere', () => {
	const failed = task({ id: 'f1', status: 'in_progress', last_session_state: 'failed' })

	it('counts it as stalled in the bet progress bar', () => {
		expect(computeBetProgress([failed], NOW)).toMatchObject({ stalled: 1, notStarted: 0 })
	})

	it('reads stalled on the Objects list row, with the same line as the task page', () => {
		const row = rowWorkState(failed, NOW)
		expect(row?.state).toBe('stalled')
		expect(row?.mutedLine).toBe('Last session failed')
		const page = deriveTaskWorkState(
			{ ...failed, lastSession: { status: 'failed' }, driver: null },
			NOW,
		)
		expect(page).toMatchObject({ state: 'stalled', line: 'Last session failed' })
	})

	it('rolls the bet up as stalled', () => {
		const result = rollUpBetWorkState([failed, task({ id: 'd', status: 'done' })], NOW)
		expect(result.state).toBe('stalled')
		expect(result.mutedLine).toBe('Last session failed')
	})

	it('treats a timeout like a failure and an in review task like an in progress one', () => {
		expect(
			rowWorkState(task({ id: 'x', status: 'in_review', last_session_state: 'timeout' }), NOW)
				?.state,
		).toBe('stalled')
	})

	it('leaves todo tasks, live sessions and completed last sessions alone', () => {
		expect(
			rowWorkState(task({ id: 'a', status: 'todo', last_session_state: 'failed' }), NOW)?.state,
		).toBe('idle')
		expect(
			rowWorkState(
				task({
					id: 'b',
					status: 'in_progress',
					activeSessionId: 's1',
					last_session_state: 'failed',
				}),
				NOW,
			)?.state,
		).toBe('progressing')
		expect(
			rowWorkState(task({ id: 'c', status: 'in_progress', last_session_state: 'completed' }), NOW)
				?.state,
		).toBe('idle')
		expect(computeBetProgress([task({ id: 'c', status: 'in_progress' })], NOW).stalled).toBe(0)
	})
})
