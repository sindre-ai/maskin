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
