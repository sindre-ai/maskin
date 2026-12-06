import type { AgentGrantAccess, DefaultAgentAccess } from '@/lib/api'
import { AGENT_ACCESS_LABELS } from '@maskin/shared'

const RANK: Record<AgentGrantAccess, number> = { none: 0, read: 1, read_write: 2 }

/** What one agent has now: its own entry, else what every agent without one gets. */
export function currentAccess(
	grants: { actorId: string; access: AgentGrantAccess }[],
	defaultAccess: DefaultAgentAccess,
	actorId: string,
): AgentGrantAccess {
	const own = grants.find((g) => g.actorId === actorId)?.access
	if (own) return own
	// A Draft default reads as the step between Read and Full; the card only sets Read, Full or none.
	return defaultAccess === 'none' ? 'none' : defaultAccess === 'read' ? 'read' : 'read_write'
}

export interface AccessChange {
	actorId: string
	from: AgentGrantAccess
	to: AgentGrantAccess
}

/** The agents whose chosen level differs from what they have now. */
export function accessChanges(
	chosen: Record<string, AgentGrantAccess>,
	current: Record<string, AgentGrantAccess>,
): AccessChange[] {
	return Object.entries(chosen)
		.filter(([id, to]) => to !== current[id])
		.map(([id, to]) => ({ actorId: id, from: current[id] ?? 'none', to }))
}

/** Only the changes that give an agent more than it has: these are shown before anything is saved. */
export function wideningChanges(changes: AccessChange[]): AccessChange[] {
	return changes.filter((c) => RANK[c.to] > RANK[c.from])
}

export function accessLabel(access: AgentGrantAccess): string {
	return AGENT_ACCESS_LABELS[access]
}

const words = (text: string) =>
	text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, ' ')
		.trim()

/**
 * Whether an agent is a likely owner for an integration: it already has its own grant on it
 * (above none), or its name, description or tags name the provider. Used to put these first and
 * keep the rest behind "Show all agents".
 */
export function fitsIntegration(
	agent: { id: string; name: string; description: string | null; tags?: string[] },
	grants: { actorId: string; access: AgentGrantAccess }[],
	names: string[],
): boolean {
	if (grants.some((g) => g.actorId === agent.id && g.access !== 'none')) return true
	const haystack = ` ${words([agent.name, agent.description ?? '', ...(agent.tags ?? [])].join(' '))} `
	return names.map(words).some((n) => n.length > 2 && haystack.includes(` ${n} `))
}
