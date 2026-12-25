import { ActorAvatar } from '@/components/shared/actor-avatar'
import { EmptyState } from '@/components/shared/empty-state'
import {
	ListEmptyState,
	ListSearchError,
	SearchEverythingRow,
} from '@/components/shared/list-search/list-search-parts'
import { ListSkeleton } from '@/components/shared/loading-skeleton'
import { RelativeTime } from '@/components/shared/relative-time'
import { Button } from '@/components/ui/button'
import type { useChatListSearch } from '@/hooks/use-chat-list-search'
import type { ConversationListItemResponse } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { keepListFilter } from '@/lib/chat-list-search'
import { cn } from '@/lib/cn'
import { type LoadedList, hitLine, isArchivedHit } from '@/lib/conversation-search'
import { highlightText } from '@/lib/search-highlight'
import { rowTitle } from '@/lib/search/row-display'
import type { SearchResultRow } from '@maskin/shared'
import { Link } from '@tanstack/react-router'
import { MessageCircleWarning, SearchX } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ConversationAvatarStack } from './conversation-avatar-stack'

interface ConversationSearchResultsProps {
	workspaceId: string
	query: string
	search: ReturnType<typeof useChatListSearch>
	/** Chats the list has already loaded: their people give a hit its avatar. */
	known: ReadonlyMap<string, ConversationListItemResponse>
	/** The default list, to tell which hits it leaves out. Null when a filter replaces it. */
	loaded: LoadedList | null
	/** A person opened a hit; the position is its 1-based place among the hits. */
	onOpen: (position: number) => void
	/** Replaces the empty result's wording (the new chat list's own copy). */
	emptyTitle?: string
	/**
	 * The new list's search states: the words alone are marked (the query also holds operators),
	 * an empty or failed search says so in the list-search wording, and the last row hands the
	 * words and filters to the Search page.
	 */
	listSearch?: {
		words: string
		hasFilters: boolean
		onClearFilters: () => void
		onSearchEverything: () => void
	}
}

/**
 * The list search's results, in place of the grouped list while words are typed. A hit the
 * default list leaves out (archived, or quiet for a long while) carries a quiet Archived chip
 * and a dimmed avatar; the line under the title is the message that matched, highlighted.
 */
export function ConversationSearchResults({
	workspaceId,
	query,
	search,
	known,
	loaded,
	onOpen,
	emptyTitle,
	listSearch,
}: ConversationSearchResultsProps) {
	const { t } = useTranslation('chats')
	const rows = search.data?.results ?? []
	// Marked and matched on the words alone when the query also holds operators.
	const marked = listSearch ? listSearch.words : query
	if (search.isError && !search.data && listSearch) {
		return <ListSearchError onRetry={() => search.refetch()} />
	}
	if (search.isError && !search.data) {
		return (
			<EmptyState
				icon={<MessageCircleWarning size={24} aria-hidden="true" />}
				title={t('conversationSearchResults.couldntSearchChats')}
				description={t('conversationSearchResults.checkYourConnectionAndTry')}
				action={
					<Button variant="outline" size="sm" onClick={() => search.refetch()}>
						{t('conversationSearchResults.tryAgain')}
					</Button>
				}
			/>
		)
	}
	if (!search.data) return <ListSkeleton rows={listSearch ? 5 : 6} />
	if (rows.length === 0 && listSearch) {
		return (
			<ListEmptyState
				noun={{
					singular: t('conversationSearchResults.nounChat'),
					plural: t('conversationSearchResults.nounChats'),
				}}
				words={listSearch.words}
				hasPills={listSearch.hasFilters}
				onClearFilters={listSearch.onClearFilters}
				onSearchEverything={listSearch.onSearchEverything}
			/>
		)
	}
	if (rows.length === 0) {
		return (
			<EmptyState
				icon={<SearchX size={24} aria-hidden="true" />}
				title={emptyTitle ?? t('conversationSearchResults.noChatsFound')}
				description={emptyTitle ? undefined : t('conversationSearchResults.noChatMatches')}
			/>
		)
	}
	return (
		<div
			data-testid="conversation-search-results"
			aria-busy={search.pending || search.isFetching}
			className={cn(
				'flex flex-col gap-px [&_mark]:rounded-sm [&_mark]:bg-brand/15 [&_mark]:text-foreground',
				(search.pending || search.isFetching) && 'opacity-60',
			)}
		>
			{rows.map((row, index) => (
				<SearchHit
					key={row.id}
					workspaceId={workspaceId}
					row={row}
					query={marked}
					conversation={known.get(row.id)}
					archived={isArchivedHit(row, loaded)}
					onOpen={() => onOpen(index + 1)}
				/>
			))}
			{listSearch ? (
				<SearchEverythingRow words={listSearch.words} onClick={listSearch.onSearchEverything} />
			) : null}
			{search.data.capped ? (
				<p className="px-2 pt-3 pb-2 text-center text-[11px] text-muted-foreground">
					{t('conversationSearchResults.showingFirst', {
						shown: rows.length,
						total: search.data.total,
					})}
				</p>
			) : null}
		</div>
	)
}

function SearchHit({
	workspaceId,
	row,
	query,
	conversation,
	archived,
	onOpen,
}: {
	workspaceId: string
	row: SearchResultRow
	query: string
	conversation: ConversationListItemResponse | undefined
	archived: boolean
	onOpen: () => void
}) {
	const { t } = useTranslation('chats')
	const self = getStoredActor()
	const others = (conversation?.participants ?? []).filter((p) => p.actorId !== self?.id)
	const lead = others[0] ?? conversation?.participants[0]
	const line = hitLine(row, query)
	const title = rowTitle(row)
	return (
		<div className="border-t border-border first:border-t-0">
			<Link
				to="/$workspaceId/chats/$conversationId"
				params={{ workspaceId, conversationId: row.id }}
				search={keepListFilter}
				onClick={onOpen}
				activeProps={{ className: 'bg-accent' }}
				className="flex items-start gap-3 rounded-lg px-2 py-[11px] text-left hover:bg-accent"
			>
				<span
					className={cn('shrink-0', archived && 'opacity-50')}
					data-archived={archived || undefined}
				>
					{others.length > 1 ? (
						<ConversationAvatarStack participants={others} className="mt-1 w-[46px]" />
					) : (
						<ActorAvatar
							name={lead?.actorName ?? title}
							type={lead?.actorType ?? 'human'}
							id={lead?.actorId ?? row.id}
							size="md"
							className="mt-px size-8 shrink-0"
						/>
					)}
				</span>
				<div className="min-w-0 flex-1">
					<div className="flex items-center gap-1.5">
						<span
							className={cn(
								'min-w-0 truncate text-sm font-semibold text-foreground',
								archived && 'text-muted-foreground',
							)}
						>
							{highlightText(title, query)}
						</span>
						{archived ? (
							<span className="shrink-0 rounded-full bg-secondary px-1.5 py-px text-[11px] font-medium text-muted-foreground">
								{t('conversationSearchResults.archived')}
							</span>
						) : null}
						{row.updatedAt ? (
							<RelativeTime
								date={row.updatedAt}
								format="clock"
								className="ml-auto shrink-0 text-xs text-muted-foreground"
							/>
						) : null}
					</div>
					{line ? (
						<div className="mt-0.5 truncate text-[13px] text-muted-foreground">
							{highlightText(line, query)}
						</div>
					) : null}
				</div>
			</Link>
		</div>
	)
}
