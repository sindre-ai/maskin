import { ApiError, type BillingUsageResponse } from '@/lib/api'
import { errorSentence } from '@/lib/error-sentence'
import { getFlag } from '@/lib/feature-flags'
import i18n from '@/lib/i18n'
import { queryClient } from '@/lib/query'
import { queryKeys } from '@/lib/query-keys'
import { isViewerRefusal } from '@/lib/workspace-role'
import type { useNavigate } from '@tanstack/react-router'
import { toast } from 'sonner'

type Navigate = ReturnType<typeof useNavigate>

// The toast names a top-up only when the flag is on and the last billing read says one can be
// bought here. Read from the cache: a stop toast must never wait on a request.
function topUpOffered(workspaceId: string): boolean {
	if (!getFlag('stop-screen-topup')) return false
	const usage = queryClient.getQueryData<BillingUsageResponse>(queryKeys.billing.usage(workspaceId))
	return usage?.credit_topup_available === true
}

function showPlanLimitToast(navigate: Navigate, workspaceId: string, isTrial: boolean): void {
	const topUp = topUpOffered(workspaceId)
	toast.error(
		isTrial
			? topUp
				? i18n.t('leftovers:mergechat.trialLimitTopUp')
				: i18n.t('agents:sessionErrors.trialLimit')
			: topUp
				? i18n.t('leftovers:mergechat.planLimitTopUp')
				: i18n.t('agents:sessionErrors.planLimit'),
		{
			action: {
				label: i18n.t('agents:sessionErrors.goToBilling'),
				onClick: () => navigate({ to: '/$workspaceId/settings/billing', params: { workspaceId } }),
			},
		},
	)
}

/**
 * Toasts a clear, actionable message when starting or restarting a session
 * fails because the workspace has used 100% of its Maskin plan (trial
 * limit, or a paid plan with no usage credits left) — without this, the
 * mutation just fails silently and the user has no idea why nothing
 * happened. Falls back to a generic error toast for anything else.
 */
export function toastSessionCreateError(
	err: unknown,
	navigate: Navigate,
	workspaceId: string,
	fallbackMessage?: string,
): void {
	if (err instanceof ApiError && err.code === 'PLAN_CAP_EXCEEDED') {
		showPlanLimitToast(navigate, workspaceId, err.planCapContext?.plan === 'trial')
		return
	}
	// The workspace is waiting for its card: nothing runs until the trial has started.
	if (err instanceof ApiError && err.code === 'TRIAL_NOT_STARTED') {
		toast.error(i18n.t('agents:sessionErrors.trialNotStarted'), {
			action: {
				label: i18n.t('agents:sessionErrors.addCard'),
				onClick: () => navigate({ to: '/start-trial/$workspaceId', params: { workspaceId } }),
			},
		})
		return
	}
	// A viewer's refused start already got the shared message from the global handler.
	if (isViewerRefusal(err)) return
	// `fallbackMessage` lets a call site keep its own more specific copy for
	// non-billing failures (e.g. the agents grid, where the card knows which
	// agent failed) without having to re-test for PLAN_CAP_EXCEEDED itself.
	if (fallbackMessage) {
		toast.error(fallbackMessage)
		return
	}
	toast.error(errorSentence(err, i18n.t('agents:sessionErrors.startFailed')))
}

/**
 * Same toast as toastSessionCreateError's plan-cap branch, for a session that
 * was killed mid-run by SessionManager's budget watchdog instead of being
 * blocked at start — without this, an interactive chat session just goes
 * quiet with no explanation. enforceRunningSessionBudget stops a session on any
 * plan at 100%, trial included, so the copy follows the plan the workspace is on.
 */
export function toastSessionBudgetStopped(
	navigate: Navigate,
	workspaceId: string,
	isTrial = false,
): void {
	showPlanLimitToast(navigate, workspaceId, isTrial)
}
