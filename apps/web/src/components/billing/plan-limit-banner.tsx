import { AskBillingOwnerButton } from '@/components/billing/ask-billing-owner-button'
import { PLAN_NAME } from '@/components/billing/plan-picker'
import { PlanExpiredDialog } from '@/components/billing/trial-expired-banner'
import { BuyCreditsDialog } from '@/components/settings/buy-credits-dialog'
import { Button } from '@/components/ui/button'
import { useBillingUsage } from '@/hooks/use-billing'
import { useHeightVar } from '@/hooks/use-height-var'
import { usePlanUsage } from '@/hooks/use-plan-usage'
import { useTopUpOffer } from '@/hooks/use-topup-offer'
import type { BillingUsageResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import i18n from '@/lib/i18n'
import { periodEndLabel } from '@/lib/plan-usage'
import type { PaidPlan } from '@maskin/shared'
import { AlertTriangle } from 'lucide-react'
import { type ReactNode, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

/**
 * What the 100% screens say, for the plan in front of them. A trial waits until
 * the trial ends; a paid plan waits until the month rolls over. Both can be
 * ended by picking a plan now, or by buying usage credits when `topUp` is set
 * (no price or rate in the words: the rate is not set yet). Words are the design spec's.
 */
export function planLimitCopy(
	usage: Pick<BillingUsageResponse, 'plan' | 'period_resets_in_ms'>,
	topUp = false,
): {
	banner: string
	button: string
	notice: string
} {
	const resets = periodEndLabel(usage.period_resets_in_ms)
	const credits = topUp ? i18n.t('area:billing.limit.credits') : ''
	if (usage.plan === 'trial') {
		return {
			banner: resets
				? i18n.t('area:billing.limit.trialBannerOn', { date: resets, credits })
				: i18n.t('area:billing.limit.trialBanner', { credits }),
			button: i18n.t('area:billing.action.choosePlan'),
			notice: i18n.t('area:billing.limit.trialNotice', { credits }),
		}
	}
	const name = PLAN_NAME[usage.plan as PaidPlan] ?? i18n.t('area:billing.plan.fallbackName')
	return {
		banner: resets
			? i18n.t('area:billing.limit.paidBannerOn', { plan: name, date: resets, credits })
			: i18n.t('area:billing.limit.paidBanner', { plan: name, credits }),
		button: i18n.t('area:billing.action.changePlan'),
		notice: resets
			? i18n.t('area:billing.limit.paidNoticeOn', { date: resets, credits })
			: i18n.t('area:billing.limit.paidNotice', { credits }),
	}
}

/**
 * The shared read behind the banner and the composer notice: only when the plan
 * is used up and nothing lets new work start, and not when the expired banner
 * already owns the screen (period over).
 */
function usePlanLimitPause(workspaceId: string) {
	// Subscribes to the language, so the copy below is written again when it changes.
	useTranslation('area')
	const { data: usage } = useBillingUsage(workspaceId)
	const { state } = usePlanUsage(workspaceId)
	const topUp = useTopUpOffer(usage)
	if (!usage || !state?.paused) return null
	if (usage.period_resets_in_ms === 0) return null
	return { usage, copy: planLimitCopy(usage, topUp), topUp }
}

/**
 * The notice row. It reports its height (--app-banner-h on the shell) so the floating top bar,
 * which lays over the page, starts below it instead of on top of it. Same as the expired banner.
 */
function PlanLimitBar({ children }: { children: ReactNode }) {
	const ref = useRef<HTMLOutputElement>(null)
	useHeightVar(ref, '--app-banner-h')
	return (
		<output
			ref={ref}
			className="relative z-20 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-warning/30 bg-warning/10 px-4 py-2.5"
		>
			{children}
		</output>
	)
}

/** Banner under the header at 100%, with a way to the plan picker and, when offered, to a top-up. */
export function PlanLimitBanner({ workspaceId }: { workspaceId: string }) {
	const { t } = useTranslation('area')
	const pause = usePlanLimitPause(workspaceId)
	const [open, setOpen] = useState(false)
	const [buyOpen, setBuyOpen] = useState(false)

	if (!pause) return null
	return (
		<>
			<PlanLimitBar>
				<div className="flex min-w-0 items-center gap-2 text-sm font-semibold text-warning">
					<AlertTriangle size={14} className="shrink-0" />
					<span>{pause.copy.banner}</span>
				</div>
				{pause.usage.ask_owner ? (
					<AskBillingOwnerButton
						workspaceId={workspaceId}
						ownerName={pause.usage.ask_owner.owner_name}
					/>
				) : (
					<div className="flex shrink-0 flex-wrap items-center gap-2">
						{pause.topUp && (
							<Button size="sm" onClick={() => setBuyOpen(true)}>
								{t('billing.usage.buyCredits')}
							</Button>
						)}
						<Button size="sm" variant="outline" onClick={() => setOpen(true)}>
							{pause.copy.button}
						</Button>
					</div>
				)}
			</PlanLimitBar>
			{pause.topUp && (
				<BuyCreditsDialog workspaceId={workspaceId} open={buyOpen} onOpenChange={setBuyOpen} />
			)}
			<PlanExpiredDialog
				workspaceId={workspaceId}
				plan={pause.usage.plan}
				open={open}
				onOpenChange={setOpen}
				reason="limit"
			/>
		</>
	)
}

/**
 * Wraps the chat composer. At 100% it puts the "agents are paused" notice above
 * the composer and dims it. The composer stays usable on purpose: a message sent
 * while paused is refused by the server with the same words, and a plan change
 * lifts the pause without a reload.
 */
export function PlanLimitComposerGate({
	workspaceId,
	enabled,
	children,
}: {
	workspaceId: string
	enabled: boolean
	children: ReactNode
}) {
	const state = usePlanLimitPause(workspaceId)
	const pause = enabled ? state : null
	const paused = pause !== null
	return (
		<>
			{pause && (
				<p
					role="alert"
					className="mb-2 rounded-lg border border-ask-border bg-ask-surface px-3.5 py-2.5 text-sm text-foreground"
				>
					{pause.copy.notice}
				</p>
			)}
			<div className={cn(paused && 'opacity-60')}>{children}</div>
		</>
	)
}
