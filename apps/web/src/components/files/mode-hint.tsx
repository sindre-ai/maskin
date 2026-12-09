export const BROWSE_HINT = 'Browse mode: use the mockup'
export const REVIEW_HINT = 'Hold Alt to click through'

/** One line beside the Browse and Review control that says what the current mode does. */
export function ModeHint({ review }: { review: boolean }) {
	return (
		<span
			aria-live="polite"
			className="mr-1 hidden whitespace-nowrap text-xs text-muted-foreground lg:inline"
			data-testid="mode-hint"
		>
			{review ? REVIEW_HINT : BROWSE_HINT}
		</span>
	)
}
