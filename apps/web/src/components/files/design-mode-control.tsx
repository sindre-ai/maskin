import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/cn'
import { Crosshair, MousePointer2 } from 'lucide-react'

// Copy for the two modes of the file viewer's design mode. The same words are the tooltips, the
// hint on the stage and the labels read aloud, so they live in one place.
export const BROWSE_HINT = 'Browse mode: use the mockup'
export const REVIEW_HINT = 'Review mode: click an element to mark it'
export const ALT_HINT = 'Hold Alt to click through'
export const ALT_HELD_HINT = 'Release Alt to mark again'

/** What the hint on the stage says. Alt and Shift only matter in Review (Alt held). */
export function designModeHint(review: boolean, alt: boolean): string {
	if (!review) return BROWSE_HINT
	return alt ? ALT_HELD_HINT : `${REVIEW_HINT}. ${ALT_HINT}.`
}

/** The stage's one-line hint, kept for people who use a pointer and a keyboard. Not shown on touch. */
export function DesignModeHint({
	review,
	alt,
	className,
}: {
	review: boolean
	alt: boolean
	className?: string
}) {
	return (
		<output
			aria-live="polite"
			data-testid="design-mode-hint"
			className={cn(
				'rounded-md border border-border bg-popover/90 px-2 py-1 text-xs text-muted-foreground shadow-sm',
				className,
			)}
		>
			{designModeHint(review, alt)}
		</output>
	)
}

function Kbd({ children }: { children: string }) {
	return (
		<kbd className="rounded border border-border bg-secondary px-1 py-0.5 font-mono text-[10px] font-semibold leading-none text-muted-foreground">
			{children}
		</kbd>
	)
}

/**
 * Browse and Review as one control: the current mode is always visible, with its label at every
 * width. Browse lets the mockup work as built; Review marks elements. The keys B and R, and Esc
 * for Browse, are bound by the viewer page, and show as hints in the tooltips.
 */
export function DesignModeControl({
	review,
	onChange,
	reviewDisabled = false,
}: {
	review: boolean
	onChange: (review: boolean) => void
	// A reader who cannot write has nothing to mark, so Review is off for them.
	reviewDisabled?: boolean
}) {
	const items = [
		{ value: false, label: 'Browse', hint: BROWSE_HINT, key: 'B', Icon: MousePointer2 },
		{ value: true, label: 'Review', hint: REVIEW_HINT, key: 'R', Icon: Crosshair },
	] as const
	return (
		<TooltipProvider delayDuration={300}>
			{/* biome-ignore lint/a11y/useSemanticElements: a pair of toggle buttons, not a fieldset */}
			<div
				role="group"
				aria-label="Mode"
				data-testid="design-mode-control"
				className="inline-flex overflow-hidden rounded-lg border border-border"
			>
				{items.map(({ value, label, hint, key, Icon }) => {
					const on = review === value
					const disabled = value && reviewDisabled
					return (
						<Tooltip key={label}>
							<TooltipTrigger asChild>
								<Button
									type="button"
									variant="outline"
									size="sm"
									aria-pressed={on}
									disabled={disabled}
									onClick={() => onChange(value)}
									className={cn(
										'h-8 gap-1.5 rounded-none border-0 px-2.5 max-md:h-11 max-md:min-w-11',
										value && 'border-l border-border',
										on
											? 'bg-brand-subtle text-brand-subtle-foreground hover:bg-brand-subtle'
											: 'text-muted-foreground',
									)}
								>
									<Icon size={14} aria-hidden="true" />
									<span>{label}</span>
									<span className="max-md:hidden">
										<Kbd>{key}</Kbd>
									</span>
								</Button>
							</TooltipTrigger>
							<TooltipContent className="flex items-center gap-2">
								<span>{hint}</span>
								<Kbd>{key}</Kbd>
							</TooltipContent>
						</Tooltip>
					)
				})}
			</div>
		</TooltipProvider>
	)
}
