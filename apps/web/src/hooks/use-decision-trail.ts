import { api } from '@/lib/api'
import type { DecisionTrailExportOptions } from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import { useInfiniteQuery, useMutation } from '@tanstack/react-query'

/** The decision records of the workspace, newest first. */
export function useDecisionTrail(workspaceId: string) {
	return useInfiniteQuery({
		queryKey: queryKeys.decisionTrail.list(workspaceId),
		queryFn: ({ pageParam, signal }) =>
			api.decisionTrail.list(workspaceId, { cursor: pageParam, signal }),
		initialPageParam: null as string | null,
		getNextPageParam: (last) => last.next_cursor,
		enabled: Boolean(workspaceId),
	})
}

/** The exact text the file would hold. Makes no file. */
export function useDecisionTrailPreview(workspaceId: string) {
	return useMutation({
		mutationFn: (body: DecisionTrailExportOptions) =>
			api.decisionTrail.exportPreview(workspaceId, body),
	})
}

/** The file, asked for with the hash of the preview the person confirmed. */
export function useDecisionTrailFile(workspaceId: string) {
	return useMutation({
		mutationFn: (body: DecisionTrailExportOptions & { confirm_hash: string }) =>
			api.decisionTrail.exportFile(workspaceId, body),
	})
}
