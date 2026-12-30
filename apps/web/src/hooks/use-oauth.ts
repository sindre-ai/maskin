import type { OauthAuthorizeParams } from '@maskin/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../lib/api'
import { queryKeys } from '../lib/query-keys'

/** The person's live Claude and ChatGPT connections across their workspaces. Listing is never behind the flag. */
export function useOauthGrants() {
	return useQuery({
		queryKey: queryKeys.oauthGrants.all(),
		queryFn: () => api.oauth.listGrants(),
		retry: false,
	})
}

export function useDisconnectGrant(appName = 'Claude') {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (grantId: string) => api.oauth.revokeGrant(grantId),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.oauthGrants.all() })
			toast.success(`${appName} disconnected`)
		},
	})
}

/**
 * The consent page's check of the authorize request. Every call counts in the funnel, so it
 * never retries or refetches on its own: "Try again" is the person's own refetch.
 */
export function useOauthPreview(params: OauthAuthorizeParams, enabled = true) {
	return useQuery({
		queryKey: ['oauthPreview', params],
		queryFn: () => api.oauth.preview(params),
		enabled,
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: 0,
	})
}

/**
 * Spends the emailed link's token once, after the person confirms on the page. Opening the link
 * alone makes nothing, because mail scanners open links. Never retries: the token is the person's
 * proof, and a repeat only returns the workspace that already exists.
 */
export function useOutsiderVerify(token: string | null, confirmed: boolean) {
	return useQuery({
		queryKey: ['oauthOutsiderVerify', token],
		queryFn: () => api.oauth.outsiderVerify(token as string),
		enabled: token !== null && confirmed,
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: 0,
	})
}
