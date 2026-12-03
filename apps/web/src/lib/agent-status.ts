import { type SessionStatsRow, WORKING_STEP_WINDOW_MS } from '@maskin/shared'

export type AgentStatus = 'working' | 'idle' | 'failed'

interface SessionLike {
	actorId: string
	status: string
	createdAt: string | null
}

export const ACTIVE_STATUSES = new Set(['running', 'starting', 'pending'])

/** Sessions that are executing right now, not waiting to start. */
export const RUNNING_STATUSES: ReadonlySet<string> = new Set(['running'])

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
	statuses: ReadonlySet<string> = ACTIVE_STATUSES,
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

	const hasActive = sessions.some((s) => ACTIVE_STATUSES.has(s.status))
	if (hasActive) return 'working'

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

	const active = sessions.find((s) => ACTIVE_STATUSES.has(s.status))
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
		if (ACTIVE_STATUSES.has(s.status)) stats.active++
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
