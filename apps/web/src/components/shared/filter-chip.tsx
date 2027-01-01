import { cn } from '@/lib/cn'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

interface FilterChipProps {
	label: string
	value: string
	onRemove: () => void
	className?: string
	/** Keep the value's own casing (team and agent names) instead of capitalising it. */
	preserveCase?: boolean
	/** The remove button's label, when "Remove {label} filter" does not read right. */
	removeLabel?: string
}

// Tab-style filter chip for surfacing active toolbar filters. Uses the same
// `bg-muted text-foreground font-medium` pattern as FilterTabs' active state —
// one unified pill style for filter state that lives in the page toolbar. The
// bordered `border-accent` style stays reserved for picker toggles inside
// popovers (see DisplayPanel PillButton).
export function FilterChip({
	label,
	value,
	onRemove,
	className,
	preserveCase = false,
	removeLabel,
}: FilterChipProps) {
	const { t } = useTranslation('leftovers')
	return (
		<span
			className={cn(
				'inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-foreground',
				className,
			)}
		>
			<span className="text-muted-foreground">{label}:</span>
			<span className={cn(!preserveCase && 'capitalize')}>{value}</span>
			<button
				type="button"
				aria-label={removeLabel ?? t('shared.filterChip.remove', { label })}
				title={removeLabel ?? t('shared.filterChip.remove', { label })}
				onClick={onRemove}
				className="ml-0.5 -mr-1 rounded-full p-0.5 text-muted-foreground hover:text-foreground transition-colors"
			>
				<X size={12} />
			</button>
		</span>
	)
}
