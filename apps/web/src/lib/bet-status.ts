import { isStalledByFailedSession } from '@/lib/work-state'
import type { SafeMetadata } from '@maskin/shared'

// 'progressing' is the stored enum value for the state people read as "working" when the
// work-state-roll-up flag is on. 'done' is only produced by the work-state roll-up.
export type BetStatusState = 'progressing' | 'waiting_on_human' | 'stalled' | 'idle' | 'done'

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
	/** True when the work-state roll-up produced this result (flag on). The row reads it to pick
	 *  the new words and to show idle rows; the flag itself is read once, in the Objects route. */
	workState?: boolean
	/** The muted line under the state word ("2 tasks running", "Silent for 3 days"). */
	mutedLine?: string | null
}

export interface BetStatusOptions {
	/** Use the work-state roll-up (24 hour stalled rule, done state, muted line). Default: the
	 *  rule that shipped before the work-state-roll-up flag. */
	workState?: boolean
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
	/** Status of the newest session of a claimed task with no live one (Objects list and graph
	 *  payloads). A failed one reads as stalled. Absent on rows built by hand. */
	last_session_state?: string | null
}

const OPEN_STATUSES = new Set(['backlog', 'todo', 'in_progress', 'in_review'])
const WIP_STATUSES = new Set(['in_progress', 'in_review'])
const DONE_STATUSES = new Set(['done', 'completed'])

export const STALLED_THRESHOLD_MS = 72 * 60 * 60 * 1000

/** Work-state roll-up: a claimed task (in progress or in review) with no live session and no
 *  update for this long is stalled. One shared constant, reused by every work-state surface. */
export const STALLED_CLAIMED_TASK_MS = 24 * 60 * 60 * 1000

// Tasks that are not part of the work any more: they neither count towards done nor make a bet stalled.
const EXCLUDED_STATUSES = new Set(['discarded', 'archived'])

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

function formatAge(ms: number): string {
	const minutes = Math.max(1, Math.floor(ms / 60_000))
	if (minutes < 60) return `${minutes} min`
	const hours = Math.floor(minutes / 60)
	if (hours < 24) return `${hours} h`
	const days = Math.floor(hours / 24)
	return days === 1 ? '1 day' : `${days} days`
}

function plural(n: number, one: string, many: string): string {
	return `${n} ${n === 1 ? one : many}`
}

/**
 * The work-state roll-up for one bet: working, waiting, stalled, idle or done, plus the muted line.
 * Reads only fields already on the Objects list payload (status, driver, activeSessionId,
 * updatedAt, metadata.human_decision). No session read. Every work-state surface reuses this.
 *
 * Order: a task with a live session makes the bet working, whatever its status. Then an open
 * human decision (waiting), then a claimed task silent for STALLED_CLAIMED_TASK_MS (stalled).
 * Backlog and todo tasks are never stalled. All counted tasks done is done. No tasks is idle.
 */
export function rollUpBetWorkState(
	childTasks: ChildTaskLike[],
	now: Date = new Date(),
): BetStatusResult {
	const tasks = childTasks.filter((t) => t.type === 'task' && !EXCLUDED_STATUSES.has(t.status))
	const running = tasks.filter((t) => t.activeSessionId && !DONE_STATUSES.has(t.status))
	const openDecisions = tasks.filter((t) => isHumanDecision(t) && OPEN_STATUSES.has(t.status))
	const decisionsSoFar: DecisionEntry[] = tasks
		.filter((t) => isHumanDecision(t) && DONE_STATUSES.has(t.status))
		.map((t) => ({ taskId: t.id, title: t.title, decidedAt: t.updatedAt }))
		.sort(
			(a, b) =>
				(b.decidedAt ? Date.parse(b.decidedAt) : 0) - (a.decidedAt ? Date.parse(a.decidedAt) : 0),
		)
	const base = {
		decisionsSoFar,
		workState: true,
		runningTasks: running.map(toWorkTaskRef),
		latestTask: latestTaskOf(tasks),
	}

	if (running.length > 0) {
		return {
			...base,
			state: 'progressing',
			pendingAction: { kind: 'progressing', tasks: running.map(toPendingTask) },
			mutedLine: `${plural(running.length, 'task', 'tasks')} running`,
		}
	}

	if (openDecisions.length > 0) {
		const since = latestUpdatedAt(openDecisions)
		return {
			...base,
			state: 'waiting_on_human',
			pendingAction: { kind: 'waiting_on_human', tasks: openDecisions.map(toPendingTask) },
			mutedLine: since === null ? 'Waiting' : `Waiting ${formatAge(now.getTime() - since)}`,
		}
	}

	if (tasks.length === 0) {
		return { ...base, state: 'idle', pendingAction: null, mutedLine: 'No tasks yet' }
	}

	if (tasks.every((t) => DONE_STATUSES.has(t.status))) {
		return {
			...base,
			state: 'done',
			pendingAction: null,
			mutedLine: `All ${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'} done`,
		}
	}

	const claimed = tasks.filter((t) => WIP_STATUSES.has(t.status))
	let longestSilence: number | null = null
	for (const t of claimed) {
		if (!t.updatedAt) continue
		const ts = Date.parse(t.updatedAt)
		if (Number.isNaN(ts)) continue
		const silence = now.getTime() - ts
		if (
			silence > STALLED_CLAIMED_TASK_MS &&
			(longestSilence === null || silence > longestSilence)
		) {
			longestSilence = silence
		}
	}
	if (longestSilence !== null) {
		return {
			...base,
			state: 'stalled',
			pendingAction: null,
			mutedLine: `Silent for ${formatAge(longestSilence)}`,
		}
	}
	if (claimed.some((t) => isStalledByFailedSession(t, t.last_session_state))) {
		return { ...base, state: 'stalled', pendingAction: null, mutedLine: 'Last session failed' }
	}

	return {
		...base,
		state: 'idle',
		pendingAction: null,
		mutedLine: claimed.length > 0 ? 'No session running' : 'Not claimed',
	}
}

/**
 * The work state of one row that is not a bet, from the same fields and the same rules as the bet
 * roll-up (so a Stalled chip and a stalled bet mean the same thing). Reads only what the Objects list
 * payload already carries: status, activeSessionId, updatedAt, metadata.human_decision. No session read.
 *
 * Order, as in the roll-up: a live session is working (a done row is done first), then an open human
 * decision is waiting, then a claimed task (in progress or in review) silent for STALLED_CLAIMED_TASK_MS
 * is stalled. Backlog and todo are never stalled. A task in another status reads idle. Other object types
 * only read working or waiting, because their statuses carry no claim. Discarded and archived rows, and
 * other types with neither a session nor a decision, have no state (null).
 */
export function rowWorkState(row: ChildTaskLike, now: Date = new Date()): BetStatusResult | null {
	if (EXCLUDED_STATUSES.has(row.status)) return null
	const base = { decisionsSoFar: [], workState: true }
	const isTask = row.type === 'task'
	if (DONE_STATUSES.has(row.status)) {
		return isTask ? { ...base, state: 'done', pendingAction: null, mutedLine: null } : null
	}
	if (row.activeSessionId) {
		return {
			...base,
			state: 'progressing',
			pendingAction: { kind: 'progressing', tasks: [toPendingTask(row)] },
			mutedLine: 'Session running',
		}
	}
	const updated = row.updatedAt ? Date.parse(row.updatedAt) : Number.NaN
	if (isHumanDecision(row) && OPEN_STATUSES.has(row.status)) {
		return {
			...base,
			state: 'waiting_on_human',
			pendingAction: { kind: 'waiting_on_human', tasks: [toPendingTask(row)] },
			mutedLine: Number.isNaN(updated)
				? 'Waiting'
				: `Waiting ${formatAge(now.getTime() - updated)}`,
		}
	}
	if (!isTask) return null
	if (WIP_STATUSES.has(row.status)) {
		if (isStalledByFailedSession(row, row.last_session_state)) {
			return { ...base, state: 'stalled', pendingAction: null, mutedLine: 'Last session failed' }
		}
		const silence = Number.isNaN(updated) ? null : now.getTime() - updated
		if (silence !== null && silence > STALLED_CLAIMED_TASK_MS) {
			return {
				...base,
				state: 'stalled',
				pendingAction: null,
				mutedLine: `Silent for ${formatAge(silence)}`,
			}
		}
		return { ...base, state: 'idle', pendingAction: null, mutedLine: 'No session running' }
	}
	return {
		...base,
		state: 'idle',
		pendingAction: null,
		mutedLine: row.status === 'backlog' || row.status === 'todo' ? 'Not claimed' : null,
	}
}

export function classifyBetStatus(
	_bet: BetLike,
	childTasks: ChildTaskLike[],
	now: Date = new Date(),
	options: BetStatusOptions = {},
): BetStatusResult {
	if (options.workState) return rollUpBetWorkState(childTasks, now)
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
	/** Claimed (in progress or in review), no live session, and either no update for
	 *  STALLED_CLAIMED_TASK_MS or a failed last session. */
	stalled: number
	/** Counted, not done, not working, not waiting, not stalled. */
	notStarted: number
}

const UNCOUNTED_STATUSES = new Set(['discarded', 'archived'])

/** No update for longer than the stalled threshold. A task with no readable time is not silent. */
function isSilent(task: ChildTaskLike, now: Date): boolean {
	const updated = task.updatedAt ? Date.parse(task.updatedAt) : Number.NaN
	return !Number.isNaN(updated) && now.getTime() - updated > STALLED_CLAIMED_TASK_MS
}

/**
 * Done-of-total for one bet. Discarded and archived tasks are not counted;
 * done means status done or completed. A task is exactly one of done,
 * waiting, working, stalled or notStarted, so the five always add up to total.
 */
export function computeBetProgress(
	childTasks: ChildTaskLike[],
	now: Date = new Date(),
): BetProgress {
	const progress: BetProgress = {
		total: 0,
		done: 0,
		working: 0,
		waiting: 0,
		stalled: 0,
		notStarted: 0,
	}
	for (const task of childTasks) {
		if (task.type !== 'task' || UNCOUNTED_STATUSES.has(task.status)) continue
		progress.total += 1
		if (DONE_STATUSES.has(task.status)) progress.done += 1
		else if (isHumanDecision(task) && OPEN_STATUSES.has(task.status)) progress.waiting += 1
		else if (WIP_STATUSES.has(task.status) && task.activeSessionId) progress.working += 1
		else if (
			WIP_STATUSES.has(task.status) &&
			(isSilent(task, now) || isStalledByFailedSession(task, task.last_session_state))
		)
			progress.stalled += 1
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
	options: BetStatusOptions = {},
): Map<string, BetStatusResult> {
	const result = new Map<string, BetStatusResult>()
	if (bets.length === 0) return result

	const childrenByBet = groupChildrenByBet(tasks, breaksIntoRels)
	for (const bet of bets) {
		result.set(bet.id, classifyBetStatus(bet, childrenByBet.get(bet.id) ?? [], now, options))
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
