import { api } from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'

/** Recent gate decisions, newest first. nobodyWatching keeps routine, agent and unknown runs. */
export function useGateRecords(workspaceId: string, nobodyWatching: boolean) {
	return useInfiniteQuery({
		queryKey: queryKeys.gateRecords.list(workspaceId, nobodyWatching),
		queryFn: ({ pageParam, signal }) =>
			api.gateRecords.list(workspaceId, { nobodyWatching, cursor: pageParam, signal }),
		initialPageParam: null as number | null,
		getNextPageParam: (last) => last.next_cursor,
		enabled: Boolean(workspaceId),
	})
}

/** The chain behind one object or session. */
export function useGateWhy(workspaceId: string, entityId: string) {
	return useQuery({
		queryKey: queryKeys.gateRecords.why(workspaceId, entityId),
		queryFn: () => api.gateRecords.why(workspaceId, entityId),
		enabled: Boolean(workspaceId && entityId),
	})
}

/** One Replay. Reads only. It runs when `enabled` turns on, which is the person's tap. */
export function useGateReplay(workspaceId: string, eventId: number, enabled: boolean) {
	return useQuery({
		queryKey: queryKeys.gateRecords.replay(workspaceId, eventId),
		queryFn: () => api.gateRecords.replay(workspaceId, eventId),
		enabled: enabled && Boolean(workspaceId),
		staleTime: 0,
	})
}
