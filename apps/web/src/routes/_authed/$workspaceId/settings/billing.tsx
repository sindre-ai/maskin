import { usePlanPercentEnabled } from '@/components/billing/plan-percent-context'
import { BillingSection } from '@/components/settings/billing-section'
import {
	BillingUsageDetails,
	BillingUsageSummary,
	billingPeriodLabel,
	useWorkspaceModelUsage,
} from '@/components/settings/billing-usage'
import { DailyBudgetSection } from '@/components/settings/daily-budget-section'
import { SettingsPageTitle } from '@/components/settings/settings-page-title'
import { RouteError } from '@/components/shared/route-error'
import { usePlanUsage } from '@/hooks/use-plan-usage'
import { planPeriodLabel } from '@/lib/plan-usage'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

export const Route = createFileRoute('/_authed/$workspaceId/settings/billing')({
	component: BillingPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

/**
 * Settings → Billing.
 *
 * Plan, credits and cancellation come from `BillingSection`, which is the one
 * component wired to the plans/credits/hard-cap API (`/api/billing/*`). The
 * per-agent cost breakdown below it is derived from session usage
 * (`/api/sessions/usage`), a different source — it answers "where did the money
 * go", which the plan card deliberately doesn't.
 *
 * The Daily budget setting sits directly under the usage banner.
 */
function BillingPage() {
	const { t } = useTranslation('area')
	const { workspace, workspaceId } = useWorkspace()
	const usage = useWorkspaceModelUsage(workspaceId)
	// The percent view counts from the billing period start, not the calendar month.
	const percentOn = usePlanPercentEnabled()
	const { usage: billing, isPending: billingPending } = usePlanUsage(workspaceId)
	const subtitle = percentOn
		? billingPending
			? undefined
			: (planPeriodLabel(billing) ?? undefined)
		: usage.isLoading
			? undefined
			: billingPeriodLabel(usage)
	// The API only lets human owners and admins write the target.
	const canEdit = workspace.role === 'owner' || workspace.role === 'admin'

	return (
		<div className="flex max-w-[940px] flex-col gap-6">
			<SettingsPageTitle title={t('billing.page.title')} subtitle={subtitle} />
			<div className="-mt-1 px-2">
				<BillingUsageSummary usage={usage} workspaceId={workspaceId} />
			</div>
			<BillingSection
				workspaceId={workspaceId}
				enterprise={Boolean(workspace.enterprise)}
				afterBanner={<DailyBudgetSection workspaceId={workspaceId} canEdit={canEdit} />}
			/>
			<BillingUsageDetails usage={usage} workspaceId={workspaceId} />
		</div>
	)
}
