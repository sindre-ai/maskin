import type { SafeMetadata } from '@maskin/shared'

export type BetStatusState = 'progressing' | 'waiting_on_human' | 'stalled' | 'idle'

export interface PendingActionTask {
	id: string
	title: string | null
	driver: string | null
	status: string
}

export interface PendingAction {
	kind: BetStatusState
	tasks: PendingActionTask[]
}

export interface DecisionEntry {
	taskId: string
	title: string | null
	decidedAt: string | null
}

/** A child task as the work-state popover needs it: who is on it, and when it last moved. */
export interface WorkTaskRef {
	id: string
	title: string | null
	activeSessionId: string | null
	updatedAt: string | null
}

export interface BetStatusResult {
	state: BetStatusState
	pendingAction: PendingAction | null
	decisionsSoFar: DecisionEntry[]
	/** Child tasks with a live session, for the work-state popover. Absent on results built by hand. */
	runningTasks?: WorkTaskRef[]
	/** The child task that moved last, for the stalled popover's "Open last session". */
	latestTask?: WorkTaskRef | null
}

export interface BetLike {
	id: string
	type: string
	status: string
}

export interface ChildTaskLike {
	id: string
	type: string
	title: string | null
	status: string
	driver: string | null
	metadata: SafeMetadata | null
	updatedAt: string | null
	activeSessionId: string | null
}

const OPEN_STATUSES = new Set(['backlog', 'todo', 'in_progress', 'in_review'])
const WIP_STATUSES = new Set(['in_progress', 'in_review'])
const DONE_STATUSES = new Set(['done', 'completed'])

export const STALLED_THRESHOLD_MS = 72 * 60 * 60 * 1000

function isHumanDecision(task: ChildTaskLike): boolean {
	return task.metadata?.human_decision === true
}

function toPendingTask(task: ChildTaskLike): PendingActionTask {
	return {
		id: task.id,
		title: task.title,
		driver: task.driver,
		status: task.status,
	}
}

function toWorkTaskRef(task: ChildTaskLike): WorkTaskRef {
	return {
		id: task.id,
		title: task.title,
		activeSessionId: task.activeSessionId,
		updatedAt: task.updatedAt,
	}
}

function latestTaskOf(tasks: ChildTaskLike[]): WorkTaskRef | null {
	let latest: ChildTaskLike | null = null
	let latestTs = Number.NEGATIVE_INFINITY
	for (const task of tasks) {
		const ts = task.updatedAt ? Date.parse(task.updatedAt) : Number.NaN
		if (Number.isNaN(ts)) continue
		if (ts > latestTs) {
			latest = task
			latestTs = ts
		}
	}
	return latest ? toWorkTaskRef(latest) : null
}

function latestUpdatedAt(tasks: ChildTaskLike[]): number | null {
	let latest: number | null = null
	for (const task of tasks) {
		if (!task.updatedAt) continue
		const ts = Date.parse(task.updatedAt)
		if (Number.isNaN(ts)) continue
		if (latest === null || ts > latest) latest = ts
	}
	return latest
}

export function classifyBetStatus(
	_bet: BetLike,
	childTasks: ChildTaskLike[],
	now: Date = new Date(),
): BetStatusResult {
	const openHumanDecisions: ChildTaskLike[] = []
	const wipTasks: ChildTaskLike[] = []
	const resolvedDecisions: ChildTaskLike[] = []

	for (const task of childTasks) {
		if (task.type !== 'task') continue
		const humanDecision = isHumanDecision(task)
		if (humanDecision && OPEN_STATUSES.has(task.status)) {
			openHumanDecisions.push(task)
		}
		if (humanDecision && DONE_STATUSES.has(task.status)) {
			resolvedDecisions.push(task)
		}
		// Requires a live agent session, not just the status string — a task
		// stuck at in_progress/in_review after its session crashed or finished
		// (activeSessionId cleared) is not actually being worked on, and should
		// fall through to the stalled/idle check below instead of reading as
		// "progressing" forever.
		if (WIP_STATUSES.has(task.status) && task.activeSessionId) {
			wipTasks.push(task)
		}
	}

	const decisionsSoFar: DecisionEntry[] = resolvedDecisions
		.map((task) => ({
			taskId: task.id,
			title: task.title,
			decidedAt: task.updatedAt,
		}))
		.sort((a, b) => {
			const ta = a.decidedAt ? Date.parse(a.decidedAt) : 0
			const tb = b.decidedAt ? Date.parse(b.decidedAt) : 0
			return tb - ta
		})

	const tasksOnly = childTasks.filter((t) => t.type === 'task')
	const runningTasks = wipTasks.map(toWorkTaskRef)
	const latestTask = latestTaskOf(tasksOnly)

	if (openHumanDecisions.length > 0) {
		return {
			state: 'waiting_on_human',
			pendingAction: { kind: 'waiting_on_human', tasks: openHumanDecisions.map(toPendingTask) },
			decisionsSoFar,
			runningTasks,
			latestTask,
		}
	}

	if (wipTasks.length > 0) {
		return {
			state: 'progressing',
			pendingAction: { kind: 'progressing', tasks: wipTasks.map(toPendingTask) },
			decisionsSoFar,
			runningTasks,
			latestTask,
		}
	}

	const latest = latestUpdatedAt(tasksOnly)
	if (latest !== null && now.getTime() - latest > STALLED_THRESHOLD_MS) {
		return { state: 'stalled', pendingAction: null, decisionsSoFar, runningTasks, latestTask }
	}

	return { state: 'idle', pendingAction: null, decisionsSoFar, runningTasks, latestTask }
}

export interface BetProgress {
	/** Tasks counted: every child task except discarded and archived ones. */
	total: number
	done: number
	/** Claimed (in progress or in review) with a live session. */
	working: number
	/** Open human-decision tasks. */
	waiting: number
	/** Counted, not done, not working, not waiting. */
	notStarted: number
}

const UNCOUNTED_STATUSES = new Set(['discarded', 'archived'])

/**
 * Done-of-total for one bet. Discarded and archived tasks are not counted;
 * done means status done or completed. A task is exactly one of done,
 * waiting, working or notStarted, so the four always add up to total.
 */
export function computeBetProgress(childTasks: ChildTaskLike[]): BetProgress {
	const progress: BetProgress = { total: 0, done: 0, working: 0, waiting: 0, notStarted: 0 }
	for (const task of childTasks) {
		if (task.type !== 'task' || UNCOUNTED_STATUSES.has(task.status)) continue
		progress.total += 1
		if (DONE_STATUSES.has(task.status)) progress.done += 1
		else if (isHumanDecision(task) && OPEN_STATUSES.has(task.status)) progress.waiting += 1
		else if (WIP_STATUSES.has(task.status) && task.activeSessionId) progress.working += 1
		else progress.notStarted += 1
	}
	return progress
}

export interface BreaksIntoRel {
	sourceId: string
	targetId: string
}

/** Groups child tasks per bet in O(tasks + rels), shared by status and progress. */
function groupChildrenByBet(
	tasks: ChildTaskLike[],
	breaksIntoRels: BreaksIntoRel[],
): Map<string, ChildTaskLike[]> {
	const tasksById = new Map(tasks.map((t) => [t.id, t]))
	const childrenByBet = new Map<string, ChildTaskLike[]>()
	for (const rel of breaksIntoRels) {
		const child = tasksById.get(rel.targetId)
		if (!child) continue
		const bucket = childrenByBet.get(rel.sourceId)
		if (bucket) bucket.push(child)
		else childrenByBet.set(rel.sourceId, [child])
	}
	return childrenByBet
}

/**
 * Build the `betId -> BetStatusResult` map used by the objects overview and any
 * other surface that classifies many bets at once. Pure — takes the full task
 * and `breaks_into` sets and groups children per bet in O(tasks + rels) before
 * running the classifier once per bet.
 */
export function buildBetStatuses(
	bets: BetLike[],
	tasks: ChildTaskLike[],
	breaksIntoRels: BreaksIntoRel[],
	now: Date = new Date(),
): Map<string, BetStatusResult> {
	const result = new Map<string, BetStatusResult>()
	if (bets.length === 0) return result

	const childrenByBet = groupChildrenByBet(tasks, breaksIntoRels)
	for (const bet of bets) {
		result.set(bet.id, classifyBetStatus(bet, childrenByBet.get(bet.id) ?? [], now))
	}
	return result
}

/**
 * Build the `betId -> BetProgress` map for the Objects list from the same task
 * and `breaks_into` sets that feed the bet status, so progress adds no query.
 */
export function buildBetProgress(
	bets: BetLike[],
	tasks: ChildTaskLike[],
	breaksIntoRels: BreaksIntoRel[],
): Map<string, BetProgress> {
	const result = new Map<string, BetProgress>()
	if (bets.length === 0) return result

	const childrenByBet = groupChildrenByBet(tasks, breaksIntoRels)
	for (const bet of bets) {
		result.set(bet.id, computeBetProgress(childrenByBet.get(bet.id) ?? []))
	}
	return result
}
