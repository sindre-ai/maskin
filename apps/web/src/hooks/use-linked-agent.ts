import { useActorRecheck, useActors } from '@/hooks/use-actors'
import { useWorkspaceSessions } from '@/hooks/use-sessions'
import { deriveAgentDisplay, isRunning } from '@/lib/agent-status'
import type { ActorListItem } from '@/lib/api'
import i18n from '@/lib/i18n'

/**
 * What the app knows of a linked agent, read from the workspace's actor list and the sessions list
 * the sidebar uses (the 100 newest), so a link costs no request of its own. `loading` until both
 * are in, `gone` when the actor is not on the list even after the list was read once more (an agent
 * made seconds ago is not in the cached list yet), `person` when the address points at a human
 * (that stays a plain link). A connected tool is a system actor: it is never working.
 *
 * `currentItemId` (the item the running session was started for) and `lastActive` (when its newest
 * session last moved) are for the fuller card; they come from the same sessions list, so an agent
 * with no session among the 100 newest has no `lastActive`.
 */
export function useLinkedAgent(workspaceId: string, agentId: string) {
	const { data: actors } = useActors(workspaceId, { enabled: true })
	const { data: sessions, isLoading } = useWorkspaceSessions(workspaceId)
	const actor: ActorListItem | undefined = actors?.find((a) => a.id === agentId)
	const { checking } = useActorRecheck(workspaceId, agentId, !!actors && !actor)
	if (!actors || isLoading || checking) return { state: 'loading' as const }
	if (!actor) return { state: 'gone' as const }
	if (actor.type === 'human') return { state: 'person' as const }
	const own = (sessions ?? []).filter((s) => s.actorId === agentId)
	const live = actor.isSystem ? undefined : own.find((s) => isRunning(s.status))
	const moved = (s: (typeof own)[number]) => s.updatedAt ?? s.startedAt ?? s.createdAt
	const newest = own.map(moved).filter((t): t is string => !!t)
	return {
		state: 'known' as const,
		actor,
		working: !!live,
		// Sessions waiting for a slot: queued, pending or starting.
		waiting: actor.isSystem
			? 0
			: own.filter((s) => deriveAgentDisplay(s.status) === 'queued').length,
		currentItemId: live?.initiatedFromObjectId ?? null,
		lastActive: newest.sort().at(-1) ?? null,
	}
}

export const agentName = (actor: ActorListItem) =>
	actor.name?.trim() || i18n.t('chats:linkedObjectReference.untitledAgent')

/** A linked agent that is on the workspace's list. */
export type KnownLinkedAgent = Extract<ReturnType<typeof useLinkedAgent>, { state: 'known' }>
