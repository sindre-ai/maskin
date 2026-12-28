import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { api } from '@/lib/api'
import type { PendingItemKind } from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

/**
 * Changes an agent asked for on a locked agent, trigger, skill, item or flow, kept until a person approves or rejects
 * them. Read only while the `item-lock` flag is on for this person: off means nothing is asked of the
 * server and nothing is drawn.
 */

/** The change waiting on one item, or null. A server read, kept live by the change_* events. */
export function usePendingChange(
	workspaceId: string,
	kind: PendingItemKind,
	id: string | undefined,
) {
	const enabled = useFeatureFlag('item-lock') && !!id
	return useQuery({
		queryKey: queryKeys.pendingItemChanges.forItem(workspaceId, kind, id ?? ''),
		queryFn: () =>
			api.pendingItemChanges.list(workspaceId, { entityType: kind, entityId: id as string }),
		select: (data) => data.items[0] ?? null,
		enabled,
	})
}

/** How many changes are waiting for one kind of item, and which items they are on, for a list. */
export function usePendingCount(workspaceId: string, kind: PendingItemKind) {
	const enabled = useFeatureFlag('item-lock')
	return useQuery({
		queryKey: queryKeys.pendingItemChanges.count(workspaceId, kind),
		queryFn: () => api.pendingItemChanges.count(workspaceId, kind),
		enabled,
	})
}

/** The cache an approval changes, per kind of item. Read when used, not on import. */
function itemQueryKey(kind: PendingItemKind, workspaceId: string) {
	if (kind === 'agent') return queryKeys.actors.all(workspaceId)
	if (kind === 'trigger') return queryKeys.triggers.all(workspaceId)
	return queryKeys.workspaceSkills.all(workspaceId)
}

/**
 * Approve or reject a waiting change. Both refresh the item itself (an approval changes it), the
 * lists, and every pending read.
 */
export function useResolvePendingChange(workspaceId: string, kind: PendingItemKind) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: ({
			id,
			decision,
		}: { id: string; decision: 'approve' | 'reject' }): Promise<{
			id: string
			status: 'approved' | 'rejected'
		}> =>
			decision === 'approve'
				? api.pendingItemChanges.approve(id, workspaceId)
				: api.pendingItemChanges.reject(id, workspaceId),
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.pendingItemChanges.all(workspaceId) })
			if (kind === 'object') {
				// An approval changes the item itself: its page, its flow page and the lists.
				queryClient.invalidateQueries({ queryKey: queryKeys.objects.all(workspaceId) })
				queryClient.invalidateQueries({ queryKey: ['objects', 'detail'] })
				queryClient.invalidateQueries({ queryKey: queryKeys.loops.all(workspaceId) })
				return
			}
			queryClient.invalidateQueries({ queryKey: itemQueryKey(kind, workspaceId) })
		},
	})
}
