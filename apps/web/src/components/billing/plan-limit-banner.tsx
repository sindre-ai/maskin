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
import { periodEndLabel } from '@/lib/plan-usage'
import type { PaidPlan } from '@maskin/shared'
import { AlertTriangle } from 'lucide-react'
import { type ReactNode, useRef, useState } from 'react'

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
	if (usage.plan === 'trial') {
		return {
			banner: `You have used 100% of your trial. New work waits until your trial ends${
				resets ? ` on ${resets}` : ''
			}, or you can ${topUp ? 'buy usage credits or ' : ''}choose a plan now.`,
			button: 'Choose a plan',
			notice: `Your agents are paused. Your plan is used up. Work starts again when you ${
				topUp ? 'buy usage credits or ' : ''
			}choose a plan.`,
		}
	}
	const name = PLAN_NAME[usage.plan as PaidPlan] ?? 'plan'
	return {
		banner: `You have used 100% of your ${name} plan. New work waits until ${
			resets ?? 'next month'
		}, or you can ${topUp ? 'buy usage credits or ' : ''}change plan now.`,
		button: 'Change plan',
		notice: `Your agents are paused. Your plan is used up. Work starts again on ${
			resets ?? 'the next period'
		}, or when you ${topUp ? 'buy usage credits or ' : ''}change plan.`,
	}
}

/**
 * The shared read behind the banner and the composer notice: only when the plan
 * is used up and nothing lets new work start, and not when the expired banner
 * already owns the screen (period over).
 */
function usePlanLimitPause(workspaceId: string) {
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
								Buy usage credits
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
