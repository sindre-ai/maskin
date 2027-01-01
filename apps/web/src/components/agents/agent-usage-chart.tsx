import { usePlanPercentEnabled } from '@/components/billing/plan-percent-context'
import { DateRangePicker, type DateRangeValue } from '@/components/shared/date-range-picker'
import { EmptyState } from '@/components/shared/empty-state'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useBillingUsage } from '@/hooks/use-billing'
import { pickBucket, useSessionUsage } from '@/hooks/use-session-usage'
import type { ActorResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { costPercentOfPlan, formatPlanPercent } from '@/lib/plan-usage'
import { uiLocale } from '@/lib/ui-language'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'

type Preset = '24h' | '7d' | '30d' | 'all' | 'custom'

const DAY_MS = 86_400_000
const PRESETS: { id: Preset; labelKey: string }[] = [
	{ id: '24h', labelKey: 'usage.preset.24h' },
	{ id: '7d', labelKey: 'usage.preset.7d' },
	{ id: '30d', labelKey: 'usage.preset.30d' },
	{ id: 'all', labelKey: 'usage.chart.preset.all' },
	{ id: 'custom', labelKey: 'usage.chart.preset.custom' },
]

function presetRange(preset: Exclude<Preset, 'custom'>, agentCreatedAt?: string): DateRangeValue {
	const to = new Date()
	if (preset === 'all') {
		// Floor `from` to at least one day before `to` so the backend's
		// `to > from` guard always passes — even for brand-new agents with a
		// near-`now` createdAt or a missing/invalid timestamp.
		const parsed = agentCreatedAt ? new Date(agentCreatedAt) : null
		const fromMs = parsed && Number.isFinite(parsed.getTime()) ? parsed.getTime() : to.getTime()
		const from = new Date(Math.min(fromMs, to.getTime() - DAY_MS))
		return { from, to }
	}
	const days = preset === '24h' ? 1 : preset === '7d' ? 7 : 30
	const from = new Date(to.getTime() - days * DAY_MS)
	return { from, to }
}

// Built per call so a language change shows at once.
const fullNumber = {
	format: (value: number) => new Intl.NumberFormat(uiLocale('en-US')).format(value),
}
const compactCurrency = {
	format: (value: number) =>
		new Intl.NumberFormat(uiLocale('en-US'), {
			style: 'currency',
			currency: 'USD',
			notation: 'compact',
			maximumFractionDigits: 1,
		}).format(value),
}
const currency = {
	format: (value: number) =>
		new Intl.NumberFormat(uiLocale('en-US'), {
			style: 'currency',
			currency: 'USD',
			minimumFractionDigits: 2,
			maximumFractionDigits: 4,
		}).format(value),
}

function formatBucketLabel(iso: string, bucket: 'hour' | 'day' | 'week'): string {
	const d = new Date(iso)
	if (bucket === 'hour') {
		return d.toLocaleTimeString(uiLocale(), { hour: 'numeric' })
	}
	return d.toLocaleDateString(uiLocale(), { month: 'short', day: 'numeric' })
}

export function AgentUsageChart({
	agent,
	workspaceId,
}: {
	agent: ActorResponse
	workspaceId: string
}) {
	const { t } = useTranslation('agents')
	const [preset, setPreset] = useState<Preset>('30d')
	const [customRange, setCustomRange] = useState<DateRangeValue>(() =>
		presetRange('30d', agent.createdAt ?? undefined),
	)

	const range: DateRangeValue = useMemo(() => {
		if (preset === 'custom') return customRange
		return presetRange(preset, agent.createdAt ?? undefined)
	}, [preset, customRange, agent.createdAt])

	const { data, isLoading, error } = useSessionUsage(workspaceId, agent.id, range.from, range.to)
	// With the percent display on, the cost is shown as a share of the plan's limit, never in dollars.
	const percentOn = usePlanPercentEnabled()
	const { data: billing } = useBillingUsage(workspaceId)
	const capCents = billing?.hard_cap_usd_cents ?? null

	const chartBucket = useMemo(() => pickBucket(range.from.getTime(), range.to.getTime()), [range])

	const chartData = useMemo(() => {
		if (!data) return []
		return data.buckets.map((b) => ({
			bucket: b.bucket,
			label: formatBucketLabel(b.bucket, chartBucket),
			cost: percentOn
				? Math.round((costPercentOfPlan(b.total_cost_usd, capCents) ?? 0) * 10) / 10
				: b.total_cost_usd,
		}))
	}, [data, chartBucket, percentOn, capCents])

	const totals = data?.totals

	return (
		<div className="mb-6">
			<div className="flex items-center justify-between mb-3">
				<h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
					{t('usage.title')}
				</h3>
			</div>

			<div className="flex flex-wrap items-center gap-2 mb-4">
				{PRESETS.filter((p) => p.id !== 'custom').map((p) => (
					<Button
						key={p.id}
						variant={preset === p.id ? 'default' : 'outline'}
						size="sm"
						onClick={() => setPreset(p.id)}
					>
						{t(p.labelKey)}
					</Button>
				))}
				<DateRangePicker
					value={range}
					onChange={(r) => {
						setCustomRange(r)
						setPreset('custom')
					}}
					className={cn(preset === 'custom' && 'border-foreground')}
				/>
			</div>

			<div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-4">
				<Stat
					label={percentOn ? t('usage.chart.planUsed') : t('usage.chart.totalCost')}
					value={
						totals
							? percentOn
								? formatPlanPercent(costPercentOfPlan(totals.total_cost_usd, capCents))
								: currency.format(totals.total_cost_usd)
							: '—'
					}
					loading={isLoading}
				/>
				<Stat
					label={t('usage.chart.sessions')}
					value={totals ? fullNumber.format(totals.session_count) : '—'}
					loading={isLoading}
				/>
			</div>

			{isLoading ? (
				<Skeleton className="h-56 w-full" />
			) : error ? (
				<EmptyState
					title={t('usage.chart.loadError')}
					description={error instanceof Error ? error.message : undefined}
				/>
			) : chartData.length === 0 ? (
				<EmptyState
					title={t('usage.chart.emptyTitle')}
					description={percentOn ? t('usage.chart.emptyPlan') : t('usage.chart.emptyCost')}
				/>
			) : (
				<div className="h-56 w-full">
					<ResponsiveContainer>
						<BarChart data={chartData} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
							<CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
							<XAxis
								dataKey="label"
								tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
								tickLine={false}
								axisLine={false}
							/>
							<YAxis
								tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
								tickLine={false}
								axisLine={false}
								tickFormatter={(v: number) => (percentOn ? `${v}%` : compactCurrency.format(v))}
								width={48}
							/>
							<Tooltip
								cursor={{ fill: 'var(--muted)', opacity: 0.4 }}
								contentStyle={{
									background: 'var(--popover)',
									border: '1px solid var(--border)',
									borderRadius: 6,
									fontSize: 12,
								}}
								labelStyle={{ color: 'var(--muted-foreground)', fontSize: 11 }}
								formatter={(value) =>
									percentOn
										? [`${Number(value)}%`, t('usage.chart.planUsed')]
										: [currency.format(Number(value)), t('usage.chart.cost')]
								}
							/>
							<Bar dataKey="cost" fill="var(--primary)" radius={[3, 3, 0, 0]} maxBarSize={32} />
						</BarChart>
					</ResponsiveContainer>
				</div>
			)}
		</div>
	)
}

function Stat({ label, value, loading }: { label: string; value: string; loading: boolean }) {
	return (
		<div className="rounded-md border bg-card p-3">
			<div className="text-[11px] uppercase tracking-wider text-muted-foreground">{label}</div>
			{loading ? (
				<Skeleton className="h-5 w-16 mt-1" />
			) : (
				<div className="text-lg font-medium tabular-nums mt-0.5">{value}</div>
			)}
		</div>
	)
}
