import { PlanMeter } from '@/components/billing/plan-meter'
import { usePlanPercentEnabled } from '@/components/billing/plan-percent-context'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { Skeleton } from '@/components/shared/loading-skeleton'
import { useBillingUsageBreakdown } from '@/hooks/use-billing'
import { usePlanUsage } from '@/hooks/use-plan-usage'
import {
	type WorkspaceModelUsage,
	type WorkspaceUsageRow,
	useWorkspaceModelUsage,
} from '@/hooks/use-workspace-model-usage'
import type { BillingUsageResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import {
	agentPercentOfHeadline,
	formatPlanPercent,
	periodEndLabel,
	prospectingLineState,
} from '@/lib/plan-usage'

/**
 * Model usage for the billing page (mockup 2803–2813 and 2841–2858).
 *
 * Every number here comes from `GET /api/sessions/usage`, which sums the cost
 * each completed session actually reported. The endpoint is per-actor, so the
 * workspace figure is the sum across the workspace's agents — nothing is
 * estimated, and no allowance/quota is implied. The mockup's two-segment meter
 * needs an "included usage" denominator that no API returns, so this renders
 * the figure without a meter rather than inventing the ceiling.
 */

const usdFormat = new Intl.NumberFormat('en-US', {
	style: 'currency',
	currency: 'USD',
	minimumFractionDigits: 2,
	maximumFractionDigits: 2,
})

const compactTokens = new Intl.NumberFormat('en-US', {
	notation: 'compact',
	maximumFractionDigits: 1,
})

const DAY_FORMAT = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' })

export function formatUsd(amount: number): string {
	return usdFormat.format(amount)
}

/**
 * Says plainly that a figure is short. A failed usage query contributes nothing
 * to the sum, so the total renders *lower* than reality — presenting it bare
 * would be an affirmative false claim about money.
 */
function IncompleteUsageNotice({ usage }: { usage: WorkspaceModelUsage }) {
	if (usage.failedAgentCount === 0) return null
	const n = usage.failedAgentCount
	return (
		<output className="block text-xs text-muted-foreground">
			{usage.isError
				? "Couldn't load model usage. No figure is shown because none is known."
				: `Couldn't load usage for ${n} agent${n === 1 ? '' : 's'} — the figures below are incomplete.`}
		</output>
	)
}

/**
 * The headline figure inside the plan banner (mockup 2803–2813) — total, period
 * and reset date. No meter: the "of $X included" denominator has no API field.
 */
export function BillingUsageSummary({
	usage,
	workspaceId,
}: { usage: WorkspaceModelUsage; workspaceId: string }) {
	const percentOn = usePlanPercentEnabled()
	if (percentOn) return <PlanPercentSummary workspaceId={workspaceId} />
	if (usage.isLoading) {
		return <Skeleton className="h-12 w-48" />
	}

	return (
		<div>
			{usage.isError ? (
				<p className="text-xs text-muted-foreground">Model usage is unavailable right now.</p>
			) : usage.hasUsage ? (
				<>
					<p className="text-[27px] font-bold tabular-nums leading-tight tracking-tight text-foreground">
						{formatUsd(usage.totalCostUsd)}
					</p>
					<p className="text-[13px] text-muted-foreground">Model usage this month</p>
				</>
			) : (
				<p className="text-xs text-muted-foreground">No model usage recorded this month yet.</p>
			)}
			<IncompleteUsageNotice usage={usage} />
		</div>
	)
}

/**
 * The percent headline: how much of the plan is used, a meter, and what happens at 100%.
 * The number is the stored cap the server stops on, so it reads 100 exactly when work stops.
 */
function PlanPercentSummary({ workspaceId }: { workspaceId: string }) {
	const { state, usage, isPending } = usePlanUsage(workspaceId)
	if (isPending) return <Skeleton className="h-12 w-48" />
	if (!state || !usage) {
		return (
			<p className="text-xs text-muted-foreground">
				Usage is unavailable right now. We do not show a figure because none is known.
			</p>
		)
	}
	const resets = periodEndLabel(usage.period_resets_in_ms)
	const isTrial = usage.plan === 'trial'
	return (
		<div className="max-w-xs">
			<p className="text-[27px] font-bold tabular-nums leading-tight tracking-tight text-foreground">
				{state.percent}%
			</p>
			<p className="mb-2 text-[13px] text-muted-foreground">of your plan used</p>
			<PlanMeter percent={state.percent} tone={state.tone} />
			<p className="mt-2 text-xs text-muted-foreground">
				{state.warn
					? 'Work will wait at 100%. Buy a top-up or choose a plan to keep going.'
					: isTrial
						? 'One-time usage. It does not renew.'
						: resets
							? `Resets ${resets}`
							: null}
			</p>
			<ProspectingLine usage={usage} />
		</div>
	)
}

/**
 * The prospecting tier's own percent line, next to the workspace meter. Only for a workspace with
 * a tier. Percent only: no kroner, no token counts, no credits (the Maskin plan owns those).
 */
function ProspectingLine({ usage }: { usage: BillingUsageResponse }) {
	const line = prospectingLineState(usage)
	if (!line) return null
	return (
		<div className="mt-5" data-testid="prospecting-usage">
			<p className="text-[27px] font-bold tabular-nums leading-tight tracking-tight text-foreground">
				{line.percent}%
			</p>
			<p className="mb-2 text-[13px] text-muted-foreground">of your Prospecting lookups used</p>
			<PlanMeter percent={line.percent} tone={line.tone} label="Prospecting usage" />
			{line.wait ? (
				<p className="mt-2 text-xs text-muted-foreground">
					Lookups wait until next month. Upgrade your plan or add credit to keep going.
				</p>
			) : null}
		</div>
	)
}

/** "since 1 Oct · resets 1 Nov" — the billing period the usage figures cover. */
export function billingPeriodLabel(usage: WorkspaceModelUsage): string {
	return `since ${DAY_FORMAT.format(usage.periodStart)} · resets ${DAY_FORMAT.format(usage.resetsAt)}`
}

/** The "Usage details" frame: heading, the By agent chip, a one-line summary and the body. */
function UsageDetailsShell({ summary, children }: { summary: string; children: React.ReactNode }) {
	return (
		<section aria-labelledby="billing-usage-heading" className="border-t border-border pt-4">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
				<h2 id="billing-usage-heading" className="text-[13px] font-semibold text-foreground">
					Usage details
				</h2>
				{/* The split is by agent only: usage is recorded per actor, so there is no
				    per-model or per-flow breakdown to show yet. */}
				<span className="rounded-full bg-primary px-3 py-1 text-xs font-semibold text-primary-foreground">
					By agent
				</span>
				<span className="text-xs text-muted-foreground">{summary}</span>
			</div>
			<div className="pt-4">{children}</div>
		</section>
	)
}

/**
 * "Usage details" list (mockup 2841–2858, v3 3l "By agent") — one row per agent
 * that ran this month, its share of the total, and the workspace total. The
 * mockup's usage-limit control below the rows has no endpoint to write to, so
 * it is not rendered.
 */
export function BillingUsageDetails({
	usage,
	workspaceId,
}: { usage: WorkspaceModelUsage; workspaceId: string }) {
	const percentOn = usePlanPercentEnabled()
	if (percentOn) return <PlanPercentDetails workspaceId={workspaceId} />

	const summary = usage.isLoading
		? 'loading…'
		: usage.isError
			? 'usage unavailable'
			: usage.hasUsage
				? `${usage.rows.length} agent${usage.rows.length === 1 ? '' : 's'} · ${usage.totalSessions} session${
						usage.totalSessions === 1 ? '' : 's'
					}`
				: 'no agent sessions this month'

	return (
		<UsageDetailsShell summary={summary}>
			<div className="pb-3 empty:hidden">
				<IncompleteUsageNotice usage={usage} />
			</div>
			{usage.hasUsage ? (
				<div className="rounded-xl border border-border px-4">
					{usage.rows.map((row) => (
						<UsageRow key={row.id} row={row} total={usage.totalCostUsd} planPercent={undefined} />
					))}
					<div className="flex items-center gap-3 py-3">
						<span className="min-w-0 flex-1 text-xs text-muted-foreground">
							Model usage as agents run · the cost each session reported
						</span>
						<span className="shrink-0 text-[12.5px] font-bold tabular-nums text-foreground">
							{formatUsd(usage.totalCostUsd)}
						</span>
					</div>
				</div>
			) : (
				<p className="rounded-xl border border-border bg-muted/30 px-4 py-4 text-xs text-muted-foreground">
					{usage.isError
						? "Couldn't load model usage, so there is nothing to break down. This is a loading failure, not an absence of usage."
						: 'No agent has finished a session this month, so there is nothing to break down yet.'}
				</p>
			)}
		</UsageDetailsShell>
	)
}

/**
 * The percent view of the list. It reads the server's by-agent split of the same period and
 * the same session rows the headline counts, so the rows are slices of the headline percent
 * and add up to it. Rows past the top ten are folded into one "Other agents" row.
 */
function PlanPercentDetails({ workspaceId }: { workspaceId: string }) {
	const { state, usage: billing } = usePlanUsage(workspaceId)
	const breakdown = useBillingUsageBreakdown(workspaceId)
	const split = breakdown.data?.by_agent
	const used = breakdown.data?.usd_cents_used ?? 0
	const rows = split
		? [
				...split.rows.map((r) => ({
					key: r.id ?? r.name,
					id: r.id,
					name: r.name,
					cents: r.usd_cents,
				})),
				...(split.other_usd_cents > 0
					? [{ key: 'other', id: null, name: 'Other agents', cents: split.other_usd_cents }]
					: []),
			]
		: []
	const agentCount = split ? split.rows.length : 0
	const summary = breakdown.isPending
		? 'loading…'
		: breakdown.isError
			? 'usage unavailable'
			: rows.length > 0
				? `${agentCount} agent${agentCount === 1 ? '' : 's'}`
				: 'no agent sessions this period'

	return (
		<UsageDetailsShell summary={summary}>
			{rows.length > 0 ? (
				<div className="rounded-xl border border-border px-4">
					{rows.map((row) => (
						<UsageRow
							key={row.key}
							row={{
								id: row.id ?? row.key,
								name: row.name,
								type: 'agent',
								costUsd: 0,
								sessions: 0,
								tokens: 0,
							}}
							total={0}
							planPercent={agentPercentOfHeadline(row.cents, used, state?.percent)}
						/>
					))}
					<div className="flex items-center gap-3 py-3">
						<span className="min-w-0 flex-1 text-xs text-muted-foreground">
							{billing?.period_start
								? 'Share of your plan used this period, by agent'
								: 'Share of your plan used, by agent'}
						</span>
						<span className="shrink-0 text-[12.5px] font-bold tabular-nums text-foreground">
							{state ? `${state.percent}% of plan used` : null}
						</span>
					</div>
				</div>
			) : breakdown.isPending ? null : (
				<p className="rounded-xl border border-border bg-muted/30 px-4 py-4 text-xs text-muted-foreground">
					{breakdown.isError
						? "Couldn't load model usage, so there is nothing to break down. This is a loading failure, not an absence of usage."
						: 'No agent has finished a session this period, so there is nothing to break down yet.'}
				</p>
			)}
		</UsageDetailsShell>
	)
}

/**
 * `planPercent` undefined = the dollar view (share of the workspace total, cost and tokens).
 * A number or null = the percent view: the agent's percent of the plan (null while the limit is unknown).
 */
function UsageRow({
	row,
	total,
	planPercent,
}: { row: WorkspaceUsageRow; total: number; planPercent: number | null | undefined }) {
	const percentOnly = planPercent !== undefined
	const share = total > 0 ? Math.min(1, row.costUsd / total) : 0
	const pct = percentOnly ? Math.min(100, Math.round(planPercent ?? 0)) : Math.round(share * 100)

	return (
		<div className="flex items-start gap-3 border-b border-border py-3 last:border-b-0">
			<ActorAvatar name={row.name} type={row.type} size="md" id={row.id} className="shrink-0" />
			<div className="min-w-0 flex-1">
				<div className="flex items-baseline gap-3">
					<span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-foreground">
						{row.name}
					</span>
					<span className="shrink-0 text-[13px] font-semibold tabular-nums text-foreground">
						{percentOnly ? formatPlanPercent(planPercent ?? null) : formatUsd(row.costUsd)}
					</span>
				</div>
				{percentOnly ? null : (
					<span className="block text-[11px] text-muted-foreground">
						{`${row.sessions} session${row.sessions === 1 ? '' : 's'} · ${compactTokens.format(row.tokens)} tokens`}
					</span>
				)}
				<span
					className="mt-1.5 block h-1 overflow-hidden rounded-full bg-muted"
					title={
						percentOnly
							? `${formatPlanPercent(planPercent ?? null)} of your plan this period`
							: `${pct}% of this month's model usage`
					}
				>
					<span
						aria-hidden
						className="block h-full rounded-full bg-primary"
						style={{ width: `${pct}%` }}
					/>
				</span>
			</div>
		</div>
	)
}

// Re-exported so the billing page can pull the view and its data hook from one
// module; the hook itself lives in hooks/ per the project convention.
export { useWorkspaceModelUsage }
export type { WorkspaceModelUsage, WorkspaceUsageRow }
