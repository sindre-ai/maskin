import { cn } from '@/lib/cn'
import { startOfDay } from '@/lib/conversation-groups'
import { uiLocale } from '@/lib/ui-language'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'

function formatDayLabel(date: Date, t: TFunction): string {
	const now = new Date()
	const diffDays = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000)
	if (diffDays === 0) return t('messageDivider.today')
	if (diffDays === 1) return t('messageDivider.yesterday')
	return date.toLocaleDateString(uiLocale(), {
		month: 'long',
		day: 'numeric',
		...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
	})
}

/**
 * The hairline rule with a label floating between the two halves — the v2
 * shape for both a day boundary (`date`) and a system message (`label`,
 * mockup line 628). `tone="brand"` is the "new" marker inside a reply thread. One component so
 * they never drift apart.
 */
export function MessageDivider({
	date,
	label,
	tone = 'default',
}: { date?: string | null; label?: string; tone?: 'default' | 'brand' }) {
	const { t } = useTranslation('chats')
	const text = label ?? formatDayLabel(date ? new Date(date) : new Date(), t)
	return (
		<div className="flex items-center gap-2.5 py-2">
			<div className={cn('h-px flex-1', tone === 'brand' ? 'bg-brand/40' : 'bg-border')} />
			<span
				className={cn(
					'shrink-0 text-[10.5px]',
					tone === 'brand'
						? 'rounded-full bg-brand-subtle px-2 py-0.5 font-semibold text-brand-subtle-foreground'
						: 'text-muted-foreground',
				)}
			>
				{text}
			</span>
			<div className={cn('h-px flex-1', tone === 'brand' ? 'bg-brand/40' : 'bg-border')} />
		</div>
	)
}

/** Returns true when `date` falls on a different calendar day than `prevDate`. */
export function isNewDay(date: string | null, prevDate: string | null): boolean {
	if (!prevDate || !date) return true
	const a = new Date(date)
	const b = new Date(prevDate)
	return (
		a.getFullYear() !== b.getFullYear() ||
		a.getMonth() !== b.getMonth() ||
		a.getDate() !== b.getDate()
	)
}
