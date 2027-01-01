import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import type { BetStatusResult, BetStatusState } from '@/lib/bet-status'
import { cn } from '@/lib/cn'
import i18n from '@/lib/i18n'
import { Link } from '@tanstack/react-router'
import { Check } from 'lucide-react'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'

const STATE_LABEL: Record<BetStatusState, string> = {
	waiting_on_human: 'shared.indicator.row.waiting_on_human',
	progressing: 'shared.indicator.row.progressing',
	stalled: 'shared.indicator.row.stalled',
	idle: 'shared.indicator.row.idle',
	done: 'mergechat.indicator.row.done',
}

const CHIP_LABEL: Record<BetStatusState, string> = {
	waiting_on_human: 'shared.indicator.chip.waiting_on_human',
	progressing: 'shared.indicator.chip.progressing',
	stalled: 'shared.indicator.chip.stalled',
	idle: 'shared.indicator.chip.idle',
	done: 'mergechat.indicator.chip.done',
}

export const DOT_COLOR: Record<BetStatusState, string> = {
	waiting_on_human: 'bg-error',
	progressing: 'bg-success animate-pulse',
	stalled: 'bg-warning',
	idle: 'bg-muted-foreground opacity-70',
	done: 'bg-success',
}

export const ROW_TEXT: Record<BetStatusState, string> = {
	waiting_on_human: 'text-status-blocked-text font-semibold',
	progressing: 'text-status-active-text',
	stalled: 'text-status-in_review-text',
	idle: 'text-muted-foreground',
	done: 'text-status-done-text',
}

const CHIP_BG: Record<BetStatusState, string> = {
	waiting_on_human: 'bg-status-blocked-bg text-status-blocked-text',
	progressing: 'bg-status-active-bg text-status-active-text',
	stalled: 'bg-status-in_review-bg text-status-in_review-text',
	idle: 'bg-transparent text-muted-foreground',
	done: 'bg-status-done-bg text-status-done-text',
}

// Work-state mode (work-state-roll-up flag on): the same enum value reads "working" and the dot is
// static. Off, nothing below applies and the chip renders exactly as before.
export function rowLabel(result: BetStatusResult): string {
	if (result.workState && result.state === 'progressing') {
		return i18n.t('mergechat.indicator.working', { ns: 'leftovers' })
	}
	return i18n.t(STATE_LABEL[result.state], { ns: 'leftovers' })
}

// Row variant — dot + lowercase word. Used inline in the objects-overview Title cell.
// No background; `waiting` is louder (semibold + red halo on the dot).
export function IndicatorBadgeRow({
	result,
	className,
}: {
	result: BetStatusResult
	className?: string
}) {
	const { t } = useTranslation('leftovers')
	const state = result.state
	const label = rowLabel(result)
	const staticDot = result.workState && state === 'progressing'
	return (
		<span
			className={cn(
				'inline-flex min-w-0 items-center gap-1.5 text-xs leading-none',
				ROW_TEXT[state],
				className,
			)}
			aria-label={
				result.mutedLine
					? t('mergechat.indicator.workState', { label, line: result.mutedLine })
					: t('shared.indicator.status', { status: label })
			}
		>
			{result.workState && state === 'done' ? (
				<Check aria-hidden="true" className="h-3 w-3 shrink-0" />
			) : (
				<span
					aria-hidden="true"
					className={cn(
						'inline-block h-2 w-2 shrink-0 rounded-full',
						staticDot ? 'bg-success' : DOT_COLOR[state],
						state === 'waiting_on_human' && 'ring-2 ring-error/25',
					)}
				/>
			)}
			{label}
			{result.workState && result.mutedLine && (
				<span className="truncate font-normal text-muted-foreground">{result.mutedLine}</span>
			)}
		</span>
	)
}

// Chip variant — pill trigger + popover. Used in the bet detail header
// provenance row. Opens on hover (desktop), click (mobile), and keyboard.
export function IndicatorBadgeChip({
	result,
	workspaceId,
	className,
}: {
	result: BetStatusResult
	workspaceId: string
	className?: string
}) {
	const { t } = useTranslation('leftovers')
	const [open, setOpen] = useState(false)
	const state = result.state
	const label = t(CHIP_LABEL[state])

	const handleMouseEnter = useCallback(() => setOpen(true), [])
	const handleMouseLeave = useCallback(() => setOpen(false), [])
	// Click always opens — never toggles. On desktop, hover already opens the
	// popover via mouseenter, so toggling on click would close the just-opened
	// popover (playwright.click fires the pointermove that opens on hover, then
	// the click that would toggle it shut). Close paths: mouseleave from the
	// chip/popover, Escape key, or Radix's own outside-interaction handler.
	const handleClick = useCallback(() => setOpen(true), [])

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverAnchor asChild>
				<button
					type="button"
					className={cn(
						'inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-xs font-medium leading-none transition-colors',
						'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1',
						CHIP_BG[state],
						className,
					)}
					aria-label={t('shared.indicator.status', { status: label })}
					aria-expanded={open}
					aria-haspopup="dialog"
					onClick={handleClick}
					onMouseEnter={handleMouseEnter}
					onMouseLeave={handleMouseLeave}
					onKeyDown={(e) => {
						if (e.key === 'Escape' && open) {
							e.stopPropagation()
							setOpen(false)
						}
					}}
				>
					<span
						aria-hidden="true"
						className={cn(
							'inline-block h-2 w-2 shrink-0 rounded-full',
							DOT_COLOR[state],
							state === 'waiting_on_human' && 'ring-2 ring-error/25',
						)}
					/>
					{label}
				</button>
			</PopoverAnchor>
			<PopoverContent
				align="start"
				sideOffset={6}
				className="w-80 p-3.5"
				onMouseEnter={handleMouseEnter}
				onMouseLeave={handleMouseLeave}
				onOpenAutoFocus={(e) => e.preventDefault()}
			>
				<IndicatorPopoverBody result={result} workspaceId={workspaceId} />
			</PopoverContent>
		</Popover>
	)
}

const HEADER_LABEL: Record<BetStatusState, string> = {
	waiting_on_human: 'shared.indicator.header.waiting_on_human',
	progressing: 'shared.indicator.header.progressing',
	stalled: 'shared.indicator.header.stalled',
	idle: 'shared.indicator.header.idle',
	done: 'mergechat.indicator.header.done',
}

function IndicatorPopoverBody({
	result,
	workspaceId,
}: {
	result: BetStatusResult
	workspaceId: string
}) {
	const { t } = useTranslation('leftovers')
	const { state, pendingAction, decisionsSoFar } = result
	const firstPending = pendingAction?.tasks[0]
	const headerTitle =
		state === 'waiting_on_human' && firstPending?.title
			? t('shared.indicator.waitingTitle', { title: firstPending.title })
			: t(HEADER_LABEL[state])

	if (state === 'idle' && decisionsSoFar.length === 0 && !pendingAction) {
		return (
			<div>
				<div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground mb-1">
					{t('shared.indicator.header.idle')}
				</div>
				<p className="text-xs text-muted-foreground">{t('shared.indicator.idleBody')}</p>
			</div>
		)
	}

	return (
		<div className="space-y-3">
			<div>
				<div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground mb-1">
					{t(HEADER_LABEL[state])}
				</div>
				<h3 className="text-sm font-semibold leading-snug text-foreground">{headerTitle}</h3>
			</div>

			{decisionsSoFar.length > 0 && (
				<div>
					<div className="text-xs font-medium text-foreground mb-1.5">
						{t('shared.indicator.decisionsSoFar')}
					</div>
					<ul className="space-y-1">
						{decisionsSoFar.slice(0, 5).map((d) => (
							<li key={d.taskId} className="flex items-start gap-2 text-xs text-foreground">
								<span aria-hidden="true" className="text-success font-bold leading-tight">
									✓
								</span>
								<span className="min-w-0 flex-1 break-words">
									{d.title ?? t('shared.editableTitle.untitled')}
								</span>
							</li>
						))}
					</ul>
				</div>
			)}

			{pendingAction && firstPending && (
				<div className="border-t border-border pt-3">
					<div className="text-xs font-medium text-foreground mb-1">
						{pendingAction.kind === 'progressing'
							? t('shared.indicator.inFlight')
							: t('shared.indicator.pending')}
					</div>
					<div className="text-xs text-muted-foreground break-words">{firstPending.title}</div>
					<Link
						to="/$workspaceId/objects/$objectId"
						params={{ workspaceId, objectId: firstPending.id }}
						className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-foreground hover:underline"
					>
						{t('shared.indicator.openTask')}
					</Link>
					<div className="mt-2 text-[11px] italic text-muted-foreground">
						{t('shared.indicator.readOnly')}
					</div>
				</div>
			)}
		</div>
	)
}
