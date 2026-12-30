import { usePlanPercentEnabled } from '@/components/billing/plan-percent-context'
import { Skeleton } from '@/components/shared/loading-skeleton'
import { MiniBarChart } from '@/components/shared/mini-bar-chart'
import { Button } from '@/components/ui/button'
import { useBillingUsage } from '@/hooks/use-billing'
import { pickBucket, useSessionUsage } from '@/hooks/use-session-usage'
import type { ActorResponse, SessionUsageResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import i18n from '@/lib/i18n'
import { costPercentOfPlan, formatPlanPercent } from '@/lib/plan-usage'
import { uiLocale } from '@/lib/ui-language'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

type Preset = '24h' | '7d' | '30d' | '90d' | 'all'

const DAY_MS = 86_400_000
const PRESETS: { id: Preset; labelKey: string; days: number | 'all' }[] = [
	{ id: '24h', labelKey: 'usage.preset.24h', days: 1 },
	{ id: '7d', labelKey: 'usage.preset.7d', days: 7 },
	{ id: '30d', labelKey: 'usage.preset.30d', days: 30 },
	{ id: '90d', labelKey: 'usage.preset.90d', days: 90 },
	{ id: 'all', labelKey: 'usage.preset.all', days: 'all' },
]

const CHART_LABEL_KEY_BY_PRESET: Record<Preset, string> = {
	'24h': 'usage.tokensChart.24h',
	'7d': 'usage.tokensChart.7d',
	'30d': 'usage.tokensChart.30d',
	'90d': 'usage.tokensChart.90d',
	all: 'usage.tokensChart.all',
}

const PERCENT_CHART_LABEL_KEY_BY_PRESET: Record<Preset, string> = {
	'24h': 'usage.planChart.24h',
	'7d': 'usage.planChart.7d',
	'30d': 'usage.planChart.30d',
	'90d': 'usage.planChart.90d',
	all: 'usage.planChart.all',
}

/** Trailing-30-day window the budget reads, independent of the selected period. */
const BUDGET_WINDOW_DAYS = 30

// Built per call so a language change shows at once.
const compact = {
	format: (value: number) =>
		new Intl.NumberFormat(uiLocale('en-US'), {
			notation: 'compact',
			maximumFractionDigits: 1,
		}).format(value),
}
const full = { format: (value: number) => new Intl.NumberFormat(uiLocale('en-US')).format(value) }

function presetRange(preset: Preset, createdAt?: string | null): { from: Date; to: Date } {
	const to = new Date()
	if (preset === 'all') {
		const parsed = createdAt ? new Date(createdAt) : null
		const fromMs =
			parsed && Number.isFinite(parsed.getTime()) ? parsed.getTime() : to.getTime() - 30 * DAY_MS
		const from = new Date(Math.min(fromMs, to.getTime() - DAY_MS))
		return { from, to }
	}
	const days = PRESETS.find((p) => p.id === preset)?.days
	const span = typeof days === 'number' ? days : 30
	return { from: new Date(to.getTime() - span * DAY_MS), to }
}

function priorRange(range: { from: Date; to: Date }): { from: Date; to: Date } {
	const span = range.to.getTime() - range.from.getTime()
	return { from: new Date(range.from.getTime() - span), to: new Date(range.from.getTime()) }
}

function totalTokens(totals: SessionUsageResponse['totals'] | undefined): number {
	if (!totals) return 0
	return totals.input_tokens + totals.output_tokens + totals.cache_tokens
}

function formatDelta(
	current: number,
	prior: number,
): { text: string; tone: 'up' | 'down' | 'flat' } {
	if (prior === 0) {
		if (current === 0) return { text: '±0%', tone: 'flat' }
		return { text: i18n.t('agents:usage.deltaNew'), tone: 'up' }
	}
	const pct = ((current - prior) / prior) * 100
	if (Math.abs(pct) < 1) return { text: '±0%', tone: 'flat' }
	const sign = pct > 0 ? '+' : '−'
	return { text: `${sign}${Math.round(Math.abs(pct))}%`, tone: pct > 0 ? 'up' : 'down' }
}

function formatPeriodStart(from: Date, bucket: 'hour' | 'day' | 'week'): string {
	if (bucket === 'hour') {
		return i18n.t('agents:usage.since', {
			when: from.toLocaleTimeString(uiLocale(), { hour: 'numeric', minute: '2-digit' }),
		})
	}
	return i18n.t('agents:usage.since', {
		when: from.toLocaleDateString(uiLocale(), { month: 'short', day: 'numeric' }),
	})
}

function formatAverage(count: number, buckets: number, unit: 'tokens' | 'sessions'): string {
	const key = unit === 'tokens' ? 'agents:usage.avg.tokens' : 'agents:usage.avg.sessions'
	if (buckets === 0) return i18n.t(key, { value: full.format(0) })
	const per = count / buckets
	return i18n.t(key, { value: compact.format(per) })
}

/**
 * Monthly token cap, read from the agent's free-form `llm_config`. Nothing in
 * the web app writes it yet — `updateActorSchema`'s `llmConfigSchema` strips
 * unknown keys, so a cap set from here would be silently dropped by the API.
 * The read side is live so the bar and label reflect a cap the moment one
 * exists (mockup 2395–2410).
 */
export function readTokenBudget(llmConfig: Record<string, unknown> | null): number | null {
	const raw = llmConfig?.token_budget_month
	const value = typeof raw === 'string' ? Number(raw) : raw
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
	return value
}

export function describeBudget(monthTokens: number, budget: number | null): string {
	if (budget === null) {
		return i18n.t('agents:usage.budget.noCap', { value: compact.format(monthTokens) })
	}
	if (monthTokens > budget) {
		return i18n.t('agents:usage.budget.over', { value: compact.format(monthTokens) })
	}
	return i18n.t('agents:usage.budget.used', { percent: Math.round((monthTokens / budget) * 100) })
}

const DELTA_TONE_CLASS: Record<'up' | 'down' | 'flat', string> = {
	up: 'text-success',
	down: 'text-error',
	flat: 'text-muted-foreground',
}

export function AgentUsageBlock({
	agent,
	workspaceId,
}: {
	agent: ActorResponse
	workspaceId: string
}) {
	const { t } = useTranslation('agents')
	const [preset, setPreset] = useState<Preset>('30d')
	const range = useMemo(() => presetRange(preset, agent.createdAt), [preset, agent.createdAt])
	// Fixed trailing-30-day window so switching the period tab never changes the
	// budget reading.
	const budgetRange = useMemo(() => {
		const to = new Date()
		return { from: new Date(to.getTime() - BUDGET_WINDOW_DAYS * DAY_MS), to }
	}, [])
	const prior = useMemo(() => priorRange(range), [range])
	const bucket = useMemo(() => pickBucket(range.from.getTime(), range.to.getTime()), [range])

	const currentQuery = useSessionUsage(workspaceId, agent.id, range.from, range.to)
	const priorQuery = useSessionUsage(workspaceId, agent.id, prior.from, prior.to)
	const budgetQuery = useSessionUsage(workspaceId, agent.id, budgetRange.from, budgetRange.to)

	// With the percent display on, the agent's usage reads as a share of the plan's limit.
	// No token count and no token budget row appear anywhere in that view.
	const percentOn = usePlanPercentEnabled()
	const { data: billing } = useBillingUsage(workspaceId)
	const capCents = billing?.hard_cap_usd_cents ?? null
	const planPercent = (costUsd: number) => costPercentOfPlan(costUsd, capCents)

	const budget = percentOn ? null : readTokenBudget(agent.llm_config)
	const monthTokens = totalTokens(budgetQuery.data?.totals)

	const currentTokens = totalTokens(currentQuery.data?.totals)
	const priorTokens = totalTokens(priorQuery.data?.totals)
	const currentSessions = currentQuery.data?.totals.session_count ?? 0
	const priorSessions = priorQuery.data?.totals.session_count ?? 0

	const currentCost = currentQuery.data?.totals.total_cost_usd ?? 0
	const priorCost = priorQuery.data?.totals.total_cost_usd ?? 0
	const tokenDelta = percentOn
		? formatDelta(currentCost, priorCost)
		: formatDelta(currentTokens, priorTokens)
	const sessionDelta = formatDelta(currentSessions, priorSessions)

	const bucketCount = Math.max(1, Math.round((range.to.getTime() - range.from.getTime()) / DAY_MS))

	const tokenBars = useMemo(() => {
		const buckets = currentQuery.data?.buckets ?? []
		if (percentOn) {
			return buckets.map((b) => ({
				value: b.total_cost_usd,
				label: t('usage.bar.plan', {
					date: new Date(b.bucket).toLocaleDateString(uiLocale()),
					value: formatPlanPercent(costPercentOfPlan(b.total_cost_usd, capCents)),
				}),
			}))
		}
		return buckets.map((b) => ({
			value: b.input_tokens + b.output_tokens + b.cache_tokens,
			label: t('usage.bar.tokens', {
				date: new Date(b.bucket).toLocaleDateString(uiLocale()),
				value: full.format(b.input_tokens + b.output_tokens + b.cache_tokens),
			}),
		}))
	}, [currentQuery.data, percentOn, capCents, t])

	const sessionBars = useMemo(() => {
		const buckets = currentQuery.data?.buckets ?? []
		return buckets.map((b) => ({
			value: b.session_count,
			label: t('usage.bar.sessions', {
				date: new Date(b.bucket).toLocaleDateString(uiLocale()),
				count: b.session_count,
			}),
		}))
	}, [currentQuery.data, t])

	const periodStart = formatPeriodStart(range.from, bucket)
	const isLoading = currentQuery.isLoading

	return (
		<section
			aria-label={t('usage.title')}
			className="overflow-hidden rounded-xl border border-border bg-card"
		>
			<div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
				<span className="eyebrow">{t('usage.title')}</span>
				<div className="ml-auto inline-flex items-center gap-1 rounded-md bg-muted p-0.5">
					{PRESETS.map((p) => (
						<Button
							key={p.id}
							type="button"
							size="sm"
							variant={preset === p.id ? 'default' : 'ghost'}
							className="h-6 rounded px-2.5 text-[11px]"
							aria-pressed={preset === p.id}
							onClick={() => setPreset(p.id)}
						>
							{t(p.labelKey)}
						</Button>
					))}
				</div>
			</div>

			<div className="grid grid-cols-1 md:grid-cols-2">
				<UsageColumn
					title={percentOn ? t('usage.ofPlanUsed') : t('usage.tokensUsed')}
					isLoading={isLoading}
					total={currentTokens}
					totalText={percentOn ? formatPlanPercent(planPercent(currentCost)) : undefined}
					delta={tokenDelta}
					bars={tokenBars}
					chartLabel={t(
						(percentOn ? PERCENT_CHART_LABEL_KEY_BY_PRESET : CHART_LABEL_KEY_BY_PRESET)[preset],
					)}
					periodStart={periodStart}
					averageLine={
						percentOn
							? t('usage.avg.plan', {
									value: formatPlanPercent(planPercent(currentCost / bucketCount)),
								})
							: formatAverage(currentTokens, bucketCount, 'tokens')
					}
					budget={percentOn ? undefined : { cap: budget, monthTokens }}
					className="border-b border-border md:border-b-0 md:border-r"
				/>
				<UsageColumn
					title={t('usage.sessions')}
					isLoading={isLoading}
					total={currentSessions}
					delta={sessionDelta}
					bars={sessionBars}
					chartLabel={t('usage.sessionsChart')}
					periodStart={periodStart}
					averageLine={formatAverage(currentSessions, bucketCount, 'sessions')}
				/>
			</div>
		</section>
	)
}

function UsageColumn({
	title,
	isLoading,
	total,
	totalText,
	delta,
	bars,
	chartLabel,
	periodStart,
	averageLine,
	budget,
	className,
}: {
	title: string
	isLoading: boolean
	total: number
	/** Replaces the formatted total when the column shows something other than a count. */
	totalText?: string
	delta: { text: string; tone: 'up' | 'down' | 'flat' }
	bars: { value: number; label: string }[]
	chartLabel: string
	periodStart: string
	averageLine: string
	budget?: { cap: number | null; monthTokens: number }
	className?: string
}) {
	const { t } = useTranslation('agents')
	return (
		<div className={cn('flex flex-col gap-3 px-4 py-4', className)}>
			<div className="flex items-baseline gap-2">
				{isLoading ? (
					<Skeleton className="h-6 w-20" />
				) : (
					<span className="text-xl font-semibold tabular-nums tracking-tight text-foreground">
						{totalText ?? full.format(total)}
					</span>
				)}
				<span className="text-xs text-muted-foreground">{title}</span>
				<span
					className={cn('ml-auto text-xs font-medium tabular-nums', DELTA_TONE_CLASS[delta.tone])}
					aria-label={t('usage.deltaLabel', { delta: delta.text })}
				>
					{delta.text}
				</span>
			</div>

			<div>
				<div className="eyebrow mb-1.5">{chartLabel}</div>
				{isLoading ? (
					<Skeleton className="h-12 w-full" />
				) : bars.length === 0 ? (
					<div className="flex h-12 items-center text-xs text-muted-foreground">
						{t('usage.empty')}
					</div>
				) : (
					<MiniBarChart bars={bars} aria-label={t('usage.overTime', { title })} />
				)}
			</div>

			<div className="flex items-center text-[10px] text-muted-foreground">
				<span>{periodStart}</span>
				<span className="ml-auto tabular-nums">{averageLine}</span>
			</div>

			{budget && <BudgetRow cap={budget.cap} monthTokens={budget.monthTokens} />}
		</div>
	)
}

/**
 * Monthly token budget (mockup 2395–2410) — a utilisation bar plus a plain-
 * language reading. `bg-accent` is never used on a text-free bar; see
 * `.claude/rules/known-pitfalls.md`.
 */
function BudgetRow({ cap, monthTokens }: { cap: number | null; monthTokens: number }) {
	const ratio = cap === null ? 0 : Math.min(1, monthTokens / cap)
	const over = cap !== null && monthTokens > cap
	const near = cap !== null && !over && ratio >= 0.8
	const barClass = over ? 'bg-error' : near ? 'bg-warning' : 'bg-muted-foreground'
	const labelClass = over ? 'text-error' : near ? 'text-warning' : 'text-muted-foreground'

	return (
		<div className="mt-1 flex flex-col gap-2 border-t border-border pt-3">
			<div className="h-1 w-full overflow-hidden rounded-full bg-muted">
				<span
					aria-hidden
					className={cn('block h-1 rounded-full transition-[width] duration-150', barClass)}
					style={{ width: `${Math.round((over ? 1 : ratio) * 100)}%` }}
				/>
			</div>
			<span className={cn('text-[10.5px] font-medium', labelClass)}>
				{describeBudget(monthTokens, cap)}
			</span>
		</div>
	)
}
