import { AskBillingOwnerButton } from '@/components/billing/ask-billing-owner-button'
import { PLAN_NAME, PlanPicker, type SellablePlan } from '@/components/billing/plan-picker'
import { BuyCreditsDialog } from '@/components/settings/buy-credits-dialog'
import { Button } from '@/components/ui/button'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import { useBillingCancel, useBillingUsage, useStripeCheckout } from '@/hooks/use-billing'
import { useHeightVar } from '@/hooks/use-height-var'
import { useTopUpOffer } from '@/hooks/use-topup-offer'
import { trackCreditLowShown, trackUpgradeClicked } from '@/lib/analytics'
import type { BillingPlan } from '@/lib/api'
import { PAID_PLANS, type PaidPlan } from '@maskin/shared'
import { Link } from '@tanstack/react-router'
import { AlertTriangle } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

const EXPIRED_PLANS = new Set<BillingPlan>(['trial', ...PAID_PLANS])

function planName(plan: BillingPlan): string {
	return PLAN_NAME[plan as PaidPlan] ?? plan
}

function bannerText(plan: BillingPlan): string {
	if (plan === 'trial') return "Your trial has expired. Upgrade to keep using Maskin's hosted LLM."
	return `Your ${planName(plan)} plan period has ended. Renew to continue.`
}

/** Why the plan picker was opened: the period ended, or the plan is used up (100%). */
export type PlanDialogReason = 'expired' | 'limit'

function dialogTitle(plan: BillingPlan, reason: PlanDialogReason): string {
	if (reason === 'limit') return plan === 'trial' ? 'Choose a plan' : 'Change plan'
	if (plan === 'trial') return 'Your trial has expired'
	return `Your ${planName(plan)} plan period has ended`
}

export function TrialExpiredBanner({ workspaceId }: { workspaceId: string }) {
	const { data: usage } = useBillingUsage(workspaceId)
	const [expiredPlan, setExpiredPlan] = useState<BillingPlan | null>(null)
	const [dialogOpen, setDialogOpen] = useState(false)

	useEffect(() => {
		if (!usage) return
		if (!EXPIRED_PLANS.has(usage.plan)) {
			setExpiredPlan(null)
			return
		}
		if (usage.period_resets_in_ms === 0) {
			// For paid plans, suppress the banner while the subscription
			// is still marked active. After checkout, Stripe webhooks can take several
			// seconds to update period_end — showing "period ended" during this window
			// is a false positive. Trial users always have status='active' locally, so
			// we can't use status to distinguish trial expiry; check plan instead.
			if (usage.plan !== 'trial' && usage.status === 'active') return
			// An ended trial with paid credits keeps running on them, so it is not
			// expired until the balance is spent (the same rule the session gate uses).
			if (usage.plan === 'trial' && usage.credit_balance_cents > 0) return
			setExpiredPlan(usage.plan)
		} else {
			// Period has a future reset — clear any stale banner so it dismisses
			// once Stripe webhooks update period_end, without requiring a page refresh.
			setExpiredPlan(null)
		}
	}, [usage])

	useEffect(() => {
		if (expiredPlan) trackCreditLowShown({ placement: 'banner', plan: expiredPlan })
	}, [expiredPlan])

	if (!expiredPlan) return null

	return (
		<>
			<ExpiredBar>
				<div className="flex min-w-0 items-center gap-2 text-sm font-semibold text-warning">
					<AlertTriangle size={14} className="shrink-0" />
					<span>{bannerText(expiredPlan)}</span>
				</div>
				{usage?.ask_owner ? (
					<AskBillingOwnerButton workspaceId={workspaceId} ownerName={usage.ask_owner.owner_name} />
				) : (
					<Button
						size="sm"
						variant="outline"
						onClick={() => setDialogOpen(true)}
						className="shrink-0"
					>
						Check billing
					</Button>
				)}
			</ExpiredBar>
			<PlanExpiredDialog
				workspaceId={workspaceId}
				plan={expiredPlan}
				open={dialogOpen}
				onOpenChange={setDialogOpen}
			/>
		</>
	)
}

/**
 * The notice row. It reports its height (`--app-banner-h` on the shell) so the floating top bar,
 * which lays over the page, starts below it instead of on top of it.
 */
function ExpiredBar({ children }: { children: React.ReactNode }) {
	const ref = useRef<HTMLDivElement>(null)
	useHeightVar(ref, '--app-banner-h')
	return (
		<div
			ref={ref}
			className="relative z-20 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-warning/30 bg-warning/10 px-4 py-2.5"
		>
			{children}
		</div>
	)
}

export function PlanExpiredDialog({
	workspaceId,
	plan,
	open,
	onOpenChange,
	reason = 'expired',
}: {
	workspaceId: string
	plan: BillingPlan
	open: boolean
	onOpenChange: (open: boolean) => void
	reason?: PlanDialogReason
}) {
	const checkout = useStripeCheckout(workspaceId)
	const cancel = useBillingCancel(workspaceId)
	const { data: usage } = useBillingUsage(workspaceId)
	const [buyOpen, setBuyOpen] = useState(false)
	// A top-up lifts both stops that a trial can hit: the 100% pause and the ended trial. A paid
	// plan whose period ended is past due or cancelled, where a balance is not spent, so it is not
	// offered there.
	const topUp = useTopUpOffer(usage) && (reason === 'limit' || plan === 'trial')

	const handleUpgrade = (target: SellablePlan) => {
		trackUpgradeClicked({ source: 'expired_dialog', target_plan: target, current_plan: plan })
		const base = window.location.href.split('?')[0]
		checkout.mutate(
			{
				plan: target,
				success_url: `${base}?billing=success`,
				cancel_url: `${base}?billing=cancel`,
			},
			{
				onSuccess: ({ url }) => {
					window.location.href = url
				},
			},
		)
	}

	const handleDowngrade = () => {
		cancel.mutate(undefined, { onSuccess: () => onOpenChange(false) })
	}

	const isPending = checkout.isPending || cancel.isPending

	return (
		<>
			<Dialog open={open} onOpenChange={onOpenChange}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{dialogTitle(plan, reason)}</DialogTitle>
						<DialogDescription>
							{reason === 'limit'
								? `Your plan is used up. ${
										topUp ? 'Buy usage credits or pick a plan' : 'Pick a plan'
									} to start work again.`
								: plan === 'trial'
									? `${
											topUp ? 'Buy usage credits or choose a plan' : 'Choose a plan'
										} to keep using Maskin's hosted LLM.`
									: "Choose a plan to keep using Maskin's hosted LLM, or downgrade to Free and connect your own."}
						</DialogDescription>
					</DialogHeader>

					{topUp && (
						<Button
							className="w-full justify-center"
							onClick={() => {
								onOpenChange(false)
								setBuyOpen(true)
							}}
							disabled={isPending}
						>
							Buy usage credits
						</Button>
					)}

					<PlanPicker current={plan} pending={isPending} onContinue={handleUpgrade} />

					{/* Trial IS the free tier — there is no subscription to cancel and
				    nothing to downgrade to, so the action is hidden rather than
				    offered as a no-op. */}
					{plan !== 'trial' && reason === 'expired' && (
						<Button
							className="w-full justify-start"
							variant="ghost"
							onClick={handleDowngrade}
							disabled={isPending}
						>
							{cancel.isPending ? 'Downgrading…' : 'Downgrade to Free'}
						</Button>
					)}

					{(checkout.isError || cancel.isError) && (
						<p className="text-xs text-error">
							{checkout.error?.message ?? cancel.error?.message ?? 'Something went wrong.'}
						</p>
					)}

					<DialogFooter className="sm:justify-start">
						<Link
							to="/$workspaceId/settings/keys"
							params={{ workspaceId }}
							onClick={() => onOpenChange(false)}
							className="text-xs text-muted-foreground hover:text-foreground"
						>
							Go to billing settings →
						</Link>
					</DialogFooter>
				</DialogContent>
			</Dialog>
			{topUp && (
				<BuyCreditsDialog workspaceId={workspaceId} open={buyOpen} onOpenChange={setBuyOpen} />
			)}
		</>
	)
}
