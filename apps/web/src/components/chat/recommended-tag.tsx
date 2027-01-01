import { cn } from '@/lib/cn'
import { useTranslation } from 'react-i18next'

/**
 * The small "Recommended" pill after an option's label. Display only, and out of the accessible
 * name on purpose: the option button's aria-label is the server's label, which already reads
 * "(Recommended)" when the agent wrote it. `onFill` is for a picked option (primary fill).
 */
export function RecommendedTag({
	onFill = false,
	className,
}: { onFill?: boolean; className?: string }) {
	const { t } = useTranslation('leftovers')
	return (
		<span
			aria-hidden
			data-testid="recommended-tag"
			className={cn(
				'ml-auto shrink-0 whitespace-nowrap rounded-full px-1.5 py-px text-[11px] font-semibold leading-4',
				onFill
					? 'bg-primary-foreground/20 text-primary-foreground'
					: 'bg-brand-subtle text-brand-subtle-foreground',
				className,
			)}
		>
			{t('leftovers:mergechat.recommended')}
		</span>
	)
}
