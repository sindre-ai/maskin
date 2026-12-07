import { LiveCallComposerSlot } from '@/components/agents/live-call-surface'
import { PlanLimitComposerGate } from '@/components/billing/plan-limit-banner'
import { usePlanPercentEnabled } from '@/components/billing/plan-percent-context'
import { ArchivedBar } from '@/components/chat/archived-bar'
import { ChatDropZone } from '@/components/chat/chat-drop-zone'
import { ChatSearchBar } from '@/components/chat/chat-search-bar'
import { useReportDrawerOpen } from '@/components/chat/chats-layout-context'
import type { LinkedFocus } from '@/components/chat/linked-pane'
import { LinkedPanelContext } from '@/components/chat/linked-panel-context'
import { OverviewPane, type OverviewTab } from '@/components/chat/overview-pane'
import { MessageThreadPane } from '@/components/chat/replies/message-thread-pane'
import { ThreadComposer } from '@/components/chat/thread-composer'
import { ThreadHeader } from '@/components/chat/thread-header'
import { ThreadMessages } from '@/components/chat/thread-messages'
import { ThreadsPaneContext } from '@/components/chat/threads-context'
import { FLOATING_EDGE } from '@/components/shared/floating-footer'
import { RouteError } from '@/components/shared/route-error'
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from '@/components/ui/sheet'
import { useChatOutcomeTracking } from '@/hooks/use-chat-outcome-tracking'
import {
	flattenMessagesOldestFirst,
	useConversation,
	useConversationMessages,
	useReplyThreads,
	useSendMessage,
} from '@/hooks/use-conversation'
import { useSessionBudgetStopToast } from '@/hooks/use-conversation-activity'
import { useConversationLinked, useResolvedLinkedItems } from '@/hooks/use-conversation-linked'
import { useConversationProduced } from '@/hooks/use-conversation-produced'
import { useConversationThreads } from '@/hooks/use-conversation-threads'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useHeightVar } from '@/hooks/use-height-var'
import { useMarkConversationRead } from '@/hooks/use-mark-conversation-read'
import { useIsDesktopViewport, useIsWideDesktopViewport } from '@/hooks/use-mobile'
import { useOriginDeepLinkScroll } from '@/hooks/use-origin-deep-link-scroll'
import type { MessageMetadata } from '@/lib/api'
import { useChatHeaderThreads } from '@/lib/chat-header-threads'
import { cn } from '@/lib/cn'
import { unreadThreadCount } from '@/lib/message-threads'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute, useNavigate, useSearch } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

// `?msg=<message id>` is the Origin block's deep-link — see `<Origin>` at
// `apps/web/src/components/objects/origin.tsx`. Number-typed here so a
// malformed param can't smuggle a non-numeric selector into
// `[data-message-id="..."]` down below (and so the router preserves the
// typed value across re-serialisation). Anything unparseable is dropped.
const chatSearchSchema = z.object({
	msg: z.coerce.number().int().positive().optional(),
	// `?thread=<root message id>` opens that message's reply thread in the right rail.
	thread: z.coerce.number().int().positive().optional(),
	// `?overview=threads|items|background|computers` keeps the Overview drawer open on a tab across reload
	// and share (chat-page-v2). Anything else is dropped.
	overview: z.enum(['items', 'background', 'computers', 'threads']).optional().catch(undefined),
})

const OVERVIEW_TAB_OF_PARAM = {
	threads: 'replies',
	items: 'produced',
	background: 'threads',
	computers: 'computers',
} as const satisfies Record<string, OverviewTab>

const OVERVIEW_PARAM_OF_TAB = {
	replies: 'threads',
	produced: 'items',
	threads: 'background',
	computers: 'computers',
} as const satisfies Record<OverviewTab, string>

const SEEN_KEY = (conversationId: string) => `maskin-overview-seen:${conversationId}`

function readSeenOverview(conversationId: string): string | null {
	try {
		return localStorage.getItem(SEEN_KEY(conversationId))
	} catch {
		return null
	}
}

function writeSeenOverview(conversationId: string, signature: string) {
	try {
		localStorage.setItem(SEEN_KEY(conversationId), signature)
	} catch {
		// Storage can be blocked; the dot then just re-pulses on reload.
	}
}

export const Route = createFileRoute('/_authed/$workspaceId/chats/$conversationId')({
	component: ConversationThreadPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
	validateSearch: chatSearchSchema,
})

function ConversationThreadPage() {
	const { conversationId } = Route.useParams()
	const {
		msg: deepLinkMessageId,
		thread: openThreadRootId,
		overview: overviewParam,
	} = Route.useSearch()
	// One read for the page: the Overview drawer in the address, and the drawer sliding over the
	// conversation when the columns have no room for it.
	const pageV2 = useFeatureFlag('chat-page-v2')
	const { workspaceId } = useWorkspace()
	// New chat list (bet 57d0ac81): this page only adds the "agents are working" line to the thread.
	const planPercent = usePlanPercentEnabled()
	const { data: conversation } = useConversation(conversationId, workspaceId)
	useDocumentTitle(conversation?.title)
	const { data: messagesData } = useConversationMessages(conversationId, workspaceId)
	useMarkConversationRead(conversationId, workspaceId)
	const { produced: producedSearch } = useSearch({ from: '/_authed/$workspaceId/chats' })
	const producedRequested = !!producedSearch
	const sendMessage = useSendMessage(conversationId, workspaceId)
	// A fill step asks the composer to take its prompt; a send step asks it only to
	// take focus, so the person can follow up (the tapped button is gone by then).
	// The nonce makes the same request twice a new one; it is dropped with the chat.
	const [fillRequest, setFillRequest] = useState<{
		text?: string
		append?: boolean
		nonce: number
	} | null>(null)
	const fillNonceRef = useRef(0)
	// Files dropped on the window outside the composer ride to it the same way, one nonce each.
	const [fileDrop, setFileDrop] = useState<{ files: File[]; nonce: number } | null>(null)
	const dropNonceRef = useRef(0)
	const handleWindowDrop = useCallback((files: File[]) => {
		dropNonceRef.current += 1
		setFileDrop({ files, nonce: dropNonceRef.current })
	}, [])
	// The up arrow in the empty box asks one bubble to open its edit card. Same nonce idea as above.
	const [editRequest, setEditRequest] = useState<{ messageId: number; nonce: number } | null>(null)
	const editNonceRef = useRef(0)
	const requestEditLast = useCallback((messageId: number) => {
		editNonceRef.current += 1
		setEditRequest({ messageId, nonce: editNonceRef.current })
	}, [])
	// The thread works out which agent waits on the person; the header only shows it.
	const [waitingAgentId, setWaitingAgentId] = useState<string | null>(null)
	const headerBarRef = useRef<HTMLDivElement>(null)
	const composerBarRef = useRef<HTMLDivElement>(null)
	useHeightVar(headerBarRef, '--thread-header-h')
	useHeightVar(composerBarRef, '--thread-composer-h', {
		keepAtBottom: '[data-testid="thread-messages"]',
	})
	const requestComposer = useCallback((text?: string) => {
		fillNonceRef.current += 1
		setFillRequest({ text, nonce: fillNonceRef.current })
	}, [])
	// A starter prompt goes after whatever is already in the box, so a tap never erases a draft.
	const requestStarter = useCallback((text: string) => {
		fillNonceRef.current += 1
		setFillRequest({ text, append: true, nonce: fillNonceRef.current })
	}, [])
	const sendStep = useCallback(
		(content: string, metadata: MessageMetadata) => {
			sendMessage.mutate({ content, metadata })
			requestComposer()
		},
		[sendMessage.mutate, requestComposer],
	)
	// biome-ignore lint/correctness/useExhaustiveDependencies: conversationId is the trigger, its value is not read
	useEffect(() => {
		setFillRequest(null)
		setEditRequest(null)
	}, [conversationId])
	const navigate = useNavigate()
	// The URL owns the open reply thread (Back and deep links work). Opening pushes; closing
	// replaces so Back does not reopen a pane that was just closed.
	const closeReplies = useCallback(() => {
		if (!openThreadRootId) return
		navigate({ to: '.', search: (prev) => ({ ...prev, thread: undefined }), replace: true })
	}, [navigate, openThreadRootId])
	const closeRepliesRef = useRef(closeReplies)
	closeRepliesRef.current = closeReplies
	// Wide desktop (≥1280) gets the persistent right-rail column when open;
	// everything smaller (mobile, tablet and 1024-1279 laptops, where a rail
	// would squeeze the chat to ~142px) opens the pane as a bottom Sheet — the
	// "no persistent third column" rail from the acceptance criteria.
	const isDesktop = useIsWideDesktopViewport()
	const isLgViewport = useIsDesktopViewport()
	// Right-rail Overview (Threads + Produced tabs): local state, not a search
	// param — a transient view over data already on the page. `?produced` still
	// deep-links in, opening it on the Produced tab.
	const [overview, setOverview] = useState<null | {
		tab: OverviewTab
		sessionId: string | null
	}>(() => {
		if (pageV2 && overviewParam)
			return { tab: OVERVIEW_TAB_OF_PARAM[overviewParam], sessionId: null }
		return producedRequested ? { tab: 'produced', sessionId: null } : null
	})
	// The drawer's tab lives in the address too, so a reload or a shared link keeps it open. The
	// address follows the drawer; it never reopens one the person just closed.
	const overviewTab = overview?.tab ?? null
	// The search bar under the header (chat-page-v2). A different chat starts without one.
	const [searching, setSearching] = useState(false)
	// biome-ignore lint/correctness/useExhaustiveDependencies: conversationId is the trigger, its value is not read
	useEffect(() => {
		setSearching(false)
	}, [conversationId])
	// biome-ignore lint/correctness/useExhaustiveDependencies: navigate and the current param are read only to skip a no-op write
	useEffect(() => {
		if (!pageV2) return
		const next = overviewTab ? OVERVIEW_PARAM_OF_TAB[overviewTab] : undefined
		if (next === overviewParam) return
		navigate({ to: '.', search: (prev) => ({ ...prev, overview: next }), replace: true })
	}, [pageV2, overviewTab])
	const threads = useConversationThreads(workspaceId, conversationId)
	const redesign = useChatHeaderThreads()
	// Reply threads in this chat that have replies the person has not seen: the header button's dot.
	const { data: replyThreadData } = useReplyThreads(workspaceId, {
		enabled: redesign,
		conversationId,
	})
	const unreadReplyThreads = useMemo(
		() => unreadThreadCount(replyThreadData?.threads ?? []),
		[replyThreadData],
	)
	const computersCount = (conversation?.participants ?? []).filter(
		(p) => p.actorType === 'agent',
	).length
	const messagesOldestFirst = useMemo(
		() => flattenMessagesOldestFirst(messagesData),
		[messagesData],
	)
	useChatOutcomeTracking(conversationId, messagesOldestFirst, messagesData !== undefined)
	const derivedLinked = useConversationLinked(messagesOldestFirst)
	const { items: linkedItems, count: linkedCount } = useResolvedLinkedItems(
		derivedLinked,
		workspaceId,
	)
	const [linkedFocus, setLinkedFocus] = useState<LinkedFocus | null>(null)
	const focusNonceRef = useRef(0)
	const linkedPanel = useMemo(
		() => ({
			openLinked: (target: { kind: 'object' | 'file'; id: string }) => {
				closeRepliesRef.current()
				focusNonceRef.current += 1
				setLinkedFocus({ ...target, nonce: focusNonceRef.current })
				setOverview({ tab: 'produced', sessionId: null })
			},
		}),
		[],
	)
	// biome-ignore lint/correctness/useExhaustiveDependencies: conversationId is the trigger, its value is not read
	useEffect(() => {
		setLinkedFocus(null)
	}, [conversationId])
	const threadsContext = useMemo(
		() => ({
			openThread: (sessionId: string) => {
				closeRepliesRef.current()
				setOverview({ tab: 'threads', sessionId })
			},
		}),
		[],
	)
	useSessionBudgetStopToast(workspaceId, conversationId)

	// Chat-level aggregate — one events fetch per chat time-window, shared
	// with the header count pill and the pane's body render. Enabled only
	// when the flag lights so a non-tester workspace never fires the query.
	const {
		producedObjects,
		producedFiles,
		totalCount,
		isLoading: producedLoading,
	} = useConversationProduced(workspaceId, conversationId)

	const toggleOverview = useCallback(() => {
		closeRepliesRef.current()
		// The first tab is Threads (chat-header-threads), then Items on the new page, else Background.
		setOverview((prev) =>
			prev
				? null
				: { tab: redesign ? 'replies' : pageV2 ? 'produced' : 'threads', sessionId: null },
		)
	}, [pageV2, redesign])
	const openReplies = useCallback(
		(rootId: number) => {
			setOverview(null)
			navigate({ to: '.', search: (prev) => ({ ...prev, thread: rootId }) })
		},
		[navigate],
	)

	// Pulse the Overview dot when threads or produced items changed since the
	// pane was last open. "Seen" is remembered per chat so a reload doesn't
	// re-announce what the person already looked at.
	const overviewSignature = useMemo(
		() =>
			`${threads.map((t) => `${t.id}:${t.status}:${t.awaiting ? 'w' : ''}`).join('|')}#${totalCount}#${linkedCount}`,
		[threads, totalCount, linkedCount],
	)
	const [seenSignature, setSeenSignature] = useState<string | null>(() =>
		readSeenOverview(conversationId),
	)
	useEffect(() => {
		setSeenSignature(readSeenOverview(conversationId))
	}, [conversationId])
	useEffect(() => {
		if (!overview) return
		setSeenSignature(overviewSignature)
		writeSeenOverview(conversationId, overviewSignature)
	}, [overview, overviewSignature, conversationId])
	const overviewHasNew =
		!overview &&
		(threads.length > 0 || totalCount > 0 || linkedCount > 0) &&
		overviewSignature !== seenSignature

	// P toggles the Overview pane. Skipped when the user is typing in an
	// editable element (input/textarea/contentEditable) so composer keystrokes
	// aren't hijacked — same shape as the shortcut policy in the command
	// palette.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.metaKey || e.ctrlKey || e.altKey) return
			if (e.key !== 'p' && e.key !== 'P') return
			const target = e.target as HTMLElement | null
			if (!target) return
			const tag = target.tagName
			if (tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable) return
			e.preventDefault()
			toggleOverview()
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [toggleOverview])

	const announcement = useOriginDeepLinkScroll({
		messageId: deepLinkMessageId ?? null,
		dataTrigger: messagesData,
	})

	// Where the right slot sits. The layout tells us when the columns have no room for it beside the
	// conversation (the list has then already folded to a rail): from 1024 it slides over the
	// conversation as a 400px panel, below that it is a bottom sheet. Off the flag it is the old
	// rule: a column from 1280, a bottom sheet under that.
	const layout = useReportDrawerOpen(pageV2 && (openThreadRootId != null || overview !== null))
	const slot: 'column' | 'panel' | 'sheet' =
		pageV2 && layout
			? layout.drawerMode === 'inline'
				? 'column'
				: isLgViewport
					? 'panel'
					: 'sheet'
			: isDesktop
				? 'column'
				: 'sheet'

	// Jump to message: the same pulse the Origin deep-link uses, set directly because that hook
	// fires once per message id. On a bottom sheet the sheet closes first so the transcript is
	// in view.
	const jumpTimerRef = useRef<number | null>(null)
	// biome-ignore lint/correctness/useExhaustiveDependencies: conversationId is the trigger, its value is not read
	useEffect(
		() => () => {
			if (jumpTimerRef.current !== null) window.clearTimeout(jumpTimerRef.current)
		},
		[conversationId],
	)
	const jumpToMessage = useCallback(
		(messageId: number) => {
			if (slot === 'sheet') setOverview(null)
			if (jumpTimerRef.current !== null) window.clearTimeout(jumpTimerRef.current)
			jumpTimerRef.current = window.setTimeout(
				() => {
					jumpTimerRef.current = null
					const node = document.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`)
					if (!node) {
						// Older than the pages loaded so far; the transcript loads more as it scrolls up.
						toast.info('That message is further up. Scroll up in the chat to load it.')
						return
					}
					node.scrollIntoView({ behavior: 'smooth', block: 'start' })
					node.dataset.originPulse = 'true'
					window.setTimeout(() => delete node.dataset.originPulse, 2200)
				},
				slot === 'sheet' ? 300 : 0,
			)
		},
		[slot],
	)
	const consumeLinkedFocus = useCallback(() => setLinkedFocus(null), [])
	// A focus request that was never acted on (item not listed) must not linger into a later open.
	const linkedTabOpen = overview?.tab === 'produced'
	useEffect(() => {
		if (!linkedTabOpen) setLinkedFocus(null)
	}, [linkedTabOpen])

	const overviewNode = overview ? (
		<OverviewPane
			workspaceId={workspaceId}
			conversationId={conversationId}
			tab={overview.tab}
			onTabChange={(tab) => setOverview({ tab, sessionId: null })}
			threadsCount={threads.length}
			unreadReplyThreads={unreadReplyThreads}
			computersCount={computersCount}
			openSessionId={overview.sessionId}
			onOpenSession={(sessionId) => setOverview({ tab: 'threads', sessionId })}
			producedObjects={producedObjects}
			producedFiles={producedFiles}
			producedLoading={producedLoading}
			linkedItems={linkedItems}
			linkedFocus={linkedFocus}
			onFocusConsumed={consumeLinkedFocus}
			onJumpToMessage={jumpToMessage}
			onClose={() => setOverview(null)}
			v2={pageV2}
			className="h-full"
		/>
	) : null

	// One right slot at a time: an open reply thread takes it over from the Overview.
	const rail = openThreadRootId
		? {
				label: 'Thread pane',
				title: 'Thread',
				description: 'The replies under one message.',
				node: (
					<MessageThreadPane
						key={openThreadRootId}
						workspaceId={workspaceId}
						conversationId={conversationId}
						rootId={openThreadRootId}
						onClose={closeReplies}
						v2={pageV2}
					/>
				),
				onClose: closeReplies,
			}
		: overview
			? {
					label: 'Overview pane',
					title: 'Overview',
					description:
						'Work this chat handed to other agents, what it produced, and what it links to.',
					node: overviewNode,
					onClose: () => setOverview(null),
				}
			: null

	return (
		<LinkedPanelContext.Provider value={linkedPanel}>
			<ThreadsPaneContext.Provider value={threadsContext}>
				<div className="relative flex min-h-0 flex-1">
					{/* `min-w-0` caps min-content on the cross axis so a wide descendant
			    (markdown table, long unbroken URL) can't widen this column past the
			    viewport. Without it the column — and its header/composer children —
			    blow out past the phone's right edge, which `overflow-x: clip` on
			    html/body then hides instead of surfacing as a scrollbar. */}
					<ChatDropZone
						onFiles={handleWindowDrop}
						className="relative flex min-h-0 min-w-0 flex-1 flex-col"
					>
						{/* The header and the composer float over the transcript, which fills the whole
						    column and pads itself by their measured heights (see FLOATING_EDGE). */}
						<div ref={headerBarRef} className={cn(FLOATING_EDGE, 'top-0 bg-background pb-3')}>
							<ThreadHeader
								workspaceId={workspaceId}
								conversationId={conversationId}
								overviewOpen={overview !== null}
								overviewHasNew={overviewHasNew}
								unreadThreadCount={unreadReplyThreads}
								onToggleOverview={toggleOverview}
								onSearch={pageV2 ? () => setSearching(true) : undefined}
								v2={pageV2}
								waitingAgentId={waitingAgentId}
							/>
							{pageV2 && searching ? (
								<ChatSearchBar
									key={conversationId}
									workspaceId={workspaceId}
									conversationId={conversationId}
									onJump={jumpToMessage}
									onClose={() => setSearching(false)}
								/>
							) : null}
							<ArchivedBar workspaceId={workspaceId} conversationId={conversationId} />
						</div>
						<ThreadMessages
							className="pt-[calc(var(--thread-header-h,4.5rem)+18px)] pb-[calc(var(--thread-composer-h,6.75rem)+6px)] scroll-pt-[max(0px,calc(var(--thread-header-h,4.5rem)-54px))] scroll-pb-[calc(var(--thread-composer-h,6.75rem)+6px)]"
							workspaceId={workspaceId}
							conversationId={conversationId}
							onPickStep={requestComposer}
							onPickStarter={requestStarter}
							onSendStep={sendStep}
							sendingStep={sendMessage.isPending}
							onOpenReplies={openReplies}
							editRequest={editRequest}
							jumpToLatest={pageV2}
							onWaitingAgentChange={setWaitingAgentId}
						/>
						{/* Live region for the Origin deep-link jump — announced once per
				    navigation (spec §7 accessibility). Kept out of ThreadMessages so
				    it isn't torn down when the message list scrolls. `<output>` has
				    an implicit `role="status"` + `aria-live="polite"`. */}
						<output className="sr-only">{announcement}</output>
						{/* No rule above the composer (mockup 517): the composer draws its own
				    border, and a second full-bleed hairline behind it cut the thread in
				    half. The gutter matches the header's and the transcript's so the
				    three stack on one vertical edge. */}
						<div ref={composerBarRef} className={cn(FLOATING_EDGE, 'bottom-0 pt-4')}>
							<LiveCallComposerSlot />
							<div className="px-[var(--chat-gut)] pt-2.5 pb-[max(0.875rem,env(safe-area-inset-bottom))]">
								<PlanLimitComposerGate workspaceId={workspaceId} enabled={planPercent}>
									<ThreadComposer
										workspaceId={workspaceId}
										conversationId={conversationId}
										fillRequest={fillRequest}
										fileDrop={fileDrop}
										onEditLast={requestEditLast}
									/>
								</PlanLimitComposerGate>
							</div>
						</div>
					</ChatDropZone>
					{/* Wide desktop (≥1280): persistent right-rail column at 440px, sliding
			    in on --duration-slide + ease-emphasized. Reduced motion drops the
			    animation via `motion-reduce:animate-none` — the underlying
			    Tailwind utility zeros the duration to the base ~0ms, matching
			    the "Reduced motion drops to 0.001ms" requirement. */}
					{rail && slot === 'column' ? (
						<aside
							aria-label={rail.label}
							className={cn(
								'duration-slide ease-emphasized shrink-0 border-l border-border motion-safe:animate-in motion-safe:slide-in-from-right motion-reduce:animate-none',
								pageV2 ? 'w-[400px]' : 'w-[440px]',
							)}
						>
							{rail.node}
						</aside>
					) : null}
					{rail && slot === 'panel' ? (
						<aside
							aria-label={rail.label}
							className="duration-slide ease-emphasized absolute inset-y-0 right-0 z-20 w-[400px] max-w-full border-l border-border bg-background shadow-lg motion-safe:animate-in motion-safe:slide-in-from-right motion-reduce:animate-none"
						>
							{rail.node}
						</aside>
					) : null}
					{rail && slot === 'sheet' ? (
						<Sheet open onOpenChange={(open) => !open && rail.onClose()}>
							<SheetContent side="bottom" className="h-[85dvh] rounded-t-lg p-0" hideCloseButton>
								<SheetHeader className="sr-only">
									<SheetTitle>{rail.title}</SheetTitle>
									<SheetDescription>{rail.description}</SheetDescription>
								</SheetHeader>
								{rail.node}
							</SheetContent>
						</Sheet>
					) : null}
				</div>
			</ThreadsPaneContext.Provider>
		</LinkedPanelContext.Provider>
	)
}
