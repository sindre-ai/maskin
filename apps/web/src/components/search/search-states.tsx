import { EmptyState } from '@/components/shared/empty-state'
import { Skeleton } from '@/components/shared/loading-skeleton'
import { Button } from '@/components/ui/button'
import type { EmptyExplanation, WordHit } from '@/lib/search/empty-state'
import { WifiOff } from 'lucide-react'
import { useTranslation } from 'react-i18next'

// First load, nothing earlier to show: six rows the height of a result.
export function ResultsSkeleton() {
	return (
		<div aria-busy="true" className="flex flex-col gap-0.5 px-3 pt-3 md:px-5">
			{Array.from({ length: 6 }).map((_, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: static skeleton rows never reorder
				<div key={i} className="flex h-[52px] items-center gap-[11px] px-3">
					<Skeleton className="size-[22px] shrink-0 rounded-md motion-reduce:animate-none" />
					<div className="flex min-w-0 flex-1 flex-col gap-2">
						<Skeleton className="h-3 w-[55%] motion-reduce:animate-none" />
						<Skeleton className="h-2.5 w-[30%] motion-reduce:animate-none" />
					</div>
				</div>
			))}
		</div>
	)
}

// The search itself failed. The field and chips stay as they are; only the list is replaced.
export function ResultsError({
	offline,
	onRetry,
}: {
	offline: boolean
	onRetry: () => void
}) {
	const { t } = useTranslation('search')
	return (
		<div role="alert" className="px-3 py-8 text-center md:px-5">
			<p className="text-sm font-medium text-foreground">
				{offline ? t('error.offlineTitle') : t('error.failedTitle')}
			</p>
			<p className="mt-1 text-xs text-muted-foreground">
				{offline ? t('error.offlineBody') : t('error.failedBody')}
			</p>
			<Button
				variant="outline"
				size="sm"
				className="mt-3 max-[1024.02px]:min-h-11"
				disabled={offline}
				onClick={onRetry}
			>
				{t('action.retry')}
			</Button>
		</div>
	)
}

export function OfflineNotice() {
	const { t } = useTranslation('search')
	return (
		<output className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
			<WifiOff aria-hidden="true" className="size-3.5" />
			{t('notice.offline')}
		</output>
	)
}

export function SlowNotice() {
	const { t } = useTranslation('search')
	return <output className="block text-[11.5px] text-muted-foreground">{t('notice.slow')}</output>
}

export function PartialNotice({ onRetry }: { onRetry: () => void }) {
	const { t } = useTranslation('search')
	return (
		<p className="text-[11.5px] text-muted-foreground">
			{t('notice.partial')}{' '}
			<button
				type="button"
				onClick={onRetry}
				className="underline underline-offset-2 hover:text-foreground"
			>
				{t('action.retry')}
			</button>
		</p>
	)
}

export function CapNotice({ shown, total }: { shown: number; total: number }) {
	const { t } = useTranslation('search')
	return (
		<p className="px-3 pb-8 text-[11.5px] text-muted-foreground md:px-5">
			{t('notice.cap', { shown, total })}
		</p>
	)
}

interface EmptyResultsProps {
	explanation: EmptyExplanation
	/** The words, shown in the "Search in everything" button. */
	query: string
	onApplyWord: (hit: WordHit) => void
	onClearFilters: () => void
	/** Opens a chat with the Chief of Staff about the words; absent when the workspace has none. */
	onAsk?: () => void
	askName?: string
}

// Nothing matched. Say why in words: a type or status word the person typed is
// named and offered as a chip, and a filter that emptied the list can be cleared
// or widened to everything.
export function EmptyResults({
	explanation,
	query,
	onApplyWord,
	onClearFilters,
	onAsk,
	askName,
}: EmptyResultsProps) {
	const { t } = useTranslation('search')
	const { title, wordNotes, hits, filtered, withoutStatuses, everything } = explanation
	return (
		<div className="flex flex-col items-center px-3 md:px-5">
			<EmptyState
				emphasis="page"
				title={title}
				description={
					[
						...wordNotes,
						withoutStatuses !== null && withoutStatuses > 0
							? t('empty.clearStatus', { count: withoutStatuses })
							: '',
					]
						.filter(Boolean)
						.join(' ') || t('empty.hint')
				}
				action={
					<div className="flex flex-col items-center gap-3">
						{hits.length > 0 ? (
							<div className="flex flex-wrap items-center justify-center gap-2">
								{hits.map((hit) => (
									<Button
										key={`${hit.kind}:${hit.value}`}
										type="button"
										variant="outline"
										size="sm"
										className="rounded-full max-[1024.02px]:min-h-11"
										onClick={() => onApplyWord(hit)}
									>
										{t('field.filterBy', { label: hit.label })}
									</Button>
								))}
							</div>
						) : null}
						{onAsk ? (
							<Button
								type="button"
								variant="outline"
								size="sm"
								className="max-[1024.02px]:min-h-11"
								onClick={onAsk}
							>
								{t('empty.ask', { name: askName ?? 'Chief of Staff' })}
							</Button>
						) : null}
						{filtered ? (
							<div className="flex flex-wrap items-center justify-center gap-2">
								<Button
									type="button"
									variant="outline"
									size="sm"
									className="max-[1024.02px]:min-h-11"
									onClick={onClearFilters}
								>
									{t('filters.clear')}
								</Button>
								{everything > 0 && query ? (
									<Button
										type="button"
										size="sm"
										className="max-[1024.02px]:min-h-11"
										onClick={onClearFilters}
									>
										{t('empty.searchEverything', { query, count: everything })}
									</Button>
								) : null}
							</div>
						) : null}
					</div>
				}
			/>
		</div>
	)
}
