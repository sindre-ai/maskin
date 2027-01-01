import { EmptyState } from '@/components/shared/empty-state'
import { ListSkeleton } from '@/components/shared/loading-skeleton'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useChatListSearch } from '@/hooks/use-chat-list-search'
import { useReplyThreads } from '@/hooks/use-conversation'
import { useConversationsInfinite, useUpdateConversationMe } from '@/hooks/use-conversations'
import {
	type ChatListSection,
	trackChatListSearchUsed,
	trackChatOpenedFromList,
} from '@/lib/analytics'
import { type ConversationListItemResponse, api } from '@/lib/api'
import { chatEmptyCopy } from '@/lib/chat-display'
import type { ChatsFilter } from '@/lib/chats-filter'
import { cn } from '@/lib/cn'
import { groupConversations } from '@/lib/conversation-groups'
import { type LoadedList, activityTime } from '@/lib/conversation-search'
import type { ChatType } from '@maskin/shared'
import { Link } from '@tanstack/react-router'
import type { TFunction } from 'i18next'
import { ChevronDown, MessageCircle, MessageCircleWarning } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ConversationListRow } from './conversation-list-row'
import { ConversationSearchResults } from './conversation-search-results'
import { ReplyThreadList } from './replies/reply-thread-list'

interface ConversationListProps {
	workspaceId: string
	filter?: ChatsFilter
	/** Searches every chat by title, person or message text, archived ones included. */
	query?: string
	className?: string
	/** True when the list owns the whole content width (no thread open) — the
	 *  rows then centre on a 900px column instead of stretching edge to edge. */
	expanded?: boolean
	/** Hide the "Start a new one" link in the empty state — set beside the new
	 *  chat screen, where the link would point at the page the reader is on. */
	hideStartLink?: boolean
	/** The Type and Team filters. The server narrows every page to them. */
	types?: ChatType[]
	teams?: string[]
	/** The empty state's "View all chats →" under a Type or Team filter: clears both. */
	onClearDisplayFilters?: () => void
}

function emptyCopy(filter: ChatsFilter, t: TFunction): { title: string; description: string } {
	switch (filter) {
		case 'all':
			return {
				title: t('conversationList.emptyAllTitle'),
				description: t('conversationList.emptyAllDescription'),
			}
		case 'unread':
			return {
				title: t('conversationList.emptyUnreadTitle'),
				description: t('conversationList.emptyUnreadDescription'),
			}
		case 'pinned':
			return {
				title: t('conversationList.emptyUnreadTitle'),
				description: t('conversationList.emptyPinnedDescription'),
			}
		case 'archived':
			return {
				title: t('conversationList.emptyArchivedTitle'),
				description: t('conversationList.emptyArchivedDescription'),
			}
		// Threads has its own list (`ReplyThreadList`); this entry only satisfies the switch.
		case 'threads':
			return {
				title: t('conversationList.emptyThreadsTitle'),
				description: t('conversationList.emptyThreadsDescription'),
			}
	}
}

/** How long the search box holds still before the search counts as used. */
const SEARCH_SETTLE_MS = 1000

/** The list section a group reads as in the tracking events. Direct messages and the dated groups
 *  are `recent` until the agent rows exist. */
function sectionOfGroup(groupKey: string): ChatListSection {
	if (groupKey === 'pinned') return 'pinned'
	if (groupKey === 'unread') return 'unread'
	return 'recent'
}

export function ConversationList(props: ConversationListProps) {
	// Threads are not conversations: they list from another endpoint, so they get their own list.
	// Split here, above the hooks, so the hook order never changes within one mounted list.
	if (props.filter === 'threads') {
		return (
			<ReplyThreadList
				workspaceId={props.workspaceId}
				className={props.className}
				expanded={props.expanded}
			/>
		)
	}
	return <ChatConversationList {...props} />
}

function ChatConversationList({
	workspaceId,
	filter = 'all',
	query,
	className,
	expanded,
	hideStartLink,
	types,
	teams,
	onClearDisplayFilters,
}: ConversationListProps) {
	const { t } = useTranslation('chats')
	const narrow = {
		...(types?.length ? { type: types } : {}),
		...(teams?.length ? { team: teams } : {}),
	}
	const narrowCopy = chatEmptyCopy({ types: types ?? [], teams: teams ?? [] })
	// Omit `archived` unless it's the active filter — the backend already
	// defaults the list to non-archived conversations (see
	// `useConversationsInfinite`'s param-building note on why `archived: false`
	// must never be sent as a literal query string).
	// The default list is two fetches, so every group's number and order is right on arrival:
	// everything that is always listed in full (direct messages, pinned, unread) streams in until
	// done, and "Earlier" opens with the newest chats and loads more on scroll. The Pinned,
	// Unread and Archived filters are one scrolled list each.
	const scoped = filter === 'all'
	const single = useConversationsInfinite(
		workspaceId,
		{
			...(filter === 'pinned' ? { pinned: true } : {}),
			...(filter === 'archived' ? { archived: true } : {}),
			...(filter === 'unread' ? { unread_only: true } : {}),
			...narrow,
		},
		{ enabled: !scoped },
	)
	// Both default-list fetches leave out empty agent DMs, retired agents and quiet topic chats
	// (still found by search and shown again by a new message).
	const priority = useConversationsInfinite(
		workspaceId,
		{ scope: 'priority', hide_quiet: true, ...narrow },
		{ enabled: scoped },
	)
	const recent = useConversationsInfinite(
		workspaceId,
		{ scope: 'recent', hide_quiet: true, ...narrow },
		{ enabled: scoped },
	)
	const { fetchNextPage, hasNextPage, isFetchingNextPage, isFetchNextPageError } = scoped
		? recent
		: single

	const {
		hasNextPage: priorityHasMore,
		isFetchingNextPage: priorityFetching,
		isFetchNextPageError: priorityFailed,
		fetchNextPage: fetchMorePriority,
	} = priority
	useEffect(() => {
		if (scoped && priorityHasMore && !priorityFetching && !priorityFailed) fetchMorePriority()
	}, [scoped, priorityHasMore, priorityFetching, priorityFailed, fetchMorePriority])

	// A half-loaded priority set would show wrong counts, so the skeleton stays until it is whole.
	const isLoading = scoped
		? priority.isLoading || recent.isLoading || (priorityHasMore && !priorityFailed)
		: single.isLoading
	const isError = scoped ? priority.isError || recent.isError || priorityFailed : single.isError
	const refetch = () => {
		if (scoped) {
			priority.refetch()
			recent.refetch()
		} else {
			single.refetch()
		}
	}

	// Pages are fetched by offset, so a chat created or bumped while the list is open shifts the
	// next page and returns a chat already seen. Two rows with one id share a React key, and
	// React then leaves one behind when its group folds. Keep the first copy of each chat.
	const priorityData = priority.data
	const recentData = recent.data
	const singleData = single.data
	const fetched = useMemo(() => {
		const pages = scoped
			? [...(priorityData?.pages ?? []), ...(recentData?.pages ?? [])]
			: (singleData?.pages ?? [])
		const seen = new Set<string>()
		return pages
			.flatMap((page) => page.conversations)
			.filter((c) => {
				if (seen.has(c.id)) return false
				seen.add(c.id)
				return true
			})
	}, [scoped, priorityData, recentData, singleData])
	// Reading a chat opened from the Unread filter would drop its row on the
	// next refetch and shift everything below it. Keep rows that were shown in
	// place (as read) until the filter or workspace changes.
	const shownRef = useRef<{ key: string; rows: ConversationListItemResponse[] }>({
		key: '',
		rows: [],
	})
	// The retained rows are read now, so the grouping must still list them under Unread.
	const { conversations, retainedIds } = useMemo(() => {
		const retained = new Set<string>()
		if (filter !== 'unread') {
			// Forget retained rows so coming back to Unread starts from the server's list.
			shownRef.current = { key: '', rows: [] }
			return { conversations: fetched, retainedIds: retained }
		}
		const key = `${workspaceId}:${filter}`
		const prev = shownRef.current.key === key ? shownRef.current.rows : []
		// Server order wins. A retained row the server no longer returns goes back
		// right after the row that was above it, so a later page never lands on top.
		const rows = [...fetched]
		const ids = new Set(rows.map((c) => c.id))
		prev.forEach((c, i) => {
			if (ids.has(c.id)) return
			let at = 0
			for (let j = i - 1; j >= 0; j--) {
				const above = rows.findIndex((r) => r.id === prev[j].id)
				if (above !== -1) {
					at = above + 1
					break
				}
			}
			rows.splice(at, 0, { ...c, unread_count: 0 })
			ids.add(c.id)
			retained.add(c.id)
		})
		const visible = rows.filter((c) => !c.archived)
		shownRef.current = { key, rows: visible }
		return { conversations: visible, retainedIds: retained }
	}, [fetched, filter, workspaceId])
	// Unread thread replies per chat, from the same list the Threads filter shows. A chat that
	// reads as caught up can still hold an unread thread; the row says so.
	const { data: replyThreads } = useReplyThreads(workspaceId)
	const threadUnreadByChat = new Map<string, number>()
	for (const t of replyThreads?.threads ?? []) {
		threadUnreadByChat.set(
			t.conversationId,
			(threadUnreadByChat.get(t.conversationId) ?? 0) + t.thread.unreadCount,
		)
	}
	// Words in the search box leave the grouped list and ask the server for every chat the person
	// is in, so an old or archived chat is found even when this list never loaded it.
	const needle = (query ?? '').trim()
	const search = useChatListSearch(workspaceId, needle)
	const known = useMemo(() => new Map(fetched.map((c) => [c.id, c])), [fetched])
	// What the default list holds, to tell which hits it leaves out. A filtered list is not that
	// list, so only the person's own archive marks a hit there.
	const loaded = useMemo<LoadedList | null>(() => {
		if (!scoped) return null
		const rows = (recentData?.pages ?? []).flatMap((page) => page.conversations)
		return {
			ids: new Set(fetched.map((c) => c.id)),
			hasMore: !!hasNextPage || priorityHasMore || isLoading,
			oldestActivityAt: rows.length > 0 ? Math.min(...rows.map(activityTime)) : null,
		}
	}, [scoped, recentData, fetched, hasNextPage, priorityHasMore, isLoading])
	const groups = groupConversations(conversations, {
		mode: filter === 'archived' ? 'archived' : 'unread',
		keepUnread: retainedIds,
	})
	const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
	// Where each row on screen sits, for the "opened from the list" event. Rows in a folded group
	// are not on screen, so they take no place.
	const placeById = new Map<string, { section: ChatListSection; position: number }>()
	for (const group of groups) {
		if (collapsed.has(group.key)) continue
		const section = sectionOfGroup(group.key)
		for (const c of group.items) placeById.set(c.id, { section, position: placeById.size + 1 })
	}
	const searching = needle !== ''
	// Only list rows come through here; while words are typed the rows are search hits, which
	// report their own open.
	const trackOpened = (id: string) => {
		const place = placeById.get(id)
		if (place) trackChatOpenedFromList({ source: 'list', ...place })
	}
	const trackSearchOpened = (position: number) =>
		trackChatOpenedFromList({ source: 'search', section: 'search', position })
	// One event per search that has settled, with how many chats the server found. The count is read
	// when the timer fires.
	const hitCountRef = useRef(0)
	hitCountRef.current = search.data?.results.length ?? 0
	// The query once the answer to it is on screen; empty before that and when nothing is typed.
	const answered = !!search.data && !search.isFetching && !search.pending && !search.isError
	const settledQuery = searching && answered ? needle : ''
	useEffect(() => {
		if (!settledQuery) return
		const timer = setTimeout(
			() => trackChatListSearchUsed({ result_count: hitCountRef.current }),
			SEARCH_SETTLE_MS,
		)
		return () => clearTimeout(timer)
	}, [settledQuery])
	const allCollapsed = groups.length > 0 && groups.every((g) => collapsed.has(g.key))
	const updateMe = useUpdateConversationMe(workspaceId)
	const markAllRead = async () => {
		// Exactly the chats the Unread group lists (pinned chats sit in their own group).
		const unread = groups.find((g) => g.key === 'unread')?.items ?? []
		// The list carries no newest-message id, so read each unread chat's newest one.
		// One failing chat must not undo or hide the others, so settle them all.
		const results = await Promise.allSettled(
			unread.map(async (c) => {
				const res = await api.conversations.messages(c.id, workspaceId)
				const newest = Math.max(0, ...res.messages.map((m) => m.id))
				if (newest > 0)
					await updateMe.mutateAsync({ id: c.id, data: { last_read_message_id: newest } })
			}),
		)
		const failed = results.filter((r) => r.status === 'rejected').length
		if (failed > 0) {
			toast.error(t('conversationList.couldntMarkRead', { count: failed }))
		}
	}

	// Scroll-near-the-bottom auto-loads the next page (mockup 545–547) instead
	// of the old manual "Load older" button.
	// The sentinel only exists once the skeleton is gone, so it is held in state: the effect
	// then re-runs when the marker mounts, whatever else did or did not change in that render.
	const [sentinel, setSentinel] = useState<HTMLDivElement | null>(null)
	const scrollRef = useRef<HTMLDivElement | null>(null)
	const loadNextPage = useCallback(() => {
		fetchNextPage()
	}, [fetchNextPage])
	useEffect(() => {
		const el = sentinel
		// Stand down after a failed page: the sentinel is still on screen, so
		// re-observing would refire the same request in a tight loop. The manual
		// "Try again" below is the only way back in.
		if (!el || !hasNextPage || isFetchingNextPage || isFetchNextPageError) return
		// With every group folded the list is a few header rows, so the sentinel is always on
		// screen and would pull in the whole history behind the reader's back.
		if (allCollapsed) return
		if (typeof IntersectionObserver === 'undefined') return
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((e) => e.isIntersecting)) loadNextPage()
			},
			// Measure against the list's own scroll box, not the page, so the 200px lead-in is real.
			{ root: scrollRef.current, rootMargin: '200px' },
		)
		observer.observe(el)
		return () => observer.disconnect()
	}, [sentinel, hasNextPage, isFetchingNextPage, isFetchNextPageError, loadNextPage, allCollapsed])

	return (
		<div data-testid="conversation-list" className={cn('flex min-h-0 flex-1 flex-col', className)}>
			<div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-3 pb-3 lg:pr-4 lg:pl-10">
				<div className={cn('w-full', expanded && 'mx-auto max-w-[900px]')}>
					{needle ? (
						<ConversationSearchResults
							workspaceId={workspaceId}
							query={needle}
							search={search}
							known={known}
							loaded={loaded}
							onOpen={trackSearchOpened}
						/>
					) : isLoading ? (
						<ListSkeleton rows={8} />
					) : isError ? (
						// A failed fetch must not borrow the empty state: "No conversations
						// here — start a chat" reads as an empty account and invites the
						// reader to duplicate a thread they already have.
						<EmptyState
							icon={<MessageCircleWarning size={24} aria-hidden="true" />}
							title={t('conversationList.couldntLoadChats')}
							description={t('conversationList.checkYourConnectionAndTry')}
							action={
								<Button variant="outline" size="sm" onClick={() => refetch()}>
									{t('conversationList.tryAgain')}
								</Button>
							}
						/>
					) : conversations.length === 0 ? (
						<EmptyState
							icon={<MessageCircle size={24} aria-hidden="true" />}
							title={narrowCopy?.title ?? emptyCopy(filter, t).title}
							description={narrowCopy?.body ?? emptyCopy(filter, t).description}
							action={
								narrowCopy ? (
									<Button variant="link" size="sm" onClick={onClearDisplayFilters}>
										{t('leftovers:mergechat.viewAllChats')}
									</Button>
								) : // Under a filter, "Start a new one" was a trap: the new chat
								// is unarchived/unpinned/read, so it lands outside the list
								// the reader is looking at. Clearing the filter is the only
								// action that shows anything.
								filter === 'all' ? (
									hideStartLink ? undefined : (
										<Button asChild variant="link" size="sm">
											<Link to="/$workspaceId/chats/new" params={{ workspaceId }}>
												{t('conversationList.startANewOne')}
											</Link>
										</Button>
									)
								) : (
									<Button asChild variant="link" size="sm">
										<Link
											to="/$workspaceId/chats"
											params={{ workspaceId }}
											search={{ filter: undefined, wide: undefined }}
										>
											{t('conversationList.viewAllChats')}
										</Link>
									</Button>
								)
							}
						/>
					) : (
						<>
							{groups.map((group) => (
								<div key={group.key} className="flex flex-col gap-px">
									<div className="flex items-center gap-2 px-2 pt-3.5 pb-3 text-[15px]">
										<button
											type="button"
											aria-expanded={!collapsed.has(group.key)}
											onClick={() =>
												setCollapsed((prev) => {
													const next = new Set(prev)
													if (!next.delete(group.key)) next.add(group.key)
													return next
												})
											}
											className="flex items-center gap-2 rounded-md font-semibold text-foreground"
										>
											<ChevronDown
												size={14}
												aria-hidden
												className={cn(
													'text-muted-foreground transition-transform',
													collapsed.has(group.key) && '-rotate-90',
												)}
											/>
											<span>{group.label}</span>
											<span className="font-medium text-muted-foreground">
												{group.items.length}
											</span>
										</button>
										{group.key === 'unread' ? (
											<button
												type="button"
												onClick={markAllRead}
												className="ml-auto text-[12.5px] font-semibold text-muted-foreground hover:text-foreground"
											>
												{t('conversationList.markAllRead')}
											</button>
										) : null}
									</div>
									{(collapsed.has(group.key) ? [] : group.items).map((c) => (
										<ConversationListRow
											key={c.id}
											workspaceId={workspaceId}
											conversation={c}
											threadUnread={threadUnreadByChat.get(c.id) ?? 0}
											onOpen={() => trackOpened(c.id)}
										/>
									))}
								</div>
							))}
							{hasNextPage ? (
								// The sentinel is the loader; its label only claims to be
								// loading while a page is actually in flight (mockup 545–549).
								<div
									ref={setSentinel}
									className="flex items-center justify-center gap-2 px-3 pt-4 pb-2.5 text-[11px] text-muted-foreground"
								>
									{isFetchingNextPage ? (
										<>
											<Spinner />
											{t('conversationList.loadingOlderConversations')}
										</>
									) : isFetchNextPageError ? (
										// Without this the sentinel sits there promising a load
										// that already failed, and scrolling never retries it.
										<>
											{t('conversationList.couldntLoadOlderConversations')}
											<Button variant="link" size="sm" onClick={loadNextPage}>
												{t('conversationList.tryAgain2')}
											</Button>
										</>
									) : (
										t('conversationList.olderLoadAsYouScroll')
									)}
								</div>
							) : (
								<div className="flex items-center justify-center px-3 pt-4 pb-2.5 text-center text-[11px] text-muted-foreground">
									{t('conversationList.wholeHistory', { count: conversations.length })}
								</div>
							)}
						</>
					)}
				</div>
			</div>
		</div>
	)
}
