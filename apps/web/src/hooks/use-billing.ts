import {
	type BillingBuyCreditsInput,
	type BillingCheckoutInput,
	type BillingPortalInput,
	api,
} from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import type { DailyBudget } from '@maskin/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

/**
 * Subscription state + tokens used this period for a workspace.
 *
 * Shared between the Settings → LLM subscription row and the usage-state banner
 * (Task be5d94b7) — both surface the same numbers, so they read from the same
 * hook to stay in lockstep when the webhook flips a plan or a session burns
 * tokens.
 */
export function useBillingUsage(workspaceId: string) {
	return useQuery({
		queryKey: queryKeys.billing.usage(workspaceId),
		queryFn: () => api.billing.usage(workspaceId),
		enabled: Boolean(workspaceId),
		staleTime: 10_000,
	})
}

/** This period's spend by agent, from the same session rows the plan headline sums. */
export function useBillingUsageBreakdown(workspaceId: string) {
	return useQuery({
		queryKey: queryKeys.billing.usageBreakdown(workspaceId),
		queryFn: () => api.billing.usageBreakdown(workspaceId),
		enabled: Boolean(workspaceId),
		staleTime: 10_000,
	})
}

export function useStripeCheckout(workspaceId: string) {
	return useMutation({
		mutationFn: (input: BillingCheckoutInput) => api.billing.checkout(workspaceId, input),
	})
}

export function useBuyCredits(workspaceId: string) {
	return useMutation({
		mutationFn: (input: BillingBuyCreditsInput) => api.billing.buyCredits(workspaceId, input),
	})
}

export function useBillingPortal(workspaceId: string) {
	return useMutation({
		mutationFn: (input: BillingPortalInput) => api.billing.portal(workspaceId, input),
	})
}

/** Asks the billing owner and the admins to change the plan, for a member who cannot. */
export function useAskBillingOwner(workspaceId: string) {
	return useMutation({ mutationFn: () => api.billing.askOwner(workspaceId) })
}

export function useBillingCancel(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: () => api.billing.cancel(workspaceId),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: queryKeys.billing.usage(workspaceId) }),
	})
}

/** The workspace daily target (null when off) and whether the dollar unit may be used. */
export function useDailyBudget(workspaceId: string) {
	return useQuery({
		queryKey: queryKeys.billing.dailyBudget(workspaceId),
		queryFn: () => api.billing.dailyBudget(workspaceId),
		enabled: Boolean(workspaceId),
		staleTime: 10_000,
	})
}

export function useSetDailyBudget(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (dailyBudget: DailyBudget | null) =>
			api.billing.setDailyBudget(workspaceId, dailyBudget),
		onSuccess: (data) => queryClient.setQueryData(queryKeys.billing.dailyBudget(workspaceId), data),
	})
}
