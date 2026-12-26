import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type CreateInviteInput, type CreateResultInviteInput, api } from '../lib/api'
import { queryKeys } from '../lib/query-keys'

// The invite dialog and pending rows render their own errors (409, 429, seat cap
// inline; resend/revoke failures in place), so the global error toast stays quiet.
const OWNS_ERRORS = { handlesOwnErrors: true }

export function useWorkspaceInvites(workspaceId: string) {
	return useQuery({
		queryKey: queryKeys.invites.list(workspaceId),
		queryFn: () => api.invites.list(workspaceId),
	})
}

export function useCreateInvite(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		meta: OWNS_ERRORS,
		mutationFn: (data: Omit<CreateInviteInput, 'workspaceId'>) =>
			api.invites.create({ ...data, workspaceId }),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.invites.list(workspaceId) })
		},
	})
}

/** Send this to a colleague: a viewer invite that names the chat holding the result. */
export function useCreateResultInvite(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		meta: OWNS_ERRORS,
		mutationFn: (data: Omit<CreateResultInviteInput, 'workspaceId'>) =>
			api.invites.createFromResult({ ...data, workspaceId }),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.invites.list(workspaceId) })
		},
	})
}

export function useResendInvite(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		meta: OWNS_ERRORS,
		mutationFn: (inviteId: string) => api.invites.resend(inviteId),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.invites.list(workspaceId) })
		},
	})
}

export function useRevokeInvite(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		meta: OWNS_ERRORS,
		mutationFn: (inviteId: string) => api.invites.revoke(inviteId),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.invites.list(workspaceId) })
		},
	})
}
