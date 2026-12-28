import { ActorAvatar } from '@/components/shared/actor-avatar'
import { cn } from '@/lib/cn'
import { type PeriodId, periodMatchesUnit } from '@/lib/flow-period'
import { formatFigure } from '@/lib/format-number'
import { type ActorListItem, type LoopSummary, targetPeriodUnit } from '@maskin/shared'

/**
 * A single row inside the loop-detail `<TargetsAndOwners>` section
 * (bet D5). Renders one loop target: label, actual, target, pace pill, owner
 * avatar. Pace is derived here on render from `actual` / `target` (+ optional
 * `pace_policy`); nothing about it is persisted. Persisting pace would desync
 * on the next write.
 *
 * Copy is verbatim from the SPEC ("Above target" / "On target" / "Behind pace"
 * / "Missed") — if the label reads differently on the surface, the tokens on
 * this component don't match the design bet's ship gate.
 */

export type LoopTarget = NonNullable<LoopSummary['targets']>[number]

export interface PaceVerdict {
	label: 'Above target' | 'On target' | 'Behind pace' | 'Missed'
	/** Tailwind classes for the pill background + text. Kept in sync with the
	 *  amber / green / grey palette v4 uses on `loop-pill.ts`. */
	pillClass: string
	/** aria-label extension: `"Behind pace — 6 of 8"` — SPEC a11y detail. */
	description: string
}

/**
 * Pace pills carry their own success/warning/destructive tokens rather than
 * borrowing the status palette. The status tokens are not ordered by
 * good-to-bad — `--st-opportunity-*` (used for "Behind pace") and
 * `--st-validated-*` (used for "Above target") are the *same* violet in both
 * light and dark mode, so the one thing the pill exists to say at a glance —
 * am I ahead or behind — did not come through at all. Green / amber / red is
 * the ordering the reader already expects, and both modes define all three.
 */
export function paceVerdict(target: LoopTarget): PaceVerdict {
	const { actual, target: goal, pace_policy } = target
	const isMissed = goal > 0 && actual <= 0
	const ratio = goal !== 0 ? actual / goal : actual > 0 ? 1 : 0
	const numbers = `${formatFigure(actual)} of ${formatFigure(goal)}`

	if (isMissed) {
		return {
			label: 'Missed',
			pillClass: 'bg-destructive/10 text-destructive',
			description: `Missed — ${numbers}`,
		}
	}
	if (ratio >= 1) {
		return {
			label: 'Above target',
			pillClass: 'bg-success/15 text-success',
			description: `Above target — ${numbers}`,
		}
	}
	// `strict` — anything under target reads "Behind pace". `window` — allow
	// a small tolerance (≥ 0.9) as "On target". Default (no policy) mirrors
	// `window`; the bet SPEC leaves the default policy soft on purpose so an
	// early-cycle number doesn't flash red before it's had time to move.
	const onTargetFloor = pace_policy === 'strict' ? 1 : 0.9
	if (ratio >= onTargetFloor) {
		return {
			label: 'On target',
			pillClass: 'bg-success/10 text-success',
			description: `On target — ${numbers}`,
		}
	}
	return {
		label: 'Behind pace',
		pillClass: 'bg-warning/10 text-warning',
		description: `Behind pace — ${numbers}`,
	}
}

export interface TargetCardProps {
	target: LoopTarget
	/** Owner lookup — pass the workspace's `useActors()` result so the avatar
	 *  renders with the actor's real name and identity color; missing owners
	 *  render nothing (the card still shows the pace pill + numbers). */
	owner?: ActorListItem | null
	/** The period the page is showing. With it, a count taken over a different span than the target's own reads as a plain number. */
	period?: PeriodId
}

/**
 * True when this card shows a count for a period that is not the span the target is set for (7 calls
 * today against a target of 40 per week). Only a number counted over the period can mismatch: a
 * hand-typed or checked number ignores the picker. Such a number is not on or behind pace, and
 * scaling the target down would be a guess, so the card shows the count and the target as it is.
 */
export function periodMismatch(target: LoopTarget, period: PeriodId | undefined): boolean {
	return Boolean(period && target.windowed && !periodMatchesUnit(period, targetPeriodUnit(target)))
}

/**
 * The line an agent or person wrote as the source, e.g. "Week of 23 Nov: 2 of 26 kept", so a
 * reader can see when the number was read. Keys like `metric:`, `event:` and `query:` are not for people
 * and show nothing.
 */
export function targetBasis(target: LoopTarget): string | null {
	const text = target.source.trim()
	if (!text || /^(metric|event|query):/i.test(text)) return null
	return text
}

/** A hand-typed number read longer ago than this many days shows its date in amber. */
export const STALE_READ_DAYS = 14

/**
 * "Read 2 Dec" for a hand-typed target whose number was last saved on a known day, and whether
 * that day is more than STALE_READ_DAYS ago. Null for a live-counted target, or when the server
 * sent no date, so a hand-typed number with no known date still falls back to the word "manual".
 */
export function targetReadDate(
	target: LoopTarget,
	now: Date = new Date(),
): { text: string; stale: boolean } | null {
	if (!target.manual || !target.readAt) return null
	const read = new Date(target.readAt)
	if (Number.isNaN(read.getTime())) return null
	const day = read.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
	return {
		text: `Read ${day}`,
		stale: now.getTime() - read.getTime() > STALE_READ_DAYS * 24 * 60 * 60 * 1000,
	}
}

export function TargetCard({ target, owner, period }: TargetCardProps) {
	const verdict = paceVerdict(target)
	const mismatch = periodMismatch(target, period)
	const basis = mismatch
		? `Target ${formatFigure(target.target)} per ${targetPeriodUnit(target)}`
		: targetBasis(target)
	const readDate = targetReadDate(target)
	const percent =
		target.target > 0 ? Math.min(100, Math.max(0, (target.actual / target.target) * 100)) : 0

	return (
		<div
			data-testid="target-card"
			className={cn(
				'flex flex-col gap-2.5 rounded-xl border border-border bg-background px-[18px] py-3.5 shadow-xs',
				'transition-colors duration-150 hover:border-border-strong',
			)}
		>
			<div className="flex items-start justify-between gap-3">
				<span className="line-clamp-2 text-[14px] font-semibold leading-tight text-foreground">
					{target.label}
				</span>
				<span className="flex shrink-0 items-center gap-2">
					{owner && <ActorAvatar id={owner.id} name={owner.name} type={owner.type} size="sm" />}
					{!mismatch && (
						<span
							aria-label={verdict.description}
							className={cn(
								'inline-flex h-[22px] w-fit items-center rounded-full px-2.5',
								'text-[11.5px] font-bold',
								verdict.pillClass,
							)}
						>
							{verdict.label}
						</span>
					)}
				</span>
			</div>
			<p className="text-[26px] font-bold leading-[1.05] tracking-tight text-foreground">
				{mismatch
					? formatFigure(target.actual)
					: `${formatFigure(target.actual)} of ${formatFigure(target.target)}`}
				{target.manual && !readDate && (
					<span
						title="Typed in by hand, not counted live. It can be out of date."
						className="ml-2 align-middle text-[12px] font-medium tracking-normal text-muted-foreground"
					>
						manual
					</span>
				)}
			</p>
			{(basis || (!mismatch && readDate)) && (
				<p className="flex items-baseline gap-1 text-[12px] leading-snug text-muted-foreground">
					{basis && (
						<span data-testid="target-basis" title={basis} className="line-clamp-2 min-w-0">
							{basis}
						</span>
					)}
					{readDate && (
						<span
							data-testid="target-read-date"
							className={cn('shrink-0 whitespace-nowrap', readDate.stale && 'text-warning')}
						>
							{basis && '· '}
							{readDate.text}
						</span>
					)}
				</p>
			)}
			{!mismatch && (
				<div aria-hidden="true" className="h-2 overflow-hidden rounded-full bg-border">
					<div
						className={cn(
							'h-full rounded-full',
							verdict.label === 'Missed'
								? 'bg-destructive'
								: verdict.label === 'Behind pace'
									? 'bg-brand'
									: 'bg-success',
						)}
						// Data-driven width: the one value a Tailwind class cannot carry.
						style={{ width: `${percent}%` }}
					/>
				</div>
			)}
		</div>
	)
}
