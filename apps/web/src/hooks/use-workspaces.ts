import type { ItemTypeProposal } from '@maskin/shared'
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type MemberResponse, type UpdateWorkspaceInput, api } from '../lib/api'
import { queryKeys } from '../lib/query-keys'
import { sortByName } from '../lib/sort'

export function useWorkspaces() {
	return useQuery({
		queryKey: queryKeys.workspaces.all(),
		queryFn: () => api.workspaces.list(),
	})
}

export function useCreateWorkspace() {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (data: { name: string }) => api.workspaces.create(data),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.all() })
		},
	})
}

export function useUpdateWorkspace(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (data: UpdateWorkspaceInput) => api.workspaces.update(workspaceId, data),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.all() })
		},
	})
}

export function useCreateItemType(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (data: ItemTypeProposal) => api.workspaces.createItemType(workspaceId, data),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.all() })
		},
	})
}

const sortMembers = (members: MemberResponse[]) => sortByName(members, (m) => m.actorId)

export function useWorkspaceMembers(workspaceId: string) {
	return useQuery({
		queryKey: queryKeys.workspaces.members(workspaceId),
		queryFn: () => api.workspaces.members.list(workspaceId),
		// Pickers (driver, etc.) read members A→Z by name, not in server order.
		select: sortMembers,
	})
}

export function useAddWorkspaceMember(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (data: { actor_id: string; role?: string }) =>
			api.workspaces.members.add(workspaceId, data),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.members(workspaceId) })
		},
	})
}

export function useUpdateWorkspaceMemberRole(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: ({ actorId, role }: { actorId: string; role: string }) =>
			api.workspaces.members.updateRole(workspaceId, actorId, role),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.members(workspaceId) })
		},
	})
}

export function useRemoveWorkspaceMember(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (actorId: string) => api.workspaces.members.remove(workspaceId, actorId),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.members(workspaceId) })
		},
	})
}

/** Hands billing ownership to another human member. The workspace carries billingOwnerId, so both
 * the workspace list and the member list are refetched. */
export function useTransferBillingOwnership(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (newOwnerActorId: string) =>
			api.workspaces.transferOwnership(workspaceId, newOwnerActorId),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.all() })
			queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.members(workspaceId) })
		},
	})
}

export function useWorkspaceDeletionPreview(workspaceId: string, enabled: boolean) {
	return useQuery({
		queryKey: queryKeys.workspaces.deletionPreview(workspaceId),
		queryFn: () => api.workspaces.deletionPreview(workspaceId),
		enabled,
		// A stale "can delete" answer is worse than a refetch: the plan or ownership may have changed.
		gcTime: 0,
	})
}

/** Drops everything cached for a workspace that no longer exists, then the list so the index route
 * re-resolves which workspace (or the picker) to land on. */
export function removeDeletedWorkspaceQueries(queryClient: QueryClient, workspaceId: string) {
	queryClient.removeQueries({ queryKey: queryKeys.workspaces.detail(workspaceId) })
	queryClient.removeQueries({ queryKey: queryKeys.workspaces.deletionPreview(workspaceId) })
	queryClient.removeQueries({ queryKey: queryKeys.workspaces.all(), exact: true })
}

/** `deferCleanup` keeps the caches alive so the caller can keep showing UI on top of the page that
 * is still mounted (the "delete your account too?" prompt) and call
 * `removeDeletedWorkspaceQueries` itself when it is done. */
export function useDeleteWorkspace(workspaceId: string, options?: { deferCleanup?: boolean }) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (confirmName: string) => api.workspaces.delete(workspaceId, confirmName),
		onSuccess: () => {
			if (!options?.deferCleanup) removeDeletedWorkspaceQueries(queryClient, workspaceId)
		},
	})
}
