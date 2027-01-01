import { MicroHeading } from '@/components/shared/micro-heading'
import type { BetProgress } from '@/lib/bet-status'
import { cn } from '@/lib/cn'
import i18n from '@/lib/i18n'
import { useTranslation } from 'react-i18next'

/** "4 of 9 tasks done", the one sentence both the row bar and the page card read aloud. */
export function betProgressLabel({ done, total }: BetProgress): string {
	return i18n.t('leftovers:mergechat.betProgress.tasksDone', { done, total })
}

function pct(part: number, total: number): string {
	return `${(part / total) * 100}%`
}

/**
 * Bet row progress: a thin bar and "4/9" (tasks done over tasks counted).
 * Renders nothing for a bet with no tasks. Below 640px the bar and the count
 * are hidden: `BetProgressLine` carries "4/9 done" on the row's second line.
 */
export function BetProgressCell({
	progress,
	className,
}: {
	progress: BetProgress
	className?: string
}) {
	if (progress.total === 0) return null
	return (
		<div className={cn('hidden w-[92px] shrink-0 items-center gap-2 sm:flex', className)}>
			<div
				role="img"
				aria-label={betProgressLabel(progress)}
				className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
			>
				<div
					className="h-full rounded-full bg-success"
					style={{ width: pct(progress.done, progress.total) }}
				/>
			</div>
			<span
				aria-hidden="true"
				className="shrink-0 text-[11.5px] tabular-nums text-muted-foreground"
			>
				{progress.done}/{progress.total}
			</span>
		</div>
	)
}

/** The phone version of the row progress: one muted line under the title. */
export function BetProgressLine({ progress }: { progress: BetProgress }) {
	const { t } = useTranslation('leftovers')
	if (progress.total === 0) return null
	return (
		<p className="text-xs leading-snug tabular-nums text-muted-foreground sm:hidden">
			{t('mergechat.betProgress.doneOver', { done: progress.done, total: progress.total })}
		</p>
	)
}

const SEGMENTS = [
	{ key: 'done', label: 'mergechat.betProgress.done', className: 'bg-success' },
	{ key: 'working', label: 'mergechat.betProgress.working', className: 'bg-violet' },
	{ key: 'waiting', label: 'mergechat.betProgress.waiting', className: 'bg-error' },
	{ key: 'stalled', label: 'mergechat.betProgress.stalled', className: 'bg-warning' },
	{
		key: 'notStarted',
		label: 'mergechat.betProgress.notStarted',
		className: 'bg-muted-foreground/30',
	},
] as const

/**
 * The Progress card on the bet page: "4 of 9 tasks done", a stacked bar and a
 * legend. Self-contained, so the page layout decides where it sits. A bet with
 * no tasks shows "No tasks yet"; a bet with every task done shows a full
 * success-colored bar.
 */
export function BetProgressCard({
	progress,
	className,
}: {
	progress: BetProgress
	className?: string
}) {
	const { t } = useTranslation('leftovers')
	return (
		<section
			aria-labelledby="bet-progress-heading"
			className={cn('flex flex-col gap-2', className)}
		>
			<MicroHeading id="bet-progress-heading">{t('mergechat.betProgress.heading')}</MicroHeading>
			{progress.total === 0 ? (
				<p className="text-sm text-muted-foreground">{t('mergechat.betProgress.noTasks')}</p>
			) : (
				<div className="flex flex-col gap-2.5 rounded-lg border border-border bg-card px-4 py-3">
					<p className="text-sm font-medium text-foreground">{betProgressLabel(progress)}</p>
					<div
						role="img"
						aria-label={betProgressLabel(progress)}
						className="flex h-2 w-full overflow-hidden rounded-full bg-muted"
					>
						{SEGMENTS.map(({ key, className: segmentClass }) =>
							progress[key] > 0 ? (
								<div
									key={key}
									className={segmentClass}
									style={{ width: pct(progress[key], progress.total) }}
								/>
							) : null,
						)}
					</div>
					<ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
						{SEGMENTS.map(({ key, label, className: segmentClass }) =>
							progress[key] > 0 ? (
								<li key={key} className="flex items-center gap-1.5">
									<span aria-hidden="true" className={cn('size-2 rounded-full', segmentClass)} />
									{progress[key]} {t(label)}
								</li>
							) : null,
						)}
					</ul>
				</div>
			)}
		</section>
	)
}
