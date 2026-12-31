import { Button } from '@/components/ui/button'
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { PILL_TRIGGER_CLASS } from '@/components/ui/select'
import { cn } from '@/lib/cn'
import type { TFunction } from 'i18next'
import { ChevronDown, ListFilter } from 'lucide-react'
import { useTranslation } from 'react-i18next'

export type ChatsFilter = 'all' | 'unread' | 'pinned' | 'archived' | 'threads'

export const CHATS_FILTERS: Array<{ value: ChatsFilter; labelKey: string }> = [
	{ value: 'all', labelKey: 'chatsFilterMenu.all' },
	{ value: 'unread', labelKey: 'chatsFilterMenu.unread' },
	{ value: 'pinned', labelKey: 'chatsFilterMenu.pinned' },
	{ value: 'archived', labelKey: 'chatsFilterMenu.archived' },
	{ value: 'threads', labelKey: 'chatsFilterMenu.threads' },
]

export function chatsFilterLabel(filter: ChatsFilter, t: TFunction): string {
	return t(CHATS_FILTERS.find((f) => f.value === filter)?.labelKey ?? 'chatsFilterMenu.all')
}

/**
 * The Chats screen's header action (mockup 196–206): an unlabelled `···`
 * that stays out of the way while the list is unfiltered, and grows the
 * active filter's name beside the glyph once it leaves "All" — so the
 * narrowed state is readable without opening the menu. The icon-plus-"Filter"
 * button it replaced competed with the split New button for the same row.
 */
export function ChatsFilterMenu({
	value,
	onChange,
	iconOnly,
}: {
	value: ChatsFilter
	onChange: (value: ChatsFilter) => void
	/** The v3 list head: a 32px round filter icon instead of the labelled pill. */
	iconOnly?: boolean
}) {
	const { t } = useTranslation('chats')
	const isFiltered = value !== 'all'
	const filterLabel = chatsFilterLabel(value, t)
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				{iconOnly ? (
					<Button
						type="button"
						variant="ghost"
						size="icon"
						title={t('chatsFilterMenu.filterTitle', { filter: filterLabel })}
						className={cn(
							'size-8 rounded-full bg-background shadow-[inset_0_0_0_1px_var(--border)] hover:bg-secondary',
							isFiltered && 'bg-secondary shadow-[inset_0_0_0_1px_var(--border-strong)]',
						)}
						aria-label={t('chatsFilterMenu.filterConversations', { filter: filterLabel })}
					>
						<ListFilter className="size-3.5" aria-hidden />
					</Button>
				) : (
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className={cn(
							PILL_TRIGGER_CLASS,
							'inline-flex hover:bg-background',
							isFiltered && 'border-border-strong',
						)}
						aria-label={t('chatsFilterMenu.filterConversations', { filter: filterLabel })}
					>
						<span className="whitespace-nowrap">
							{isFiltered ? filterLabel : t('chatsFilterMenu.allChats')}
						</span>
						<ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
					</Button>
				)}
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-44">
				<DropdownMenuRadioGroup
					value={value}
					onValueChange={(next) => onChange(next as ChatsFilter)}
				>
					{CHATS_FILTERS.map((f) => (
						<DropdownMenuRadioItem key={f.value} value={f.value}>
							{t(f.labelKey)}
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}
