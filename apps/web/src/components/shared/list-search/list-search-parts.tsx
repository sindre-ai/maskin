import { Button } from '@/components/ui/button'
import { cn } from '@/lib/cn'
import { type ListPill, type Noun, countLine, emptyHint, emptyTitle } from '@/lib/list-search'
import { Search, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

/** The filters inside the field, each a real button that removes itself. Same pill as the Search page, with the @ glyph. */
export function ListSearchPills({
	pills,
	onRemove,
	className,
}: {
	pills: ListPill[]
	onRemove: (pill: ListPill) => void
	className?: string
}) {
	const { t } = useTranslation('leftovers')
	return (
		<>
			{pills.map((pill) => (
				<span
					key={pill.key}
					className={cn(
						'inline-flex h-6 shrink-0 items-center gap-0.5 rounded-md bg-accent pl-2 text-[12.5px] font-semibold text-foreground',
						className,
					)}
				>
					<span aria-hidden="true" className="text-muted-foreground">
						@
					</span>
					{pill.label}
					<button
						type="button"
						aria-label={t('shared.listSearch.removeFilter', { label: pill.label })}
						onClick={() => onRemove(pill)}
						className="grid size-6 place-items-center rounded-md text-muted-foreground transition-colors hover:text-foreground max-[1024.02px]:size-11"
					>
						<X aria-hidden="true" className="size-3" />
					</button>
				</span>
			))}
		</>
	)
}

/** "5 chats" with nothing typed, "2 of 6 items" with words or pills. Said politely to a screen reader. */
export function ListCountLine({
	noun,
	shown,
	total,
	narrowed,
	className,
}: {
	noun: Noun
	shown: number
	total: number
	narrowed: boolean
	className?: string
}) {
	return (
		<p aria-live="polite" className={cn('text-[12.5px] text-muted-foreground', className)}>
			{countLine(noun, shown, total, narrowed)}
		</p>
	)
}

/** The last row of a narrowed list: hands the words and pills to the Search page. */
export function SearchEverythingRow({
	words,
	onClick,
	className,
}: {
	words: string
	onClick: () => void
	className?: string
}) {
	const { t } = useTranslation('leftovers')
	const text = words.trim()
	return (
		<button
			type="button"
			onClick={onClick}
			className={cn(
				'flex w-full items-center gap-3 rounded-md px-2 py-2.5 text-left text-[13px] hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-[1024.02px]:min-h-11',
				className,
			)}
		>
			<Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
			<span className="min-w-0 flex-1">
				<span className="block truncate font-medium text-foreground">
					{text
						? t('shared.listSearch.searchEverythingFor', { text })
						: t('shared.listSearch.searchEverything')}
				</span>
				<span className="block truncate text-[12px] text-muted-foreground">
					{t('shared.listSearch.searchEverythingHint')}
				</span>
			</span>
		</button>
	)
}

/** Nothing matches: says what was searched, the next step, and the way out. */
export function ListEmptyState({
	noun,
	words,
	hasPills,
	onClearFilters,
	onSearchEverything,
}: {
	noun: Noun
	words: string
	hasPills: boolean
	onClearFilters: () => void
	onSearchEverything: () => void
}) {
	const { t } = useTranslation('leftovers')
	return (
		<div className="flex flex-col items-center gap-2 py-9 text-center">
			<p className="text-[13.5px] font-semibold text-foreground">{emptyTitle(noun, words)}</p>
			<p className="max-w-[44ch] text-[12.5px] text-muted-foreground">{emptyHint()}</p>
			<div className="mt-1 flex items-center gap-2">
				{hasPills ? (
					<Button type="button" size="sm" variant="outline" onClick={onClearFilters}>
						{t('shared.listSearch.clearFilters')}
					</Button>
				) : null}
				<Button type="button" size="sm" variant="outline" onClick={onSearchEverything}>
					{t('shared.listSearch.searchEverything')}
				</Button>
			</div>
		</div>
	)
}

/** The search asked the server and it failed: words and pills are kept. */
export function ListSearchError({ onRetry }: { onRetry: () => void }) {
	const { t } = useTranslation('leftovers')
	return (
		<div role="alert" className="flex flex-col items-center gap-2 py-9 text-center">
			<p className="text-[13.5px] font-semibold text-foreground">
				{t('shared.listSearch.failedTitle')}
			</p>
			<p className="max-w-[44ch] text-[12.5px] text-muted-foreground">
				{t('shared.listSearch.failedHint')}
			</p>
			<Button type="button" size="sm" variant="outline" onClick={onRetry}>
				{t('shared.action.tryAgain')}
			</Button>
		</div>
	)
}
