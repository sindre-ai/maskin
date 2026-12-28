import { RUNNING_STATUSES, isRunning } from '@/lib/agent-status'
import type { SessionResponse } from '@/lib/api'
import type { SessionActiveRow } from '@maskin/shared'

/** The tabs of the agent page, in the order they are drawn. `overview` is the simpler page's first tab. */
export const AGENT_TABS = [
	'overview',
	'setup',
	'triggers',
	'items',
	'sessions',
	'computer',
] as const
export type AgentTab = (typeof AGENT_TABS)[number]

/** The tab the page opens on; an unknown or retired `?tab=` lands here. */
export const DEFAULT_AGENT_TAB: AgentTab = 'setup'

/** The tab the simpler agent page opens on. */
export const SIMPLER_DEFAULT_AGENT_TAB: AgentTab = 'overview'

/**
 * The tab a page really shows for a `?tab=` value. The simpler page has no Sessions tab (it is
 * folded into Overview) and opens on Overview; the current page has no Overview and opens on Setup.
 */
export function resolveAgentTab(tab: AgentTab | undefined, simpler: boolean): AgentTab {
	if (simpler) return !tab || tab === 'sessions' ? SIMPLER_DEFAULT_AGENT_TAB : tab
	return !tab || tab === 'overview' ? DEFAULT_AGENT_TAB : tab
}

/** Reads the `tab` search param: anything that is not a known tab is left for the default. */
export function parseAgentTab(value: unknown): AgentTab | undefined {
	return typeof value === 'string' && (AGENT_TABS as readonly string[]).includes(value)
		? (value as AgentTab)
		: undefined
}

const FAILED_STATUSES = new Set(['failed', 'timeout'])

type SessionLike = Pick<SessionResponse, 'id' | 'status' | 'createdAt'>

const byNewest = (a: SessionLike, b: SessionLike) =>
	new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime()

export type AgentFocus<T extends SessionLike> =
	| { kind: 'working'; session: T }
	| { kind: 'failed'; session: T }
	| null

/**
 * What the top of the page should call attention to. A run that is live wins (the
 * Working-now card); otherwise the newest run decides: if it failed, the page says so
 * with Retry and See log. An older failure behind a newer success is history, not news.
 */
export function deriveAgentFocus<T extends SessionLike>(sessions: T[]): AgentFocus<T> {
	const newestFirst = [...sessions].sort(byNewest)
	const live = newestFirst.find((s) => isRunning(s.status))
	if (live) return { kind: 'working', session: live }
	const latest = newestFirst[0]
	if (latest && FAILED_STATUSES.has(latest.status)) return { kind: 'failed', session: latest }
	return null
}

/** Active and waiting for a runner or a slot: the rows of the Queued list. */
const QUEUED_STATUSES: ReadonlySet<string> = new Set(['pending', 'queued', 'starting'])

export interface AgentWorkload {
	/** Runs executing now, newest first. */
	running: SessionActiveRow[]
	/** Runs waiting for a slot, oldest first: the order they will start in. */
	queued: SessionActiveRow[]
}

/**
 * One agent's share of the workspace's active sessions (GET /sessions/active, newest first).
 * Read from that request and never from the history list, so a long queue is not cut off.
 */
export function deriveAgentWorkload(
	active: SessionActiveRow[] | undefined,
	agentId: string,
): AgentWorkload {
	const mine = (active ?? []).filter((s) => s.actorId === agentId)
	return {
		running: mine.filter((s) => RUNNING_STATUSES.has(s.status)),
		queued: mine.filter((s) => QUEUED_STATUSES.has(s.status)).reverse(),
	}
}

/** The line under the Now block's title: "Running for 14m · last step 40s ago". */
export function describeStepAge(
	lastStepAt: string | null | undefined,
	now = Date.now(),
): string | null {
	if (!lastStepAt) return null
	const at = new Date(lastStepAt).getTime()
	if (!Number.isFinite(at)) return null
	const seconds = Math.max(0, Math.round((now - at) / 1000))
	if (seconds < 60) return `${seconds}s ago`
	const minutes = Math.floor(seconds / 60)
	if (minutes < 60) return `${minutes}m ago`
	return `${Math.floor(minutes / 60)}h ago`
}

/** "3 queued", or "Nothing queued". */
export function describeQueue(count: number): string {
	return count > 0 ? `${count} queued` : 'Nothing queued'
}

/** The muted line under the agent's name: "7 skills · 8 tools · Prompt". Numbers wait for their data. */
export function describeSetupLine(counts: { skills?: number; tools?: number }): {
	skills: string
	tools: string
	prompt: string
} {
	const part = (n: number | undefined, one: string, many: string) =>
		n === undefined ? many[0].toUpperCase() + many.slice(1) : `${n} ${n === 1 ? one : many}`
	return {
		skills: part(counts.skills, 'skill', 'skills'),
		tools: part(counts.tools, 'tool', 'tools'),
		prompt: 'Prompt',
	}
}
