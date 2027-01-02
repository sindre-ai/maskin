import {
	type AgentLimitsBody,
	type MandateRehearsalVerdictBody,
	type MandateRowBody,
	api,
} from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

/** Everything the one autonomy page shows, read once. */
export function useMandatesOverview(workspaceId: string) {
	return useQuery({
		queryKey: queryKeys.mandates.overview(workspaceId),
		queryFn: () => api.mandates.overview(workspaceId),
		enabled: Boolean(workspaceId),
	})
}

/** Set or replace one exception row. */
export function useSaveMandateRow(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (body: MandateRowBody) => api.mandates.saveRow(workspaceId, body),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.mandates.overview(workspaceId) })
		},
	})
}

/** Revoke one exception row. */
export function useRevokeMandateRow(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (id: string) => api.mandates.revokeRow(workspaceId, id),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.mandates.overview(workspaceId) })
		},
	})
}

/** The owner's one tap on a rehearsed run: good, edit or reject. Invalidates the page after. */
export function useRehearsalVerdict(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (body: MandateRehearsalVerdictBody) =>
			api.mandates.rehearsalVerdict(workspaceId, body),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.mandates.overview(workspaceId) })
		},
	})
}

/**
 * The read-only replay before an edit is saved: the last 30 decisions of the kind against the
 * edited row. Runs only while `body` is non-null, which is the owner's edit.
 */
export function useMandatePreview(workspaceId: string, body: MandateRowBody | null) {
	return useQuery({
		queryKey: queryKeys.mandates.preview(workspaceId, body),
		queryFn: () => api.mandates.replayPreview(workspaceId, body as MandateRowBody),
		enabled: Boolean(workspaceId && body),
		staleTime: 0,
	})
}

/** Everything the one access page shows, read once. */
export function useGrantsPage(workspaceId: string) {
	return useQuery({
		queryKey: queryKeys.mandates.grantsPage(workspaceId),
		queryFn: () => api.mandates.grantsPage(workspaceId),
		enabled: Boolean(workspaceId),
	})
}

/** The held actions: waiting in their window, then settled in the last 7 days. */
export function useHeldActions(workspaceId: string) {
	return useQuery({
		queryKey: queryKeys.mandates.heldActions(workspaceId),
		queryFn: () => api.mandates.heldActions(workspaceId),
		enabled: Boolean(workspaceId),
		// A waiting action turns into a sent one by the clock, so look again while the page is open.
		refetchInterval: 30_000,
	})
}

/** Cancel a waiting action, or mark a sent one wrong. Refreshes the list and the page after. */
export function useHeldActionTap(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: ({ id, tap }: { id: string; tap: 'cancel' | 'mark_wrong' }) =>
			tap === 'cancel'
				? api.mandates.cancelHeldAction(workspaceId, id)
				: api.mandates.markHeldActionWrong(workspaceId, id),
		onSettled: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.mandates.heldActions(workspaceId) })
			void queryClient.invalidateQueries({ queryKey: queryKeys.mandates.grantsPage(workspaceId) })
		},
	})
}

/** The Who may sheet for one thing. Runs only while a thing is open. */
export function useWhoMay(workspaceId: string, thingId: string | null) {
	return useQuery({
		queryKey: queryKeys.mandates.whoMay(workspaceId, thingId ?? ''),
		queryFn: () => api.mandates.whoMay(workspaceId, thingId as string),
		enabled: Boolean(workspaceId && thingId),
		staleTime: 0,
	})
}

/** The protection switches and their last-30-day counts. Only a person who is admin or owner may read them. */
export function useProtections(workspaceId: string, enabled: boolean) {
	return useQuery({
		queryKey: queryKeys.mandates.protections(workspaceId),
		queryFn: () => api.mandates.protections(workspaceId),
		enabled: Boolean(workspaceId) && enabled,
	})
}

/** What one agent did today against its caps and what waits to go out. */
export function useActivityToday(workspaceId: string, agentId: string) {
	return useQuery({
		queryKey: queryKeys.mandates.activityToday(workspaceId, agentId),
		queryFn: () => api.mandates.activityToday(workspaceId, agentId),
		enabled: Boolean(workspaceId && agentId),
		// A waiting call goes out by the clock, so look again while the page is open.
		refetchInterval: 30_000,
	})
}

/** A person picks the limits of one agent. The answer is the refreshed Activity today. */
export function useSetAgentLimits(workspaceId: string, agentId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (body: AgentLimitsBody) => api.mandates.setAgentLimits(workspaceId, agentId, body),
		onSuccess: (data) => {
			queryClient.setQueryData(queryKeys.mandates.activityToday(workspaceId, agentId), data)
		},
	})
}

/** Cancel a call that waits, from an agent's Activity today. Refreshes the list. */
export function useCancelWaitingCall(workspaceId: string, agentId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (id: string) => api.mandates.cancelHeldAction(workspaceId, id),
		onSettled: () => {
			void queryClient.invalidateQueries({
				queryKey: queryKeys.mandates.activityToday(workspaceId, agentId),
			})
			void queryClient.invalidateQueries({ queryKey: queryKeys.mandates.heldActions(workspaceId) })
		},
	})
}
