import { deriveAgentDisplay } from '@/lib/agent-status'

/**
 * The one work-state function for a bet or a single task. Pure: the caller reads the sessions and
 * hands in what it found. The roll-up task extends this file for the Objects list; the object page
 * banner and Details panel read it today.
 *
 * Mapping (design spec, "How the two vocabularies connect"):
 * - open decision for a person, or a live session waiting on input -> waiting
 * - live (running) session -> working
 * - queued session only -> idle, line "Queued"
 * - last session failed on an in-progress task -> stalled, line "Last session failed"
 * - claimed (in progress or in review), no live session, no update for 24 hours -> stalled
 * - backlog and todo -> idle, never stalled
 * - done (a bet: all its tasks done) -> done
 */

export type WorkState = 'working' | 'waiting' | 'stalled' | 'idle' | 'done'

export const WORK_STATE_STALLED_MS = 24 * 60 * 60 * 1000

const CLAIMED_STATUSES = new Set(['in_progress', 'in_review'])
const UNCLAIMED_STATUSES = new Set(['backlog', 'todo'])
const DONE_STATUSES = new Set(['done', 'completed'])
// Left out of a bet's task count, as the existing bet roll-up does.
const EXCLUDED_STATUSES = new Set(['discarded', 'archived'])

export interface WorkItem {
	id: string
	type: string
	title: string | null
	status: string
	driver: string | null
	updatedAt: string | null
	activeSessionId: string | null
	/** Status of the session behind activeSessionId (running, queued, ...). */
	activeSessionState?: string | null
	/** metadata.human_decision: the task is an open decision for a person while it is open. */
	humanDecision?: boolean
	/** The live session is idle and waiting for a person (read from its log by the caller). */
	awaitingInput?: boolean
	/** The latest session that is no longer live, when the caller looked it up. The list and graph
	 *  payloads carry only its status (last_session_state), so id and at are optional. */
	lastSession?: { id?: string; status: string; at?: string | null } | null
}

export interface WorkStateResult {
	state: WorkState
	/** The muted line: "Queued", "Last session failed", "Silent for 3 days", "2 tasks running". */
	line: string | null
	/** How long a stalled item has been quiet, in ms. Null unless stalled. */
	stalledMs: number | null
}

function ts(value: string | null | undefined): number | null {
	if (!value) return null
	const parsed = Date.parse(value)
	return Number.isNaN(parsed) ? null : parsed
}

/** "12 min", "5 h", "3 days": the wording the muted lines use. */
export function formatAge(ms: number): string {
	const minutes = Math.max(0, Math.floor(ms / 60000))
	if (minutes < 60) return `${Math.max(1, minutes)} min`
	const hours = Math.floor(minutes / 60)
	if (hours < 48) return `${hours} h`
	return `${Math.floor(hours / 24)} days`
}

function lastActivityAt(item: WorkItem): number | null {
	const updated = ts(item.updatedAt)
	const session = ts(item.lastSession?.at)
	if (updated === null) return session
	if (session === null) return updated
	return Math.max(updated, session)
}

function isOpenDecision(item: WorkItem): boolean {
	return (
		item.humanDecision === true &&
		(UNCLAIMED_STATUSES.has(item.status) || CLAIMED_STATUSES.has(item.status))
	)
}

/**
 * The failed-last-session rule, shared by every work-state surface (this file, the bet roll-up, the
 * bet progress bar and the Objects list row): a claimed task (in progress or in review) with no
 * live session whose last session failed is stalled, whatever the silence clock says.
 */
export function isStalledByFailedSession(
	item: { status: string; activeSessionId: string | null },
	lastSessionStatus: string | null | undefined,
): boolean {
	return (
		CLAIMED_STATUSES.has(item.status) &&
		!item.activeSessionId &&
		deriveAgentDisplay(lastSessionStatus) === 'failed'
	)
}

export function isTaskDone(item: Pick<WorkItem, 'status'>): boolean {
	return DONE_STATUSES.has(item.status)
}

/** Work state of one task (or any single object that is not a bet). */
export function deriveTaskWorkState(item: WorkItem, now: Date = new Date()): WorkStateResult {
	if (isTaskDone(item)) return { state: 'done', line: null, stalledMs: null }
	if (isOpenDecision(item) || (item.activeSessionId && item.awaitingInput)) {
		return { state: 'waiting', line: null, stalledMs: null }
	}
	const live = item.activeSessionId ? deriveAgentDisplay(item.activeSessionState) : null
	if (live === 'running') return { state: 'working', line: null, stalledMs: null }
	if (live === 'queued') return { state: 'idle', line: 'Queued', stalledMs: null }
	if (UNCLAIMED_STATUSES.has(item.status)) {
		return { state: 'idle', line: 'Not claimed', stalledMs: null }
	}
	if (CLAIMED_STATUSES.has(item.status)) {
		const last = lastActivityAt(item)
		const quietMs = last === null ? null : Math.max(0, now.getTime() - last)
		if (isStalledByFailedSession(item, item.lastSession?.status)) {
			return { state: 'stalled', line: 'Last session failed', stalledMs: quietMs }
		}
		if (quietMs !== null && quietMs > WORK_STATE_STALLED_MS) {
			return { state: 'stalled', line: `Silent for ${formatAge(quietMs)}`, stalledMs: quietMs }
		}
	}
	return { state: 'idle', line: null, stalledMs: null }
}

export interface BetWorkState extends WorkStateResult {
	/** The child tasks counted, per state, so a banner can name them. */
	byState: Record<WorkState, WorkItem[]>
	total: number
	done: number
}

function taskCount(n: number): string {
	return `${n} ${n === 1 ? 'task' : 'tasks'}`
}

/** Work state of a bet, rolled up from its tasks (discarded and archived are not counted). */
export function deriveBetWorkState(children: WorkItem[], now: Date = new Date()): BetWorkState {
	const tasks = children.filter((c) => c.type === 'task' && !EXCLUDED_STATUSES.has(c.status))
	const byState: Record<WorkState, WorkItem[]> = {
		working: [],
		waiting: [],
		stalled: [],
		idle: [],
		done: [],
	}
	let stalledMs: number | null = null
	for (const task of tasks) {
		const r = deriveTaskWorkState(task, now)
		byState[r.state].push(task)
		if (r.state === 'stalled' && r.stalledMs !== null) {
			stalledMs = Math.max(stalledMs ?? 0, r.stalledMs)
		}
	}
	const total = tasks.length
	const done = byState.done.length
	const base = { byState, total, done }

	if (total === 0) return { ...base, state: 'idle', line: 'No tasks yet', stalledMs: null }
	if (byState.waiting.length > 0) {
		return { ...base, state: 'waiting', line: byState.waiting[0].title, stalledMs: null }
	}
	if (byState.working.length > 0) {
		return {
			...base,
			state: 'working',
			line: `${taskCount(byState.working.length)} running`,
			stalledMs: null,
		}
	}
	if (done === total) {
		return { ...base, state: 'done', line: `All ${taskCount(total)} done`, stalledMs: null }
	}
	if (byState.stalled.length > 0) {
		return {
			...base,
			state: 'stalled',
			line: stalledMs === null ? 'Silent' : `Silent for ${formatAge(stalledMs)}`,
			stalledMs,
		}
	}
	const line = byState.idle.every((t) => UNCLAIMED_STATUSES.has(t.status)) ? 'Not started' : null
	return { ...base, state: 'idle', line, stalledMs: null }
}
