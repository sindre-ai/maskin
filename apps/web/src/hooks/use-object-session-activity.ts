import { api } from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import { useQuery } from '@tanstack/react-query'

const SESSION_ACTIVITY_STALE_MS = 30_000

/**
 * Sessions started for an object and how each ended, for the structured timeline rows. One
 * request for the whole timeline, never one per row. Pass `enabled: false` while the work-state
 * flag is off, so the old timeline makes no extra request.
 */
export function useObjectSessionActivity(
	workspaceId: string,
	id: string,
	{ enabled = true }: { enabled?: boolean } = {},
) {
	return useQuery({
		queryKey: queryKeys.objects.sessionActivity(id),
		queryFn: () => api.objects.sessionActivity(id, workspaceId),
		enabled: enabled && !!id && !!workspaceId,
		staleTime: SESSION_ACTIVITY_STALE_MS,
	})
}
