import type { ObjectWorkState } from '@/hooks/use-object-work-state'
import { toWorkItem } from '@/hooks/use-object-work-state'
import type { ObjectResponse } from '@/lib/api'
import type { BetStatusResult, BetStatusState, WorkTaskRef } from '@/lib/bet-status'
import i18n from '@/lib/i18n'
import type { WorkItem, WorkState } from '@/lib/work-state'

const POPOVER_STATE: Record<WorkState, BetStatusState> = {
	working: 'progressing',
	waiting: 'waiting_on_human',
	stalled: 'stalled',
	idle: 'idle',
	done: 'done',
}

function toRef(
	item: Pick<WorkItem, 'id' | 'title' | 'activeSessionId' | 'updatedAt'>,
): WorkTaskRef {
	return {
		id: item.id,
		title: item.title,
		activeSessionId: item.activeSessionId,
		updatedAt: item.updatedAt,
	}
}

function latestOf(items: WorkItem[]): WorkTaskRef | null {
	let latest: WorkItem | null = null
	let latestTs = Number.NEGATIVE_INFINITY
	for (const item of items) {
		const ts = item.updatedAt ? Date.parse(item.updatedAt) : Number.NaN
		if (Number.isNaN(ts) || ts <= latestTs) continue
		latest = item
		latestTs = ts
	}
	return latest ? toRef(latest) : null
}

/**
 * The object page's work state, in the shape the work-state popover reads. The page keeps its own
 * state (the session-aware rules in lib/work-state), so the chip and the popover header always say
 * the same word. Null while the lookup is loading or has failed: the chip then opens nothing.
 */
export function toPopoverResult(
	object: ObjectResponse,
	workState: ObjectWorkState,
): BetStatusResult | null {
	const result = workState.result
	if (workState.status !== 'ready' || !result) return null
	const isBet = object.type === 'bet'
	const state = POPOVER_STATE[result.state]
	const self = toWorkItem(object)
	const working = isBet ? (result.byState?.working ?? []) : result.state === 'working' ? [self] : []
	const waiting = isBet ? (result.byState?.waiting ?? []) : result.state === 'waiting' ? [self] : []
	const all = isBet ? workState.tasks.map((t) => toWorkItem(t)) : [self]
	const tasksRunning = working.length
	const mutedLine =
		isBet && result.state === 'working'
			? i18n.t('leftovers:mergechat.workState.tasksRunning', { count: tasksRunning })
			: result.line
	return {
		state,
		workState: true,
		mutedLine,
		decisionsSoFar: [],
		runningTasks: working.map(toRef),
		latestTask: latestOf(all),
		pendingAction:
			state === 'waiting_on_human'
				? {
						kind: state,
						tasks: waiting.map((w) => ({
							id: w.id,
							title: w.title,
							driver: w.driver,
							status: w.status,
						})),
					}
				: null,
	}
}
