import { PeriodPicker } from '@/components/loops/period-picker'
import { TargetCard } from '@/components/loops/target-card'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/cn'
import type { FlowPeriod } from '@/lib/flow-period'
import type { ActorListItem, LoopSummary } from '@maskin/shared'
import { useTranslation } from 'react-i18next'

/**
 * Loop-detail "TARGETS & OWNERS" section (bet D5). Renders one `<TargetCard>`
 * per target on the loop, on a responsive grid that stacks full-width on
 * mobile (≤ 640px) per the SPEC. Rendered only when the loop actually has
 * targets — a loop with `targets: null` (existing loops) reads nothing here.
 *
 * With `period` and `onPeriodChange` the heading carries the period picker, but only when at least
 * one target is counted over the period, so the control never does nothing.
 */
export function TargetsAndOwners({
	loop,
	actors,
	period,
	onPeriodChange,
	loading = false,
	failed = false,
	onRetry,
}: {
	loop: LoopSummary
	actors: ActorListItem[] | undefined
	period?: FlowPeriod
	onPeriodChange?: (period: FlowPeriod) => void
	/** The numbers for the chosen period are on their way: the last ones show faded meanwhile. */
	loading?: boolean
	/** The numbers for the chosen period could not be loaded. */
	failed?: boolean
	onRetry?: () => void
}) {
	const { t } = useTranslation('agents')
	if (!loop.targets || loop.targets.length === 0) return null

	const actorById = new Map<string, ActorListItem>((actors ?? []).map((a) => [a.id, a] as const))
	const showPicker = Boolean(
		period && onPeriodChange && loop.targets.some((target) => target.windowed),
	)

	return (
		<section aria-label={t('flow.targets.aria')}>
			<div className="flex items-center justify-between gap-3">
				<h2 className="px-1 text-[13px] font-semibold text-muted-foreground">
					{t('flow.targets.title')}
				</h2>
				{showPicker && period && onPeriodChange && (
					<PeriodPicker value={period} onChange={onPeriodChange} />
				)}
			</div>
			{failed && (
				<p
					role="alert"
					className="mt-3 flex items-center gap-2 px-1 text-[13px] text-muted-foreground"
				>
					{t('flow.targets.loadFailed')}
					{onRetry && (
						<Button variant="outline" size="sm" onClick={onRetry}>
							{t('flow.targets.tryAgain')}
						</Button>
					)}
				</p>
			)}
			<div
				aria-live="polite"
				aria-busy={loading}
				className={cn(
					'mt-3 grid grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))] gap-3',
					loading && 'animate-pulse opacity-60',
				)}
			>
				{loop.targets.map((target, idx) => (
					<TargetCard
						key={`${target.label}-${idx}`}
						target={target}
						period={period?.id}
						owner={target.ownerActorId ? actorById.get(target.ownerActorId) : undefined}
					/>
				))}
			</div>
		</section>
	)
}
