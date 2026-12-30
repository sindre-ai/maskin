import { usePlanPercentEnabled } from '@/components/billing/plan-percent-context'
import { BuyCreditsDialog } from '@/components/settings/buy-credits-dialog'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import {
	useBillingCancel,
	useBillingPortal,
	useBillingUsage,
	useStripeCheckout,
} from '@/hooks/use-billing'
import { useWorkspaceMembers } from '@/hooks/use-workspaces'
import { trackUpgradeClicked } from '@/lib/analytics'
import type {
	BillingPlan,
	BillingStatus,
	BillingUsageResponse,
	LinkedInIdentityAddonLine,
	StripeTrial,
} from '@/lib/api'
import { cn } from '@/lib/cn'
import { planUsageState } from '@/lib/plan-usage'
import { queryKeys } from '@/lib/query-keys'
import { stripeTrialNotice } from '@/lib/stripe-trial'
import { trialCardState } from '@/lib/trial'
import {
	OWNERSHIP_CAPS,
	PLAN_PRICE_DKK,
	type PaidPlan,
	SEAT_CAPS,
	ULTRA_EXTRA_USER_DKK,
	ULTRA_INCLUDED_USERS,
	formatKroner,
	isPaidPlan,
} from '@maskin/shared'
import { useQueryClient } from '@tanstack/react-query'
import { Check, ChevronDown, ChevronRight, Clock, ExternalLink } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'

const PLAN_LABEL: Record<BillingPlan, string> = {
	trial: 'Free',
	starter: `Starter — ${formatKroner(PLAN_PRICE_DKK.starter)}/user/mo`,
	standard: `Standard — ${formatKroner(PLAN_PRICE_DKK.standard)}/user/mo`,
	pro: `Pro — ${formatKroner(PLAN_PRICE_DKK.pro)}/user/mo`,
	// Team is legacy: not sold, kept only so an existing Team workspace renders.
	team: `Team — ${formatKroner(PLAN_PRICE_DKK.team)}/mo`,
	ultra: `Ultra — ${formatKroner(PLAN_PRICE_DKK.ultra)}/mo`,
	enterprise: 'Enterprise',
}

export function formatCredits(cents: number): string {
	return `$${(cents / 100).toFixed(2)}`
}

// Formats a Stripe amount in the currency Stripe charges it in ("$49", "DKK 179").
// `cents` is the currency's minor unit. The unit price drops the decimals when
// it is a whole amount; the total line keeps them so the arithmetic is visible
// even at count=1 ("$49.00").
export function formatAddonPrice(
	cents: number,
	currency: string,
	opts: { withCents?: boolean } = {},
): string {
	const digits =
		new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions()
			.maximumFractionDigits ?? 2
	const value = cents / 10 ** digits
	const whole = Number.isInteger(value)
	return new Intl.NumberFormat('en-US', {
		style: 'currency',
		currency,
		minimumFractionDigits: opts.withCents || !whole ? digits : 0,
		maximumFractionDigits: digits,
	}).format(value)
}

export function formatResetsIn(ms: number | null): string {
	if (ms == null || ms <= 0) return ''
	const days = Math.floor(ms / (24 * 60 * 60 * 1000))
	if (days > 0) return `resets in ${days}d`
	return ''
}

const DAY_MS = 24 * 60 * 60 * 1000

// Delay of the second usage refetch after returning from Stripe Checkout. It
// has to stay clearly above the server's usage cache TTL
// (BILLING_USAGE_CACHE_TTL_MS in apps/dev/src/lib/billing-usage-cache.ts, 2s):
// at or under it, the retry can be answered by the pre-webhook read the first
// refetch just made, and the page keeps showing the old plan.
const CHECKOUT_RETURN_RETRY_MS = 3_000

// SEAT_CAPS / OWNERSHIP_CAPS come from @maskin/shared (packages/shared/src/billing-caps.ts) —
// the same numbers the backend enforces on invite (SEAT_CAP_EXCEEDED) and on
// workspace creation / ownership transfer (OWNERSHIP_CAP_EXCEEDED), so this
// copy can't drift out of sync with what's actually enforced. Paid seat caps
// follow the seats paid (settings.billing.seats), which the card shows as the
// current member count and total; SEAT_CAPS is the Free and Enterprise copy.
function formatOwnershipCap(n: number | null): string {
	if (n === null) return 'Unlimited workspaces you can own'
	if (n === 1) return '1 workspace you can own'
	return `Up to ${n} workspaces you can own`
}

function formatSeatCap(n: number | null): string {
	if (n === null) return 'Unlimited members per workspace'
	if (n === 1) return 'Just you — invite others on a paid plan'
	return `Up to ${n} members per workspace`
}

interface PlanCardConfig {
	plan: BillingPlan
	eyebrow: string
	price: string
	priceSuffix: string
	tagline: string
	features: string[]
}

// Prices come from @maskin/shared (plan-pricing.ts), the same file the backend caps
// are derived from; plan cards show no usage amount; scripts/verify-billing-cap-literals.mjs
// fails CI when this file stops reading from it.
function seatSummary(seats: number, totalDkk: number): string {
	return `${seats} ${seats === 1 ? 'user' : 'users'} · ${formatKroner(totalDkk)}/mo`
}

function paidPlanCard(
	plan: PaidPlan,
	eyebrow: string,
	priceSuffix: string,
	tagline: string,
	seats: number,
): PlanCardConfig {
	const total =
		plan === 'ultra'
			? PLAN_PRICE_DKK.ultra + ULTRA_EXTRA_USER_DKK * Math.max(0, seats - ULTRA_INCLUDED_USERS)
			: PLAN_PRICE_DKK[plan] * seats
	return {
		plan,
		eyebrow,
		price: formatKroner(PLAN_PRICE_DKK[plan]),
		priceSuffix,
		tagline,
		features: [
			seatSummary(seats, total),
			'Usage included each month',
			formatOwnershipCap(OWNERSHIP_CAPS[plan]),
			'Hosted by Maskin — no API key needed',
		],
	}
}

function planCardConfigs(seats: number): PlanCardConfig[] {
	return [
		{
			plan: 'trial',
			eyebrow: 'FREE',
			price: 'Free',
			priceSuffix: '',
			tagline: 'Full product, no card. Usage included.',
			features: [
				`${SEAT_CAPS.trial} members`,
				formatOwnershipCap(OWNERSHIP_CAPS.trial),
				'Hosted by Maskin — no API key needed',
			],
		},
		paidPlanCard(
			'starter',
			'STARTER',
			'/user/mo',
			'For trying real workflows on a small budget.',
			seats,
		),
		paidPlanCard('standard', 'STANDARD', '/user/mo', 'For a very small company.', seats),
		paidPlanCard('pro', 'PRO', '/user/mo', 'For teams running real workflows day to day.', seats),
		{
			...paidPlanCard('ultra', 'ULTRA', '/mo', 'The most usage, for the busiest teams.', seats),
			features: [
				`${ULTRA_INCLUDED_USERS} users included, then ${formatKroner(ULTRA_EXTRA_USER_DKK)} per user`,
				seatSummary(
					seats,
					PLAN_PRICE_DKK.ultra + ULTRA_EXTRA_USER_DKK * Math.max(0, seats - ULTRA_INCLUDED_USERS),
				),
				'Usage included each month',
				'Hosted by Maskin — no API key needed',
			],
		},
		{
			plan: 'enterprise',
			eyebrow: 'ENTERPRISE',
			price: 'BYOL',
			priceSuffix: '',
			tagline: 'Bring your own LLM. Pay by invoice. Full control.',
			features: [
				'No Maskin-hosted usage cap',
				formatOwnershipCap(OWNERSHIP_CAPS.enterprise),
				formatSeatCap(SEAT_CAPS.enterprise),
				'Use your own Claude Pro/Max, Anthropic API key, or custom endpoint',
			],
		},
	]
}

function PeriodCountdown({ ms, label }: { ms: number; label: string }) {
	const [remaining, setRemaining] = useState(ms)

	useEffect(() => {
		setRemaining(ms)
		if (ms <= 0) return
		const id = setInterval(() => setRemaining((r) => Math.max(0, r - 1000)), 1000)
		return () => clearInterval(id)
	}, [ms])

	if (remaining <= 0) return <span>· {label} now</span>

	const h = Math.floor(remaining / 3_600_000)
	const m = Math.floor((remaining % 3_600_000) / 60_000)
	const s = Math.floor((remaining % 60_000) / 1_000)
	const hms =
		h > 0
			? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
			: `${m}:${String(s).padStart(2, '0')}`

	return (
		<span>
			· {label} in {hms}
		</span>
	)
}

function statusBadge(
	plan: BillingPlan,
	status: BillingStatus,
	trial?: StripeTrial | null,
): { label: string; tone: string } {
	if (plan === 'enterprise') return { label: 'BYOL', tone: 'bg-muted text-muted-foreground' }
	// A Stripe trial is stored as active; the page says Trial until the first charge.
	if (trial && status === 'active') return { label: 'Trial', tone: 'bg-warning/10 text-warning' }
	if (status === 'active') return { label: 'Active', tone: 'bg-success/10 text-success' }
	if (status === 'past_due') return { label: 'Past due', tone: 'bg-warning/10 text-warning' }
	if (status === 'canceled') return { label: 'Canceled', tone: 'bg-muted text-muted-foreground' }
	return { label: status, tone: 'bg-muted text-muted-foreground' }
}

interface PlanCta {
	label: string
	onClick: () => void
	disabled: boolean
	variant?: 'outline' | 'ghost'
}

/** True when Stripe still bills this workspace: a stored subscription that is active or past due. */
function hasLiveSubscription(usage: BillingUsageResponse | undefined): boolean {
	return Boolean(
		usage?.stripe_subscription_id && (usage.status === 'active' || usage.status === 'past_due'),
	)
}

function getPlanCta(
	planKey: BillingPlan,
	usage: BillingUsageResponse,
	isTrial: boolean,
	isPaid: boolean,
	enterprise: boolean,
	checkoutPending: boolean,
	handleUpgrade: (plan: PaidPlan) => void,
	openSwitch: () => void,
): PlanCta | null {
	if (planKey === usage.plan) return null

	if (planKey === 'trial') {
		if (isPaid && usage.status === 'active' && !enterprise) {
			return {
				label: 'Cancel subscription',
				onClick: openSwitch,
				disabled: false,
				variant: 'ghost',
			}
		}
		return null
	}

	if (isPaidPlan(planKey)) {
		// Anyone not on an active paid plan can buy any plan. On an active paid
		// plan only a dearer one is offered here; changing down goes through the
		// billing portal.
		const dearer =
			isPaidPlan(usage.plan) &&
			PLAN_PRICE_DKK[planKey] > PLAN_PRICE_DKK[usage.plan] &&
			usage.status === 'active'
		if (isTrial || usage.status !== 'active' || dearer) {
			return {
				label: `Upgrade to ${planKey[0].toUpperCase()}${planKey.slice(1)}`,
				onClick: () => handleUpgrade(planKey),
				disabled: checkoutPending,
				// One filled button per row of cards: the plan the person is most
				// likely to want next. Pro is the entry for a trial or a lapsed plan.
				variant:
					planKey === 'pro' && (isTrial || usage.status !== 'active') ? undefined : 'outline',
			}
		}
		return null
	}

	// enterprise
	if (isPaid && usage.status === 'active') {
		return { label: 'Downgrade to Free', onClick: openSwitch, disabled: false, variant: 'ghost' }
	}
	return null
}

/**
 * True when the person got here from the plan-used-up mail. The mail link carries surface=email
 * and block=plan_limit (apps/dev services/plan-limit-email.ts), so an upgrade click from it is
 * reported as source cap_notice instead of billing_settings.
 */
export function cameFromCapNotice(search: string = window.location.search): boolean {
	const params = new URLSearchParams(search)
	return params.get('surface') === 'email' && params.get('block') === 'plan_limit'
}

export function BillingSection({
	workspaceId,
	enterprise = false,
	afterBanner,
}: {
	workspaceId: string
	enterprise?: boolean
	/** Rendered directly under the usage banner (the Billing route mounts flagged settings here). */
	afterBanner?: ReactNode
}) {
	const usageQuery = useBillingUsage(workspaceId)
	const membersQuery = useWorkspaceMembers(workspaceId)
	const checkout = useStripeCheckout(workspaceId)
	const portal = useBillingPortal(workspaceId)
	const queryClient = useQueryClient()
	const [switchOpen, setSwitchOpen] = useState(false)
	const [buyCreditsOpen, setBuyCreditsOpen] = useState(false)
	// null = no explicit user choice yet — fall back to a computed default once
	// `usage` is known (collapsed for paid+active plans, expanded otherwise).
	// Declared here (not after the early returns below) so the hook is always
	// called on every render regardless of loading/error state.
	const [plansOpenOverride, setPlansOpenOverride] = useState<boolean | null>(null)

	// Coming back from Stripe Checkout (?billing=success / credit_success) —
	// the cached usage snapshot is now stale, and useBillingUsage's 10s
	// staleTime means a plain remount won't refetch it, so the page would
	// keep showing pre-upgrade state until an unrelated refresh. Force a
	// refetch, then once more after a short delay in case the webhook (which
	// applies the actual plan/balance change) is still in flight. Strip the
	// param either way so a manual page refresh doesn't re-trigger this.
	// biome-ignore lint/correctness/useExhaustiveDependencies: queryClient is a stable singleton; including it would rerun this on every render
	useEffect(() => {
		const params = new URLSearchParams(window.location.search)
		const billingParam = params.get('billing')
		if (!billingParam) return

		params.delete('billing')
		const next = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}`
		window.history.replaceState(null, '', next)

		if (billingParam !== 'success' && billingParam !== 'credit_success') return
		const invalidate = () =>
			queryClient.invalidateQueries({ queryKey: queryKeys.billing.usage(workspaceId) })
		invalidate()
		const timeout = setTimeout(invalidate, CHECKOUT_RETURN_RETRY_MS)
		return () => clearTimeout(timeout)
	}, [workspaceId])

	// Seats to bill = the people already in the workspace. Agents never count,
	// and a workspace always bills at least its owner.
	const seats = Math.max(
		1,
		(membersQuery.data ?? []).filter((member) => member.type === 'human').length,
	)

	const handleUpgrade = (plan: PaidPlan) => {
		trackUpgradeClicked({
			source: cameFromCapNotice() ? 'cap_notice' : 'billing_settings',
			target_plan: plan,
			current_plan: usageQuery.data?.plan ?? 'unknown',
		})
		// A workspace that already pays changes plan in the portal. A new checkout would start a
		// second subscription next to the first, and the server refuses it.
		if (hasLiveSubscription(usageQuery.data)) {
			handleManagePortal()
			return
		}
		const base = window.location.href.split('?')[0]
		checkout.mutate(
			{
				plan: plan as 'starter' | 'standard' | 'pro' | 'ultra',
				// Let the server read the member count if the members query has
				// not landed yet, so a quick click never bills too few seats.
				seat_count: membersQuery.data ? seats : undefined,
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

	// The portal address is minted by the server for this workspace's customer
	// (the old fixed billing.stripe.com/p/login link answered 404 for everyone).
	// Fetch it, then hand the browser over to Stripe; the return leg comes back
	// to the settings page the person is on.
	const handleManagePortal = () => {
		portal.mutate(
			{ return_url: window.location.href },
			{
				onSuccess: ({ url }) => {
					window.location.href = url
				},
			},
		)
	}

	if (usageQuery.isLoading) {
		return (
			<div>
				<h2 className="px-2 pb-1 text-[15px] font-semibold text-foreground">Maskin Subscription</h2>
				<p className="px-2 text-xs text-muted-foreground">Loading…</p>
			</div>
		)
	}

	if (usageQuery.isError || !usageQuery.data) {
		return (
			<div>
				<h2 className="px-2 pb-1 text-[15px] font-semibold text-foreground">Maskin Subscription</h2>
				<p className="text-xs text-error">
					{usageQuery.error?.message ?? 'Could not load subscription state.'}
				</p>
			</div>
		)
	}

	const usage = usageQuery.data
	const badge = statusBadge(usage.plan, usage.status, usage.trial)
	const isByo = usage.plan === 'enterprise'
	const isPaid = isPaidPlan(usage.plan)
	const isTrial = usage.plan === 'trial'
	const cap = usage.hard_cap_usd_cents ?? 0
	const pct = cap > 0 ? Math.min(100, Math.round((usage.usd_cents_used / cap) * 100)) : 0
	const periodMs = usage.period_resets_in_ms
	const resetsIn = formatResetsIn(periodMs)

	const visiblePlans = planCardConfigs(seats).filter(
		(config) => config.plan !== 'enterprise' || enterprise,
	)
	const defaultPlansOpen = !(isPaid && usage.status === 'active')
	const plansOpen = plansOpenOverride ?? defaultPlansOpen

	return (
		<div>
			<h2 className="px-2 pb-1 text-[15px] font-semibold text-foreground">Maskin Subscription</h2>
			<p className="mb-3 px-2 text-xs text-muted-foreground">
				Hosted LLM — pay Maskin, no API key needed. Each plan includes usage for the period, billed
				at actual cost. When it is used up, new work waits until you buy a top-up or upgrade. Free
				usage is a one-time budget that does not renew.
			</p>

			<TrialBanner usage={usage} onChoosePlan={() => setPlansOpenOverride(true)} />

			<UsageBanner
				usage={usage}
				badge={badge}
				isByo={isByo}
				isTrial={isTrial}
				isPaid={isPaid}
				cap={cap}
				pct={pct}
				periodMs={periodMs}
				resetsIn={resetsIn}
				onBuyCredits={() => setBuyCreditsOpen(true)}
				onManagePortal={handleManagePortal}
				portalPending={portal.isPending}
			/>

			{afterBanner && <div className="mt-4">{afterBanner}</div>}

			{checkout.isError && (
				<p className="mt-2 text-xs text-error">
					{checkout.error?.message ?? 'Could not start checkout.'}
				</p>
			)}

			{portal.isError && (
				<p className="mt-2 text-xs text-error">
					{portal.error?.message ?? 'Could not open the billing portal.'}
				</p>
			)}

			<Collapsible open={plansOpen} onOpenChange={setPlansOpenOverride} className="mt-4">
				<CollapsibleTrigger className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer">
					{plansOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
					{plansOpen ? 'Hide plans' : 'Compare plans'}
				</CollapsibleTrigger>
				<CollapsibleContent>
					<div className="mt-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-3">
						{visiblePlans.map((config) => (
							<PlanCard
								key={config.plan}
								config={config}
								isCurrent={config.plan === usage.plan}
								cta={getPlanCta(
									config.plan,
									usage,
									isTrial,
									isPaid,
									enterprise,
									checkout.isPending,
									handleUpgrade,
									() => setSwitchOpen(true),
								)}
							/>
						))}
					</div>
				</CollapsibleContent>
			</Collapsible>

			<DowngradeDialog
				open={switchOpen}
				onOpenChange={setSwitchOpen}
				workspaceId={workspaceId}
				enterprise={enterprise}
			/>

			{usage.credit_topup_available && (
				<BuyCreditsDialog
					open={buyCreditsOpen}
					onOpenChange={setBuyCreditsOpen}
					workspaceId={workspaceId}
				/>
			)}
		</div>
	)
}

/**
 * Amber card above the credits: how long the trial has left and the way to pick
 * a plan. Only on the trial plan, and only while there is time left (the expiry
 * banner owns the ended state). "Choose a plan" opens the plan comparison below.
 */
function TrialBanner({
	usage,
	onChoosePlan,
}: {
	usage: BillingUsageResponse
	onChoosePlan: () => void
}) {
	const state = trialCardState(usage)
	if (!state) return null
	return (
		<div
			data-testid="trial-banner"
			className="mb-3 flex flex-wrap items-center gap-3 rounded-xl bg-warning/10 p-4"
		>
			<Clock size={16} aria-hidden className="shrink-0 text-warning" />
			<div className="min-w-0 flex-1 basis-48">
				<p className="text-[13px] font-bold text-warning">{state.title}</p>
				<p className="text-xs text-warning">Choose a plan to keep agents running.</p>
			</div>
			<Button size="sm" onClick={onChoosePlan} className="max-md:h-11">
				Choose a plan
			</Button>
		</div>
	)
}

// The first charge of a paid plan that starts with a Stripe trial: the date and the amount.
function StripeTrialNotice({
	trial,
	testId = 'stripe-trial-notice',
}: {
	trial: StripeTrial
	testId?: string
}) {
	const notice = stripeTrialNotice(trial)
	return (
		<div data-testid={testId} className="flex items-start gap-2 text-xs">
			<Clock size={14} aria-hidden className="mt-0.5 shrink-0 text-warning" />
			<div className="min-w-0">
				<p className="font-medium text-foreground">{notice.title}</p>
				{notice.charge && <p className="text-muted-foreground">{notice.charge}</p>}
			</div>
		</div>
	)
}

function UsageBanner({
	usage,
	badge,
	isByo,
	isTrial,
	isPaid,
	cap,
	pct,
	periodMs,
	resetsIn,
	onBuyCredits,
	onManagePortal,
	portalPending,
}: {
	usage: BillingUsageResponse
	badge: { label: string; tone: string }
	isByo: boolean
	isTrial: boolean
	isPaid: boolean
	cap: number
	pct: number
	periodMs: number | null
	resetsIn: string
	onBuyCredits: () => void
	onManagePortal: () => void
	portalPending: boolean
}) {
	// While a prepaid credit balance is available, hitting/crossing the included
	// allotment is an expected, already-paid-for event — not a problem — so it
	// no longer earns the alarmed banner border or bar color. Those stay
	// reserved for the workspace actually being blocked (no balance left) or
	// the subscription itself being unhealthy (past_due/canceled).
	const hasCredits = !isByo && usage.credit_balance_cents > 0
	// With the percent display on, the number, the colours and the 80% line come from the
	// same stored cap the server stops on, and no dollar figure is shown.
	const percentOn = usePlanPercentEnabled()
	const percentState = percentOn ? planUsageState(usage) : null
	const shownPct = percentState ? percentState.percent : pct
	const hardBlocked = percentState ? percentState.paused : pct >= 100 && !hasCredits
	const needsAttention =
		usage.status === 'past_due' ||
		usage.status === 'canceled' ||
		(percentState ? percentState.warn && !hasCredits : pct >= 85 && !hasCredits)
	const barTone = percentState
		? percentState.tone === 'error'
			? 'bg-error'
			: percentState.tone === 'warning'
				? 'bg-warning'
				: 'bg-primary'
		: hardBlocked
			? 'bg-error'
			: pct >= 85
				? 'bg-warning'
				: 'bg-primary'

	return (
		<div
			data-testid="usage-banner"
			className={cn(
				'space-y-3 rounded-xl border p-4',
				needsAttention ? 'border-warning/30 bg-warning/10' : 'border-border bg-card',
			)}
		>
			<div className="flex items-center justify-between gap-2">
				<div className="flex items-center gap-2 min-w-0">
					<span className="text-sm font-medium text-foreground truncate">
						{PLAN_LABEL[usage.plan]}
					</span>
					<span className={`rounded-full px-2 py-0.5 text-xs ${badge.tone}`}>{badge.label}</span>
				</div>
				{isPaid && usage.stripe_customer_id && (
					// Opens the portal minted for this workspace's customer. It is a
					// button, not a link, because the API needs the signed-in bearer
					// token: the address is fetched first, then the browser follows it.
					<button
						type="button"
						onClick={onManagePortal}
						disabled={portalPending}
						className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-60"
					>
						Manage in Stripe <ExternalLink size={12} />
					</button>
				)}
			</div>

			{usage.trial && <StripeTrialNotice trial={usage.trial} />}

			{!isByo && cap > 0 && (
				<div>
					<div className="flex items-baseline justify-between text-xs text-muted-foreground">
						<span>{`${shownPct}% of plan used`}</span>
						{periodMs !== null && periodMs > 0 && periodMs < DAY_MS ? (
							<PeriodCountdown ms={periodMs} label={isTrial ? 'expires' : 'resets'} />
						) : resetsIn ? (
							<span>· {resetsIn}</span>
						) : isTrial && usage.trial_state !== 'started' ? (
							<span>· one-time, does not renew</span>
						) : null}
					</div>
					<div className="mt-1 h-1.5 rounded-full bg-muted overflow-hidden">
						<div
							className={`h-full transition-all ${barTone}`}
							style={{ width: `${shownPct}%` }}
							role="progressbar"
							aria-label="Plan usage"
							aria-valuenow={shownPct}
							aria-valuemin={0}
							aria-valuemax={100}
							tabIndex={-1}
						/>
					</div>
					{hardBlocked ? (
						<p data-testid="usage-used-up" className="mt-1.5 text-xs text-foreground">
							Your included usage is used up, so agents can't start new work. Buy a top-up or
							upgrade your plan to keep going.
						</p>
					) : (
						percentState?.warn && (
							<p className="mt-1.5 text-xs text-muted-foreground">
								Work will wait at 100%. Buy a top-up or choose a plan to keep going.
							</p>
						)
					)}
				</div>
			)}

			{!isByo && (usage.credit_topup_available || usage.credit_balance_cents > 0) && (
				<div className="flex items-center justify-between gap-2">
					<span className="text-xs text-muted-foreground">
						{usage.credit_balance_cents > 0
							? 'Usage credits from top-ups left'
							: 'Need more usage? Top up any time.'}
					</span>
					{usage.credit_topup_available && (
						<Button size="sm" variant={hardBlocked ? 'default' : 'outline'} onClick={onBuyCredits}>
							Buy usage credits
						</Button>
					)}
				</div>
			)}

			{isByo && (
				<p className="text-xs text-muted-foreground">
					Using your own Claude subscription, Anthropic API key, or custom endpoint. Manage in the
					rows below.
				</p>
			)}

			{usage.linkedin_identity_addon && (
				<LinkedInIdentityAddonLineRow line={usage.linkedin_identity_addon} />
			)}
		</div>
	)
}

// Renders the LinkedIn Identity SKU under the plan surface. The buyer-framing
// paragraph is verbatim from the pricing memo so pricing copy stays inside
// its control — do NOT paraphrase it. With the percent display on, the memo's
// approved usage wording replaces the dollar and token wording. Displayed only when the
// backend returns a non-null `linkedin_identity_addon` (see
// apps/dev/src/lib/linkedin-addon.ts).
function LinkedInIdentityAddonLineRow({ line }: { line: LinkedInIdentityAddonLine }) {
	const percentOn = usePlanPercentEnabled()
	// The price is Stripe's. When it could not be read, the line states the count
	// and no price rather than a stale one.
	const { unit_price_cents, currency, monthly_total_cents } = line
	const unit =
		unit_price_cents != null && currency != null
			? formatAddonPrice(unit_price_cents, currency)
			: null
	const total =
		monthly_total_cents != null && currency != null
			? formatAddonPrice(monthly_total_cents, currency, { withCents: true })
			: null
	return (
		<div data-testid="linkedin-identity-addon" className="pt-2 border-t border-border space-y-1">
			<div className="flex items-center justify-between gap-2 text-xs">
				<span className="font-medium text-foreground">LinkedIn Identity</span>
				<span className="text-muted-foreground">
					{unit && total ? `${unit}/mo × ${line.count} = ${total}` : `× ${line.count}`}
				</span>
			</div>
			{line.trial && <StripeTrialNotice trial={line.trial} testId="linkedin-addon-trial-notice" />}
			<p className="text-xs text-muted-foreground">
				{percentOn
					? 'The add-on covers the LinkedIn connection. Your plan usage continues to cover only what the model reasons through.'
					: `${unit ? `${unit}/month` : 'The add-on'} covers connectivity to LinkedIn; your token bucket continues to cover only what the model reasons through.`}
			</p>
		</div>
	)
}

function PlanCard({
	config,
	isCurrent,
	cta,
}: {
	config: PlanCardConfig
	isCurrent: boolean
	cta: PlanCta | null
}) {
	return (
		<div className="flex flex-col rounded-xl border border-border bg-card p-4 gap-3">
			<div>
				<div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
					{config.eyebrow}
				</div>
				<div className="mt-1 flex items-baseline gap-1">
					<span className="text-lg font-semibold text-foreground">{config.price}</span>
					{config.priceSuffix && (
						<span className="text-xs text-muted-foreground">{config.priceSuffix}</span>
					)}
				</div>
				<p className="mt-1 text-xs text-muted-foreground">{config.tagline}</p>
			</div>

			<ul className="flex-1 space-y-1.5">
				{config.features.map((feature) => (
					<li key={feature} className="flex items-start gap-1.5 text-xs text-muted-foreground">
						<Check size={14} className="mt-0.5 shrink-0 text-success" />
						<span>{feature}</span>
					</li>
				))}
			</ul>

			{isCurrent ? (
				<Button size="sm" variant="outline" disabled>
					Current plan
				</Button>
			) : cta ? (
				<Button size="sm" variant={cta.variant} onClick={cta.onClick} disabled={cta.disabled}>
					{cta.label}
				</Button>
			) : null}
		</div>
	)
}

function DowngradeDialog({
	open,
	onOpenChange,
	workspaceId,
	enterprise,
}: {
	open: boolean
	onOpenChange: (open: boolean) => void
	workspaceId: string
	enterprise: boolean
}) {
	const cancel = useBillingCancel(workspaceId)
	const percentOn = usePlanPercentEnabled()

	const handleConfirm = () => {
		cancel.mutate(undefined, { onSuccess: () => onOpenChange(false) })
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{enterprise ? 'Downgrade to Free?' : 'Cancel subscription?'}</DialogTitle>
					<DialogDescription>
						{enterprise
							? `You'll lose access to Maskin's hosted LLM and your remaining ${percentOn ? 'usage' : 'token credits'} for this period. You won't be charged again.`
							: "You'll go back to the free trial plan with Maskin's hosted LLM, on the trial's lower usage cap. You won't be charged again."}
					</DialogDescription>
				</DialogHeader>
				{cancel.isError && (
					<p className="text-xs text-error">{cancel.error?.message ?? 'Something went wrong.'}</p>
				)}
				<DialogFooter>
					<Button variant="outline" onClick={() => onOpenChange(false)} disabled={cancel.isPending}>
						Cancel
					</Button>
					<Button variant="destructive" onClick={handleConfirm} disabled={cancel.isPending}>
						{cancel.isPending ? 'Downgrading…' : 'Confirm downgrade'}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
