import { type SessionStatsRow, WORKING_STEP_WINDOW_MS } from '@maskin/shared'

export type AgentStatus = 'working' | 'queued' | 'idle' | 'failed'

/** What an agent (or one of its sessions) renders as on every status surface. */
export type AgentDisplay = 'running' | 'queued' | 'idle' | 'failed' | 'done'

interface SessionLike {
	actorId: string
	status: string
	createdAt: string | null
}

/**
 * Every status that means the agent is still doing work. The one active set:
 * mirrors SessionManager.ACTIVE_SESSION_STATUSES on the server, so keep them
 * in step. Liveness (is the agent not idle?) reads this set; the label it
 * renders reads deriveAgentDisplay; motion reads isRunning.
 */
export const ACTIVE_SESSION_STATUSES: ReadonlySet<string> = new Set([
	'pending',
	'starting',
	'queued',
	'running',
	'snapshotting',
])

/**
 * Active sessions that are executing on a machine. Motion, the Running label and
 * the side nav count read this. `starting` is not in it: a session waits for a
 * slot in `starting` (sessionState waiting_for_machine), so it is not work yet.
 */
export const RUNNING_STATUSES: ReadonlySet<string> = new Set(['running', 'snapshotting'])

/** Active and waiting for a runner or a slot. Active, never Running. */
const QUEUED_STATUSES: ReadonlySet<string> = new Set(['pending', 'queued', 'starting'])

export function isActive(status: string | null | undefined): boolean {
	return !!status && ACTIVE_SESSION_STATUSES.has(status)
}

export function isRunning(status: string | null | undefined): boolean {
	return !!status && RUNNING_STATUSES.has(status)
}

/**
 * The one status-to-label map. Takes a session status, or the status of an
 * agent's latest session; no session at all reads Idle.
 */
export function deriveAgentDisplay(status: string | null | undefined): AgentDisplay {
	if (!status) return 'idle'
	if (RUNNING_STATUSES.has(status)) return 'running'
	if (QUEUED_STATUSES.has(status)) return 'queued'
	if (status === 'failed' || status === 'timeout') return 'failed'
	if (status === 'completed') return 'done'
	return 'idle'
}

/**
 * Whether a running session counts as working now: it logged a step in the last 60 seconds.
 * A session with no step time (older server, closed turn, nothing logged) is not working, so
 * the footer shows nothing rather than guessing. Same rule as the chat list row line.
 */
export function isWorkingNow(
	session: { status: string; last_step_at?: string | null },
	now: number = Date.now(),
): boolean {
	if (!RUNNING_STATUSES.has(session.status) || !session.last_step_at) return false
	const at = new Date(session.last_step_at).getTime()
	return Number.isFinite(at) && now - at <= WORKING_STEP_WINDOW_MS
}

export function getActiveAgentSessions<T extends SessionLike>(
	sessions: T[],
	statuses: ReadonlySet<string> = RUNNING_STATUSES,
): T[] {
	const active = sessions.filter((s) => statuses.has(s.status))
	const byActor = new Map<string, T>()
	for (const session of active) {
		const existing = byActor.get(session.actorId)
		if (!existing) {
			byActor.set(session.actorId, session)
			continue
		}
		const existingTime = new Date(existing.createdAt ?? 0).getTime()
		const nextTime = new Date(session.createdAt ?? 0).getTime()
		if (nextTime > existingTime) {
			byActor.set(session.actorId, session)
		}
	}
	return Array.from(byActor.values())
}

export function groupSessionsByAgent<T extends SessionLike>(sessions: T[]): Map<string, T[]> {
	const map = new Map<string, T[]>()
	for (const session of sessions) {
		const list = map.get(session.actorId) ?? []
		list.push(session)
		map.set(session.actorId, list)
	}
	for (const list of map.values()) {
		list.sort((a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime())
	}
	return map
}

export function deriveAgentStatus(
	agentId: string,
	sessionsByAgent: Map<string, SessionLike[]>,
): AgentStatus {
	const sessions = sessionsByAgent.get(agentId)
	if (!sessions?.length) return 'idle'

	if (sessions.some((s) => isRunning(s.status))) return 'working'
	if (sessions.some((s) => isActive(s.status))) return 'queued'

	const latest = sessions[0]
	if (latest.status === 'failed' || latest.status === 'timeout') return 'failed'

	return 'idle'
}

/** Status for an agent with no session in the recent list, from its server-side stats. */
export function deriveAgentStatusFromStats(stats: SessionStatsRow | undefined): AgentStatus {
	if (!stats) return 'idle'
	if (stats.active > 0) return 'working'
	if (stats.latest_status === 'failed' || stats.latest_status === 'timeout') return 'failed'
	return 'idle'
}

export function getLatestSession<T extends SessionLike>(
	agentId: string,
	sessionsByAgent: Map<string, T[]>,
): T | undefined {
	const sessions = sessionsByAgent.get(agentId)
	if (!sessions?.length) return undefined

	const active =
		sessions.find((s) => isRunning(s.status)) ?? sessions.find((s) => isActive(s.status))
	if (active) return active

	return sessions[0]
}

const COST_WINDOW_MS = 30 * 86_400_000

export interface AgentSessionStats {
	total: number
	active: number
	totalCostUsd: number
	/** Cost of sessions settled (or, while still open, last active) in the last 30 days — same basis as /sessions/usage. */
	last30dCostUsd: number
}

interface StatsSessionLike extends SessionLike {
	completedAt: string | null
	/** Stands in for `completedAt` while the session is open: its usage is saved turn by turn. */
	updatedAt?: string | null
	totalCostUsd?: string | number | null
}

export function summarizeAgentSessions(
	sessions: StatsSessionLike[] | undefined,
	now: number = Date.now(),
): AgentSessionStats {
	const stats: AgentSessionStats = { total: 0, active: 0, totalCostUsd: 0, last30dCostUsd: 0 }
	for (const s of sessions ?? []) {
		stats.total++
		if (isRunning(s.status)) stats.active++
		const cost = Number(s.totalCostUsd ?? 0)
		if (!Number.isFinite(cost) || cost <= 0) continue
		stats.totalCostUsd += cost
		const settledAt = s.completedAt ?? s.updatedAt
		const settled = settledAt ? new Date(settledAt).getTime() : Number.NaN
		if (Number.isFinite(settled) && settled >= now - COST_WINDOW_MS) {
			stats.last30dCostUsd += cost
		}
	}
	return stats
}

export function statsToCounts(stats: SessionStatsRow | undefined): AgentSessionStats {
	return {
		total: stats?.total ?? 0,
		active: stats?.active ?? 0,
		totalCostUsd: stats?.total_cost_usd ?? 0,
		last30dCostUsd: stats?.last_30d_cost_usd ?? 0,
	}
}

/**
 * Agent kind =the first line of the description (the one-line role label the
 * actors list returns), fallback 'Agent'. The detail surface has the full
 * system_prompt, but the index only ever sees list items, so kind derives
 * from the field both surfaces carry.
 */
export function deriveAgentKind(agent: { description?: string | null }): string {
	const role = agent.description?.split('\n')[0]?.trim()
	return role || 'Agent'
}
