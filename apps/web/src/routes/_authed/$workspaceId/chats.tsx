import { ChatsLayoutContext } from '@/components/chat/chats-layout-context'
import { ExternalChatList, ExternalPill } from '@/components/chat/external-chats'
import { ChatListColumn } from '@/components/chat/list-v2/chat-list-column'
import { ChatListRail } from '@/components/chat/list-v2/chat-list-rail'
import { PageHeader } from '@/components/layout/page-header'
import { useChatUnreadCount } from '@/hooks/use-chat-unread'
import { useConversationsInfinite } from '@/hooks/use-conversations'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useElementWidth } from '@/hooks/use-element-width'
import { useMediaQuery } from '@/hooks/use-media-query'
import { useIsMobile } from '@/hooks/use-mobile'
import type { ChatListGroupBy } from '@/lib/analytics'
import { LIST_WIDTH, LIST_WIDTH_NARROW, chatColumns } from '@/lib/chat-columns'
import { joinList, parseList, parseTypes } from '@/lib/chat-display'
import { CHAT_GROUP_BY, CHAT_PILLS, type ChatPill } from '@/lib/chat-list-v2'
import type { ChatsFilter } from '@/lib/chats-filter'
import { cn } from '@/lib/cn'
import { useVoiceCallLive } from '@/lib/voice-call-view'
import { useWorkspace } from '@/lib/workspace-context'
import { Outlet, createFileRoute, useMatches, useNavigate } from '@tanstack/react-router'
import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

interface ChatsSearch {
	filter?: ChatsFilter
	/** The chat list's pill. Undefined is All, so it never shows in the URL. */
	pill?: ChatPill
	/** The External pill is selected: the list shows the support chats with people outside the workspace. */
	external?: boolean
	/** Desktop focus mode — hides the list pane. */
	wide?: boolean
	/** S2 · Produced pane state (bet 34706e2f, task 5). Persisted in the URL
	 *  so a reload keeps the pane open; the toggle in ThreadHeader flips it
	 *  and the `P` shortcut on the conversation route does the same. Undefined
	 *  when closed (never appears in the URL for the default state). */
	produced?: boolean
	/** Teams to narrow to, a comma list. Absent is every chat. */
	team?: string
	/** Chat types to narrow to, a comma list of direct, topic, group. Absent is every type. */
	type?: string
	/** Group by. Absent is Date. */
	group?: ChatListGroupBy
}

const FILTER_VALUES: ChatsFilter[] = ['all', 'unread', 'pinned', 'archived', 'threads']

export const Route = createFileRoute('/_authed/$workspaceId/chats')({
	component: ChatsLayout,
	// Search-param state (not useState) so the filter and focus mode survive a
	// reload and are assertable from E2E. Defaults are returned as `undefined`
	// so they never appear in the URL.
	validateSearch: (search: Record<string, unknown>): ChatsSearch => {
		const filter = FILTER_VALUES.find((f) => f === search.filter)
		const pill = CHAT_PILLS.find((p) => p.value === search.pill)?.value
		return {
			filter: filter && filter !== 'all' ? filter : undefined,
			pill: pill && pill !== 'all' ? pill : undefined,
			external: search.external === true || search.external === 'true' ? true : undefined,
			wide: search.wide === true || search.wide === 'true' ? true : undefined,
			produced: search.produced === true || search.produced === 'true' ? true : undefined,
			team: joinList(parseList(search.team)),
			type: joinList(parseTypes(search.type)),
			group: CHAT_GROUP_BY.find((g) => g.value === search.group && g.value !== 'date')?.value,
		}
	},
})

// Leaf routes that render a thread pane — on mobile these replace the list
// instead of stacking beside it.
const THREAD_ROUTE_IDS = new Set([
	'/_authed/$workspaceId/chats/$conversationId',
	'/_authed/$workspaceId/chats/new',
])

// The list-only states never mount the index leaf route, so the list sets its
// own title. Rendered only while no thread is open: a thread leaf sets the
// conversation title itself, and this layout's effects would run after it.
function ChatsListTitle() {
	const { t } = useTranslation('chats')
	useDocumentTitle(t('chats.chats'))
	return null
}

// Cancels MainScrollArea's padding (`px-4 pt-4`, `md:px-8 md:py-8`, `lg:px-7`
// in `$workspaceId.tsx`) so the split pane runs edge to edge. Keep in step.
const SHELL_BLEED = '-mx-4 -my-4 md:-mx-8 md:-mt-3 md:-mb-8 lg:-mx-7'

function ChatsLayout() {
	const { t } = useTranslation('chats')
	const { workspaceId } = useWorkspace()
	const isMobile = useIsMobile()
	// The list sits beside the thread; with the call panel open as well, the
	// thread would be squeezed below 360px under about 1280px, so the list steps
	// aside for the length of the call.
	const onCall = useVoiceCallLive()
	const narrowForCall = useMediaQuery('(max-width: 1279px)')
	const isLg = useMediaQuery('(min-width: 1024px)')
	const listAside = onCall && narrowForCall
	const navigate = useNavigate()
	const [query, setQuery] = useState('')
	const matches = useMatches()
	const { filter = 'all', pill = 'all', wide, external, team, type, group } = Route.useSearch()
	const teams = useMemo(() => parseList(team), [team])
	const types = useMemo(() => parseTypes(type), [type])
	const isXl = useMediaQuery('(min-width: 1280px)')
	const { ref: columnsRef, width: columnsWidth } = useElementWidth()
	const [drawerOpen, setDrawerOpen] = useState(false)
	const columns = chatColumns({
		width: columnsWidth,
		// Below lg the list is hidden while a chat is open, so it takes no room.
		listWidth: isLg ? (isXl ? LIST_WIDTH : LIST_WIDTH_NARROW) : 0,
		drawerOpen: drawerOpen && columnsWidth > 0,
	})
	const layoutValue = useMemo(
		() => ({ setDrawerOpen, drawerMode: columns.drawer }),
		[columns.drawer],
	)
	// The list folds to a rail so the conversation keeps its room.
	const listRail = isLg && columns.list === 'rail'
	const leafMatch = matches[matches.length - 1]
	const hasThread = !!leafMatch && THREAD_ROUTE_IDS.has(leafMatch.routeId)
	const isDraft = leafMatch?.routeId === '/_authed/$workspaceId/chats/new'

	const { count: unreadCount } = useChatUnreadCount(workspaceId)
	const { data } = useConversationsInfinite(workspaceId)
	const total = data?.pages.flatMap((p) => p.conversations).length ?? 0
	const subtitle =
		unreadCount > 0
			? t('chats.unreadCount', { count: unreadCount })
			: t('chats.conversationCount', { count: total })

	// Stay on whatever chats route is currently mounted (`to: '.'`) and rewrite
	// only the search params. Navigating to `/$workspaceId/chats` instead would
	// drop the `$conversationId` leaf, so re-filtering while reading a thread
	// closed the thread out from under the reader.
	const handleFilterChange = useCallback(
		(next: ChatsFilter) => {
			navigate({
				to: '.',
				search: (prev: ChatsSearch) => ({
					...prev,
					filter: next === 'all' ? undefined : next,
					// Threads are not chats, so Type and Team do not apply and are dropped with the pick.
					...(next === 'threads' ? { team: undefined, type: undefined } : {}),
				}),
			})
		},
		[navigate],
	)

	const patchSearch = useCallback(
		(patch: Partial<ChatsSearch>) => {
			navigate({ to: '.', search: (prev: ChatsSearch) => ({ ...prev, ...patch }) })
		},
		[navigate],
	)

	const toggleExternal = useCallback(() => {
		navigate({
			to: '.',
			search: (prev: ChatsSearch) => ({ ...prev, external: prev.external ? undefined : true }),
		})
	}, [navigate])
	const externalPill = (
		<ExternalPill workspaceId={workspaceId} active={!!external} onToggle={toggleExternal} />
	)
	const externalList = external ? <ExternalChatList workspaceId={workspaceId} /> : null

	// A pill replaces the legacy filter, so the two never disagree in the URL.
	const handlePillChange = useCallback(
		(next: ChatPill) => {
			navigate({
				to: '.',
				search: (prev: ChatsSearch) => ({
					...prev,
					filter: undefined,
					pill: next === 'all' ? undefined : next,
				}),
			})
		},
		[navigate],
	)

	// From md the list column draws the "Chats" h1 itself, but below lg an open chat hides the
	// list, so the nav row keeps the h1 then (and in focus mode).
	const listTitleInColumn = !isMobile && !isDraft && !wide && !listAside && (!hasThread || isLg)

	// A thread open below lg replaces the list, so the shared "Chats · N conversations" bar would
	// sit above the thread's own header with nothing under it (design check, 20 Dec). The page
	// owns its top edge whenever a thread is open or the list column draws its own title.
	const hideSharedBar = listTitleInColumn || hasThread || (!isMobile && isDraft)

	// The shared nav row carries the title, search and New chat; the list column
	// adds its own search and filter pills below it.
	const header = (
		<PageHeader
			title={isDraft ? t('chats.newChat') : t('chats.chats')}
			// Desktop's list column carries the title and the v3 mockup has no count beside it, so
			// the nav row shows no subtitle there.
			subtitle={isDraft || listTitleInColumn ? undefined : subtitle}
			// The split pane owns two internal scrollers; without this the shared
			// page container scrolls too and the surface double-scrolls.
			scrollLocked
			// Desktop draws its own title in the list column (v3); the nav row keeps New chat.
			hideTitle={listTitleInColumn}
			// The Chats screens carry their own top edge (the list title and buttons, or the
			// thread's own header), so the shared bar and its New button step aside.
			hideBar={hideSharedBar}
		/>
	)
	const listColumn = (
		<ChatListColumn
			workspaceId={workspaceId}
			titled={!isMobile}
			pageTitle={!isDraft}
			filter={filter}
			onFilterChange={handleFilterChange}
			pill={pill}
			onPillChange={handlePillChange}
			query={query}
			onQueryChange={setQuery}
			hideStartLink={isDraft}
			belowHeader={externalPill}
			listOverride={externalList}
			group={group}
			onGroupChange={(next) => patchSearch({ group: next })}
			types={types}
			onTypesChange={(next) => patchSearch({ type: joinList(next) })}
			teams={teams}
			onTeamsChange={(next) => patchSearch({ team: joinList(next) })}
			onClearTypeTeam={() => patchSearch({ type: undefined, team: undefined })}
			onResetFilters={() =>
				patchSearch({ filter: undefined, pill: undefined, type: undefined, team: undefined })
			}
			onResetAll={() =>
				patchSearch({
					filter: undefined,
					pill: undefined,
					type: undefined,
					team: undefined,
					group: undefined,
				})
			}
		/>
	)

	// Full-bleed: reclaim the workspace shell's page padding so the split pane gets
	// the full content width.
	if (isMobile) {
		return (
			<>
				{header}
				{hasThread ? null : <ChatsListTitle />}
				{hasThread ? (
					<div
						className={cn(
							'flex min-h-0 flex-1 flex-col [--chat-gut:clamp(14px,3vw,28px)]',
							SHELL_BLEED,
							// The shared bar is hidden while a thread is open, so the thread header
							// carries the phone's top safe area itself (plus the shell's 10px gap the
							// bleed cancels).
							'pt-[calc(env(safe-area-inset-top)+1rem)]',
						)}
					>
						<Outlet />
					</div>
				) : (
					<div className={cn('flex min-h-0 flex-1 flex-col', SHELL_BLEED)}>{listColumn}</div>
				)}
			</>
		)
	}

	// Desktop: the list column always sits beside the thread pane; with nothing
	// selected the pane holds the "pick a conversation" state.
	return (
		<ChatsLayoutContext.Provider value={layoutValue}>
			{header}
			{hasThread ? null : <ChatsListTitle />}
			<div ref={columnsRef} className={cn('flex min-h-0 flex-1', SHELL_BLEED)}>
				{wide || (listAside && hasThread) || isDraft ? null : (
					// Below lg (iPad portrait) the list and the thread take turns: the list fills the
					// width until a chat is open, then the thread replaces it. From lg they sit side by side.
					<div
						className={cn(
							'hidden min-w-0 flex-col bg-background lg:flex',
							// With a chat open the list is a fixed column from lg; with nothing selected it
							// fills the width from md and the thread pane stays unmounted.
							hasThread
								? cn(
										'border-r border-border lg:flex-none',
										listRail ? 'lg:w-16' : 'lg:w-70 xl:w-90',
									)
								: 'md:flex md:flex-1',
						)}
					>
						{listRail ? <ChatListRail workspaceId={workspaceId} /> : listColumn}
					</div>
				)}
				{/* One gutter variable for the whole thread pane — the header,
				    transcript and composer all read `--chat-gut` so they can never
				    drift apart. */}
				{hasThread || wide ? (
					<div
						className={cn(
							'min-w-0 flex-1 flex-col [--chat-gut:clamp(14px,3vw,28px)] md:[--chat-gut:max(32px,calc((100%-900px)/2))]',
							// Below lg the pane only shows with a chat open; the list holds the width otherwise.
							'flex',
						)}
					>
						<Outlet />
					</div>
				) : null}
			</div>
		</ChatsLayoutContext.Provider>
	)
}
