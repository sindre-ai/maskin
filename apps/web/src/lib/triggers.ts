/**
 * An event belongs in a trigger's CHANGES transcript only if it records a
 * change *to* the trigger. `POST /api/triggers` writes a `created` event of
 * its own, so every trigger has one from birth — counting it would make the
 * transcript non-empty before anyone has changed anything.
 */
export function isTriggerChange(
	event: { entityId: string; action: string },
	triggerId: string,
): boolean {
	return event.entityId === triggerId && event.action !== 'created'
}

type Sortable = { id: string; name: string; enabled: boolean }

/** Enabled triggers first, then A to Z by name (case-insensitive, numeric-aware). */
const byEnabledThenName = (a: Sortable, b: Sortable) =>
	Number(b.enabled) - Number(a.enabled) ||
	a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) ||
	a.id.localeCompare(b.id)

export type TriggerStatusFilter = 'all' | 'enabled' | 'disabled'

/** Keeps the triggers matching the status chip and every typed word (name or agent). */
export function filterTriggers<T extends Sortable>(
	triggers: readonly T[],
	{
		status,
		query,
		agentName,
	}: { status: TriggerStatusFilter; query: string; agentName: (trigger: T) => string },
): T[] {
	const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
	return triggers.filter((t) => {
		if (status === 'enabled' && !t.enabled) return false
		if (status === 'disabled' && t.enabled) return false
		if (words.length === 0) return true
		const haystack = `${t.name} ${agentName(t)}`.toLowerCase()
		return words.every((w) => haystack.includes(w))
	})
}

/**
 * Splits triggers into the ones a flow names (`LoopSummary.triggerIds` is the
 * canonical membership) and the ones that run on their own. Each side is sorted
 * enabled first, then A to Z by name.
 */
export function splitTriggersByFlow<T extends Sortable>(
	triggers: readonly T[],
	loops: readonly { triggerIds: readonly string[] }[],
): { inFlows: T[]; standalone: T[] } {
	const tied = new Set(loops.flatMap((l) => l.triggerIds))
	const sorted = [...triggers].sort(byEnabledThenName)
	return {
		inFlows: sorted.filter((t) => tied.has(t.id)),
		standalone: sorted.filter((t) => !tied.has(t.id)),
	}
}
