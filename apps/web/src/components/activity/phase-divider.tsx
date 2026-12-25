import { statusLabel } from '@/lib/constants'
import { uiLocale } from '@/lib/ui-language'
import { useTranslation } from 'react-i18next'

interface PhaseDividerProps {
	status: string
	startedAt: string | null
	isOpen: boolean
	onToggle: () => void
}

function formatPhaseDate(value: string | null): string | null {
	if (!value) return null
	const date = new Date(value)
	if (Number.isNaN(date.getTime())) return null
	// Built per call so a language switch changes the date at once.
	return new Intl.DateTimeFormat(uiLocale(), {
		weekday: 'long',
		month: 'long',
		day: 'numeric',
	}).format(date)
}

/**
 * The boundary between two phases of an object's life (mockup 1226–1233): the
 * status it entered, the day it entered it, then a rule running out to the
 * right. It reads as a chapter heading, so the label leads the row rather than
 * sitting centred between two rules.
 */
export function PhaseDivider({ status, startedAt, isOpen, onToggle }: PhaseDividerProps) {
	useTranslation('objects')
	const formattedDate = formatPhaseDate(startedAt)
	const label = statusLabel(status).toLowerCase()

	return (
		<button
			type="button"
			onClick={onToggle}
			aria-expanded={isOpen}
			className="relative z-[2] flex w-full cursor-pointer items-center gap-[9px] bg-background pb-[5px] pt-2 text-left"
		>
			<span className="shrink-0 font-mono text-[9.5px] font-bold uppercase tracking-[0.11em] text-muted-foreground">
				{label}
			</span>
			{formattedDate && (
				<span className="shrink-0 text-[10.5px] text-border-strong">{formattedDate}</span>
			)}
			<span aria-hidden="true" className="h-px flex-1 bg-muted" />
		</button>
	)
}
