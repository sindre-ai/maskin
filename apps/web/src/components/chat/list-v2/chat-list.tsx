import { ConversationSearchResults } from '@/components/chat/conversation-search-results'
import { EmptyState } from '@/components/shared/empty-state'
import { ListCountLine } from '@/components/shared/list-search/list-search-parts'
import { Button } from '@/components/ui/button'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import { Spinner } from '@/components/ui/spinner'
import { useChatListSearch } from '@/hooks/use-chat-list-search'
import { UNDO_MS, useChatRowActions } from '@/hooks/use-chat-row-actions'
import { useReplyThreads } from '@/hooks/use-conversation'
import {
	useConversationsInfinite,
	useRemoveConversations,
	useUpdateConversationMe,
} from '@/hooks/use-conversations'
import {
	type ChatListGroupBy,
	trackChatListSearchUsed,
	trackChatOpenedFromList,
} from '@/lib/analytics'
import type { ConversationListItemResponse } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { chatEmptyCopy } from '@/lib/chat-display'
import {
	type ChatPill,
	groupChats,
	matchesPill,
	pillCounts,
	trackedMarker,
} from '@/lib/chat-list-v2'
import { cn } from '@/lib/cn'
import { type LoadedList, activityTime } from '@/lib/conversation-search'
import { errorSentence } from '@/lib/error-sentence'
import { WorkspaceContext } from '@/lib/workspace-context'
import { type ChatType, parseChatSearch } from '@maskin/shared'
import { Link, useNavigate } from '@tanstack/react-router'
import type { TFunction } from 'i18next'
import { MessageCircle, MessageCircleWarning } from 'lucide-react'
import { type KeyboardEvent, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ChatPills } from './chat-pills'
import { ChatRow } from './chat-row'

/** Verbatim from the states addendum. */
function emptyCopy(pill: ChatPill, t: TFunction): string {
	switch (pill) {
		case 'all':
			return t('chatList.emptyAll')
		case 'direct':
			return t('chatList.emptyDirect')
		case 'unread':
			return t('chatList.emptyUnread')
		case 'working':
			return t('chatList.emptyWorking')
		case 'later':
			return t('chatList.emptyLater')
	}
}

const SKELETON_KEYS = ['a', 'b', 'c', 'd', 'e']
/** How long the search box holds still before the search counts as used. */
const SEARCH_SETTLE_MS = 1000

interface ChatListV2Props {
	workspaceId: string
	pill: ChatPill
	onPillChange: (next: ChatPill) => void
	groupBy: ChatListGroupBy
	/** The Type and Team filters. The server narrows every page to them. */
	types?: ChatType[]
	teams?: string[]
	/** The empty state's "View all chats →": clears Type and Team. */
	onClearDisplayFilters?: () => void
	/** Words in the search box. Operators in them are read by the server. */
	query: string
	className?: string
	/** Hide the "Start a new one" link, set beside the new chat screen. */
	hideStartLink?: boolean
	/** Select-several mode: rows carry a checkbox and a bar offers the actions. */
	selecting?: boolean
	onSelectingChange?: (next: boolean) => void
	/** What the list's search needs besides the query: the words alone and the ways out. */
	listSearch?: {
		words: string
		hasFilters: boolean
		onClearFilters: () => void
		onSearchEverything: () => void
	}
}

/** Keeps fetching pages until the query holds everything, and stands down after a failed page. */
function useLoadAll(
	query: Pick<
		ReturnType<typeof useConversationsInfinite>,
		'hasNextPage' | 'isFetchingNextPage' | 'isFetchNextPageError' | 'fetchNextPage'
	>,
	enabled: boolean,
) {
	const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = query
	useEffect(() => {
		if (enabled && hasNextPage && !isFetchingNextPage && !isFetchNextPageError) fetchNextPage()
	}, [enabled, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage])
}

export function ChatListV2({
	workspaceId,
	pill,
	onPillChange,
	groupBy,
	types,
	teams,
	onClearDisplayFilters,
	query,
	className,
	hideStartLink,
	selecting = false,
	onSelectingChange,
	listSearch,
}: ChatListV2Props) {
	const { t } = useTranslation('chats')
	const viewerId = getStoredActor()?.id
	const actions = useChatRowActions(workspaceId)
	const [selected, setSelected] = useState<Set<string>>(() => new Set())
	// Leaving select mode, or a search starting, drops the ticks so nothing hidden is acted on.
	const searchWords = query.trim()
	// biome-ignore lint/correctness/useExhaustiveDependencies: leaving select mode and a new search are the triggers, their values are not read
	useEffect(() => {
		setSelected(new Set())
	}, [selecting, searchWords])

	// The default list is the same two fetches as before: everything always listed in full (direct
	// messages, pinned, unread) streams in until done, and "recent" pages on scroll. Under a pill
	// the rest streams in too, so the pill's list is whole. Later chats are their own fetch: every
	// other list leaves them out.
	// Type and Team ride on every fetch, so each page, the older ones included, is already narrowed.
	const narrow = {
		...(types?.length ? { type: types } : {}),
		...(teams?.length ? { team: teams } : {}),
	}
	const priority = useConversationsInfinite(
		workspaceId,
		{ scope: 'priority', hide_quiet: true, ...narrow },
		{ pollWhileWorking: true },
	)
	const recent = useConversationsInfinite(
		workspaceId,
		{ scope: 'recent', hide_quiet: true, ...narrow },
		{ pollWhileWorking: true },
	)
	const laterQuery = useConversationsInfinite(
		workspaceId,
		{ later: true, ...narrow },
		{ pollWhileWorking: true },
	)
	const wholeList = pill !== 'all'

	useLoadAll(priority, true)
	useLoadAll(laterQuery, true)
	useLoadAll(recent, wholeList)

	const fetched = useMemo(() => {
		const seen = new Set<string>()
		return [...(priority.data?.pages ?? []), ...(recent.data?.pages ?? [])]
			.flatMap((page) => page.conversations)
			.filter((c) => {
				if (c.archived || seen.has(c.id)) return false
				seen.add(c.id)
				return true
			})
	}, [priority.data, recent.data])
	// A server without the Later list answers with every chat; only a chat flagged later is one.
	const laterRows = useMemo(
		() =>
			(laterQuery.data?.pages ?? [])
				.flatMap((page) => page.conversations)
				.filter((c) => c.later && !c.archived),
		[laterQuery.data],
	)

	const isLoading =
		pill === 'later'
			? laterQuery.isLoading
			: priority.isLoading ||
				recent.isLoading ||
				(priority.hasNextPage && !priority.isFetchNextPageError) ||
				(wholeList && !!recent.hasNextPage && !recent.isFetchNextPageError)
	const isError = pill === 'later' ? laterQuery.isError : priority.isError || recent.isError
	const refetch = () => {
		if (pill === 'later') laterQuery.refetch()
		else {
			priority.refetch()
			recent.refetch()
		}
	}

	const counts = useMemo(() => {
		const all = [...fetched, ...laterRows]
		const c = pillCounts(all)
		c.later = laterRows.length
		return c
	}, [fetched, laterRows])
	const rows = useMemo(
		() => (pill === 'later' ? laterRows : fetched.filter((c) => matchesPill(c, pill))),
		[pill, fetched, laterRows],
	)
	const groups = useMemo(() => groupChats(rows, groupBy, { viewerId }), [rows, groupBy, viewerId])

	const { data: replyThreads } = useReplyThreads(workspaceId)
	const threadUnreadByChat = new Map<string, number>()
	for (const t of replyThreads?.threads ?? []) {
		threadUnreadByChat.set(
			t.conversationId,
			(threadUnreadByChat.get(t.conversationId) ?? 0) + t.thread.unreadCount,
		)
	}

	// Search: words leave the grouped list and ask the server for every chat the person is in.
	const needle = query.trim()
	const search = useChatListSearch(workspaceId, needle, true)
	const known = useMemo(
		() => new Map<string, ConversationListItemResponse>(fetched.map((c) => [c.id, c])),
		[fetched],
	)
	const loaded = useMemo<LoadedList | null>(() => {
		const recentRows = (recent.data?.pages ?? []).flatMap((page) => page.conversations)
		return {
			ids: new Set(fetched.map((c) => c.id)),
			hasMore: !!recent.hasNextPage || !!priority.hasNextPage || isLoading,
			oldestActivityAt: recentRows.length > 0 ? Math.min(...recentRows.map(activityTime)) : null,
		}
	}, [recent.data, recent.hasNextPage, priority.hasNextPage, fetched, isLoading])

	// Where each row on screen sits, for the "opened from the list" event.
	const placeById = new Map<
		string,
		{
			section: (typeof groups)[number]['section']
			position: number
			row: ConversationListItemResponse
		}
	>()
	for (const group of groups) {
		for (const c of group.items)
			placeById.set(c.id, { section: group.section, position: placeById.size + 1, row: c })
	}
	const trackOpened = (id: string) => {
		const place = placeById.get(id)
		if (!place) return
		trackChatOpenedFromList({
			source: 'list',
			section: place.section,
			position: place.position,
			marker: trackedMarker(place.row),
			filter: pill,
			group_by: groupBy,
		})
	}
	const trackSearchOpened = (position: number) =>
		trackChatOpenedFromList({
			source: 'search',
			section: 'search',
			position,
			filter: pill,
			group_by: groupBy,
		})

	// One event per search that has settled, with the operators it used and how many chats came back.
	const hitCountRef = useRef(0)
	hitCountRef.current = search.data?.results.length ?? 0
	const answered = !!search.data && !search.isFetching && !search.pending && !search.isError
	const settledQuery = needle !== '' && answered ? needle : ''
	useEffect(() => {
		if (!settledQuery) return
		const used = parseChatSearch(settledQuery).operators
		const timer = setTimeout(
			() =>
				trackChatListSearchUsed({
					result_count: hitCountRef.current,
					operators: used.length > 0 ? used : ['none'],
				}),
			SEARCH_SETTLE_MS,
		)
		return () => clearTimeout(timer)
	}, [settledQuery])

	// Scrolling near the end of "recent" loads the next page (All only; a pill loads the rest itself).
	const [sentinel, setSentinel] = useState<HTMLDivElement | null>(null)
	const scrollRef = useRef<HTMLDivElement | null>(null)
	const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = recent
	useEffect(() => {
		if (!sentinel || wholeList || !hasNextPage || isFetchingNextPage || isFetchNextPageError) return
		if (typeof IntersectionObserver === 'undefined') return
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((e) => e.isIntersecting)) fetchNextPage()
			},
			{ root: scrollRef.current, rootMargin: '200px' },
		)
		observer.observe(sentinel)
		return () => observer.disconnect()
	}, [sentinel, wholeList, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage])

	// Arrow keys move between rows; Enter opens the focused one (a link does that itself).
	const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
		if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
		const target = e.target as HTMLElement
		if (!target.matches('[data-chat-row-link]')) return
		const links = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-chat-row-link]'))
		const next = links[links.indexOf(target) + (e.key === 'ArrowDown' ? 1 : -1)]
		if (!next) return
		e.preventDefault()
		next.focus()
	}

	// Select several: the same calls as one chat's menu, once per ticked chat.
	const updateMe = useUpdateConversationMe(workspaceId)
	const picked = rows.filter((c) => selected.has(c.id))
	const allPinned = picked.length > 0 && picked.every((c) => c.pinned)
	const finishBulk = () => {
		setSelected(new Set())
		onSelectingChange?.(false)
	}
	const archivePicked = () => {
		const ids = picked.map((c) => c.id)
		for (const id of ids) updateMe.mutate({ id, data: { archived: true } })
		toast(t('chatList.archivedChats', { count: ids.length }), {
			duration: UNDO_MS,
			action: {
				label: t('chatList.undo'),
				onClick: () => {
					for (const id of ids) updateMe.mutate({ id, data: { archived: false } })
				},
			},
		})
		finishBulk()
	}
	const pinPicked = () => {
		for (const c of picked) updateMe.mutate({ id: c.id, data: { pinned: !allPinned } })
		finishBulk()
	}
	const readPicked = () => {
		for (const c of picked) void actions.markRead(c)
		finishBulk()
	}

	// Delete takes the chat from everyone, so it is the creator's or an admin's. For anyone else
	// the button is Leave, which only takes the caller out. A mixed pick leaves, never deletes.
	const role = useContext(WorkspaceContext)?.workspace.role
	const isAdmin = role === 'owner' || role === 'admin'
	const removeChats = useRemoveConversations(workspaceId, viewerId)
	const navigate = useNavigate()
	const [confirmRemove, setConfirmRemove] = useState(false)
	const canDeletePicked =
		picked.length > 0 &&
		picked.every((c) => isAdmin || (viewerId != null && c.createdBy === viewerId))
	const removeMode = canDeletePicked ? 'delete' : 'leave'
	const removePicked = () => {
		const ids = picked.map((c) => c.id)
		const mode = removeMode
		removeChats.mutate(
			{ ids, mode },
			{
				onSuccess: ({ done, failed }) => {
					setConfirmRemove(false)
					finishBulk()
					if (done > 0) {
						toast(
							mode === 'delete'
								? t('chatList.deletedChats', { count: done })
								: t('chatList.leftChats', { count: done }),
						)
						// The chat on screen is gone from the list, so leave its page.
						const open = ids.find((id) => window.location.pathname.includes(`/chats/${id}`))
						if (open) navigate({ to: '/$workspaceId/chats', params: { workspaceId } })
					}
					if (failed > 0)
						toast.error(
							mode === 'delete'
								? t('chatList.couldNotDeleteChats', { count: failed })
								: t('chatList.couldNotLeaveChats', { count: failed }),
						)
				},
				onError: (err) => toast.error(errorSentence(err, t('chatList.couldNotRemoveTheChats'))),
			},
		)
	}

	const searching = needle !== ''
	// With a Type or Team filter on and nothing in it, the empty state names the filter.
	const narrowCopy =
		pill === 'all' ? chatEmptyCopy({ types: types ?? [], teams: teams ?? [] }) : null
	return (
		<div data-testid="chat-list-v2" className={cn('flex min-h-0 flex-1 flex-col', className)}>
			<ChatPills
				value={pill}
				onChange={onPillChange}
				counts={isLoading || isError ? null : counts}
			/>
			{!isLoading && !isError && (!searching || search.data) ? (
				<ListCountLine
					noun={{ singular: 'chat', plural: 'chats' }}
					shown={searching ? (search.data?.results.length ?? 0) : rows.length}
					total={counts.all}
					narrowed={searching || pill !== 'all' || Object.keys(narrow).length > 0}
					className="px-4 pb-2 lg:pl-7"
				/>
			) : null}
			<div
				ref={scrollRef}
				onKeyDown={onKeyDown}
				className="min-h-0 flex-1 overflow-y-auto px-3 pb-3 lg:pr-4 lg:pl-10"
			>
				{searching ? (
					<ConversationSearchResults
						workspaceId={workspaceId}
						query={needle}
						search={search}
						known={known}
						loaded={loaded}
						onOpen={trackSearchOpened}
						emptyTitle={t('chatList.emptySearch')}
						listSearch={listSearch}
					/>
				) : isLoading ? (
					<div aria-busy="true" aria-label={t('chatList.loadingChats')}>
						{SKELETON_KEYS.map((key) => (
							<div
								key={key}
								className="flex gap-3 border-t border-border px-2 py-[11px] first:border-t-0"
							>
								<div className="size-8 shrink-0 animate-pulse-fast rounded-[30%] bg-muted" />
								<div className="min-w-0 flex-1 space-y-2">
									<div className="h-3.5 w-1/3 animate-pulse-fast rounded bg-muted" />
									<div className="h-3.5 w-2/3 animate-pulse-fast rounded bg-muted" />
									<div className="h-3 w-full animate-pulse-fast rounded bg-muted" />
								</div>
							</div>
						))}
					</div>
				) : isError ? (
					<EmptyState
						icon={<MessageCircleWarning size={24} aria-hidden="true" />}
						title={t('chatList.loadError')}
						action={
							<Button variant="outline" size="sm" onClick={() => refetch()}>
								{t('chatList.tryAgain')}
							</Button>
						}
					/>
				) : rows.length === 0 ? (
					<EmptyState
						icon={<MessageCircle size={24} aria-hidden="true" />}
						title={narrowCopy?.title ?? emptyCopy(pill, t)}
						description={narrowCopy?.body}
						action={
							narrowCopy ? (
								<Button variant="link" size="sm" onClick={onClearDisplayFilters}>
									{t('leftovers:mergechat.viewAllChats')}
								</Button>
							) : pill === 'all' && !hideStartLink ? (
								<Button asChild variant="link" size="sm">
									<Link to="/$workspaceId/chats/new" params={{ workspaceId }}>
										{t('chatList.startANewOne')}
									</Link>
								</Button>
							) : undefined
						}
					/>
				) : (
					<>
						{groups.map((group) => (
							<section
								key={group.key}
								aria-label={group.label || undefined}
								className="flex flex-col gap-px"
							>
								{group.label ? (
									<h2 className="px-2 pt-3.5 pb-2 text-[15px] font-semibold text-foreground">
										{group.label}
									</h2>
								) : null}
								{group.items.map((c) => (
									<ChatRow
										key={c.id}
										workspaceId={workspaceId}
										conversation={c}
										actions={actions}
										threadUnread={threadUnreadByChat.get(c.id) ?? 0}
										onOpen={() => trackOpened(c.id)}
										selection={
											selecting
												? {
														checked: selected.has(c.id),
														onToggle: () =>
															setSelected((prev) => {
																const next = new Set(prev)
																if (!next.delete(c.id)) next.add(c.id)
																return next
															}),
													}
												: undefined
										}
									/>
								))}
							</section>
						))}
						{hasNextPage && !wholeList ? (
							<div
								ref={setSentinel}
								className="flex items-center justify-center gap-2 px-3 pt-4 pb-2.5 text-[11px] text-muted-foreground"
							>
								{isFetchingNextPage ? (
									<>
										<Spinner />
										{t('chatList.loadingOlderChats')}
									</>
								) : isFetchNextPageError ? (
									<>
										{t('chatList.couldntLoadOlderChats')}
										<Button variant="link" size="sm" onClick={() => fetchNextPage()}>
											{t('chatList.tryAgain2')}
										</Button>
									</>
								) : null}
							</div>
						) : null}
					</>
				)}
			</div>
			{selecting ? (
				<div
					role="toolbar"
					aria-label={t('chatList.selectedChats')}
					onKeyDown={(e) => {
						if (e.key === 'Escape') finishBulk()
					}}
					className="flex flex-none flex-wrap items-center gap-2 border-t border-border bg-background px-3 py-2 lg:pr-4 lg:pl-10"
				>
					<output className="basis-full text-[13px] text-muted-foreground">
						{picked.length === 0
							? t('chatList.selectChats')
							: t('chatList.pickedCount', { count: picked.length })}
					</output>
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={picked.length === 0}
						onClick={archivePicked}
					>
						{t('chatList.archive')}
					</Button>
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={picked.length === 0}
						onClick={pinPicked}
					>
						{allPinned ? t('chatList.unpin') : t('chatList.pin')}
					</Button>
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={picked.length === 0}
						onClick={readPicked}
					>
						{t('chatList.markRead')}
					</Button>
					{viewerId ? (
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={picked.length === 0}
							onClick={() => setConfirmRemove(true)}
						>
							{removeMode === 'delete' ? t('chatList.delete') : t('chatList.leave')}
						</Button>
					) : null}
					<Button type="button" variant="ghost" size="sm" onClick={finishBulk}>
						{t('chatList.cancel')}
					</Button>
				</div>
			) : null}
			<Dialog
				open={confirmRemove}
				onOpenChange={(open) => {
					if (!removeChats.isPending) setConfirmRemove(open)
				}}
			>
				<DialogContent className="max-w-sm">
					<DialogHeader>
						<DialogTitle>
							{removeMode === 'delete'
								? t('chatList.deleteChatsTitle', { count: picked.length })
								: t('chatList.leaveChatsTitle', { count: picked.length })}
						</DialogTitle>
						<DialogDescription>
							{removeMode === 'delete'
								? t('chatList.deleteDescription')
								: t('chatList.leaveDescription')}
						</DialogDescription>
					</DialogHeader>
					<DialogFooter className="gap-2 sm:gap-0">
						<Button
							variant="ghost"
							onClick={() => setConfirmRemove(false)}
							disabled={removeChats.isPending}
						>
							{t('chatList.cancel')}
						</Button>
						<Button variant="destructive" onClick={removePicked} disabled={removeChats.isPending}>
							{removeChats.isPending
								? removeMode === 'delete'
									? t('chatList.deleting')
									: t('chatList.leaving')
								: removeMode === 'delete'
									? t('chatList.delete')
									: t('chatList.leave')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	)
}
