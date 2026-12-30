import { Composer } from '@/components/chat/chat'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { RelativeTime } from '@/components/shared/relative-time'
import { Button } from '@/components/ui/button'
import {
	ResponsiveDialog,
	ResponsiveDialogContent,
	ResponsiveDialogDescription,
	ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { useDefaultChatAgent } from '@/hooks/use-actors'
import { type BriefingCard, useBriefings } from '@/hooks/use-briefings'
import { useCreateConversation } from '@/hooks/use-conversations'
import { trackBriefingViewed } from '@/lib/analytics'
import {
	isSlideDeck,
	jumpToBriefing,
	stepStory,
	storyFill,
	storyPageCount,
} from '@/lib/briefing-sequence'
import {
	askAboutSlideDraft,
	briefingChatAttachments,
	isBriefingSeen,
	markBriefingSeen,
	orderBriefingRow,
	pickBriefingChatAgent,
	seenBriefingStamps,
	tellMeMoreMessage,
} from '@/lib/briefing-stories'
import {
	type ChatSelectionFile,
	EMPTY_CHAT_SELECTION,
	buildOneShotActionPrompt,
	chatSelectionReducer,
} from '@/lib/chat-selection'
import { cn } from '@/lib/cn'
import {
	VIEWER_GOTO_PAGE_MESSAGE,
	VIEWER_PAGE_MESSAGE,
	VIEWER_STEP_MESSAGE,
	prepareMiniAppHtml,
	prepareStoryHtml,
} from '@/lib/mini-app'
import { Link, useNavigate } from '@tanstack/react-router'
import {
	ArrowUpRight,
	ChevronLeft,
	ChevronRight,
	Loader2,
	MessageCircleQuestion,
	MessageSquare,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

function BriefingTile({
	card,
	seen,
	onOpen,
}: {
	card: BriefingCard
	seen: boolean
	onOpen: () => void
}) {
	const { t } = useTranslation('objects')
	const { tile } = card
	const spoken = tile
		? [tile.value, tile.label, card.headline].filter(Boolean).join(', ')
		: card.headline
	return (
		<button
			type="button"
			onClick={onOpen}
			aria-label={t(seen ? 'foryou.briefing.tileSeen' : 'foryou.briefing.tileNew', {
				author: card.author.name,
				spoken,
			})}
			data-testid="briefing-card"
			data-seen={seen}
			className={cn(
				'flex h-31 w-50 shrink-0 snap-start flex-col rounded-[20px] p-4.5 text-left transition-colors duration-150',
				seen ? 'bg-muted hover:bg-border' : 'bg-brand-subtle hover:bg-border',
			)}
		>
			{tile ? (
				<>
					<span
						data-testid="briefing-tile-value"
						className={cn(
							'truncate text-[34px] font-bold leading-[1.1] tracking-[-0.02em]',
							seen ? 'text-muted-foreground' : 'text-foreground',
						)}
					>
						{tile.value}
					</span>
					{tile.label && (
						<span
							data-testid="briefing-tile-label"
							className="mt-1 line-clamp-2 text-[15px] leading-[1.25] text-muted-foreground"
						>
							{tile.label}
						</span>
					)}
				</>
			) : (
				<span
					className={cn(
						'line-clamp-3 text-[19px] font-bold leading-[1.2] tracking-[-0.02em] text-pretty',
						seen ? 'text-muted-foreground' : 'text-foreground',
					)}
				>
					{card.headline}
				</span>
			)}
		</button>
	)
}

/**
 * The page behind a card, in a wide two-pane viewer: the page on the left (a segment per
 * briefing along its top, Previous / Next under it) and a conversation panel on the right
 * ("Talk to <agent>": the chat composer plus a Tell me more chip). Below `md` it is a full
 * page with the conversation under the page.
 *
 * One pager walks the whole sequence, like stories: Next goes through the slides of the open
 * briefing and on to the first slide of the next one, Previous the other way. The segments along
 * the top are one per briefing and fill as its slides advance; a click jumps to that briefing.
 * Arrow keys, J / K and a swipe move one slide, from inside the frame as well. A page that is not
 * a slide deck counts as one page.
 *
 * The HTML is agent-written, so it renders the same way every other HTML file
 * does: in a sandboxed `srcdoc` frame with the platform CSP injected and no
 * `allow-same-origin`, which keeps it off our origin's cookies, storage and DOM.
 */
function BriefingViewer({
	workspaceId,
	cards,
	index,
	onIndexChange,
	onClose,
}: {
	workspaceId: string
	cards: BriefingCard[]
	index: number
	onIndexChange: (next: number) => void
	onClose: () => void
}) {
	const { t } = useTranslation('objects')
	const card = cards[index]
	// The open briefing's slide, and the slide its frame opened on (it changes only when the
	// briefing does, so a move inside a briefing never reloads the frame).
	const [slide, setSlide] = useState(0)
	const [entrySlide, setEntrySlide] = useState(0)
	const frameRef = useRef<HTMLIFrameElement>(null)
	// Counted from the pages themselves, so Previous from a first slide knows the last slide of
	// the briefing before without loading it first.
	const counts = useMemo(() => cards.map((entry) => storyPageCount(entry.html)), [cards])
	const isDeck = useMemo(() => isSlideDeck(card?.html), [card?.html])
	const srcDoc = useMemo(() => {
		if (!card?.html) return ''
		return isDeck ? prepareStoryHtml(card.html, entrySlide) : prepareMiniAppHtml(card.html)
	}, [card?.html, isDeck, entrySlide])
	const position = { index, slide }
	const pageCount = counts[index] ?? 1
	const fill = storyFill(counts, position)
	const hasPrevious = stepStory(counts, position, -1) !== null
	const hasNext = stepStory(counts, position, 1) !== null
	const navigate = useNavigate()

	const moveTo = (next: { index: number; slide: number }) => {
		setSlide(next.slide)
		if (next.index !== index) {
			setEntrySlide(next.slide)
			onIndexChange(next.index)
			return
		}
		frameRef.current?.contentWindow?.postMessage(
			{ type: VIEWER_GOTO_PAGE_MESSAGE, page: next.slide },
			'*',
		)
	}
	const step = (delta: 1 | -1) => {
		const next = stepStory(counts, position, delta)
		if (next) moveTo(next)
	}
	// The frame's messages and the key handler outlive a render, so they call the latest of these.
	const stepRef = useRef(step)
	stepRef.current = step
	const slideRef = useRef(slide)
	slideRef.current = slide

	const createConversation = useCreateConversation(workspaceId)
	const defaultAgent = useDefaultChatAgent()
	const [selection, dispatchSelection] = useReducer(chatSelectionReducer, EMPTY_CHAT_SELECTION)
	const [sendError, setSendError] = useState<string | null>(null)
	// "Ask about this slide" fills and focuses the conversation's own composer; no new input.
	const [fillRequest, setFillRequest] = useState<{ text: string; nonce: number } | null>(null)

	// A person tagged in the composer overrides the recipient, like the brief drawer does.
	const firstMentionId = selection.agents[0] ?? null
	const agent = firstMentionId
		? { id: firstMentionId, name: selection.agentNames[firstMentionId] ?? '' }
		: card
			? pickBriefingChatAgent(card.author, defaultAgent)
			: null

	// Starts the chat for the reader and sends the message: the press is the ask. The page goes
	// along as a real attachment, so the agent opens the briefing itself rather than guessing
	// from the title.
	const startChat = async (
		content: string,
		files: Array<{ fileId: string; name: string; mimeType?: string; sizeBytes?: number }> = [],
		initialMessage: string = content,
	) => {
		if (!card || createConversation.isPending) return
		if (!agent) {
			toast.error(t('foryou.briefing.noAgentToast'))
			throw new Error('No agent available to start a chat')
		}
		const conversation = await createConversation.mutateAsync({
			title: card.headline,
			participant_actor_ids: [agent.id],
			initial_message: initialMessage,
			initial_message_metadata: { attachments: briefingChatAttachments(card, files) },
		})
		onClose()
		navigate({
			to: '/$workspaceId/chats/$conversationId',
			params: { workspaceId, conversationId: conversation.id },
		})
	}

	const tellMeMore = async () => {
		if (!card) return
		try {
			await startChat(tellMeMoreMessage(card.headline))
		} catch {
			toast.error(t('foryou.briefing.startFailed'))
		}
	}

	const askAboutSlide = () => {
		if (!card) return
		setFillRequest((prev) => ({
			text: askAboutSlideDraft(card.headline, index + 1, cards.length),
			nonce: (prev?.nonce ?? 0) + 1,
		}))
	}

	const onSend = async (content: string, extras?: { files: ChatSelectionFile[] }) => {
		setSendError(null)
		const files = [...selection.files, ...(extras?.files ?? [])]
		const hasContext = selection.objects.length > 0 || selection.notifications.length > 0
		try {
			await startChat(
				content,
				files,
				hasContext
					? buildOneShotActionPrompt(content, selection.objects, selection.notifications)
					: content,
			)
			dispatchSelection({ type: 'clear_all' })
		} catch (error) {
			setSendError(error instanceof Error ? error.message : t('foryou.briefing.startFailed'))
			throw error
		}
	}

	useEffect(() => {
		function onKeydown(event: KeyboardEvent) {
			if (event.metaKey || event.ctrlKey || event.altKey) return
			// Typing in the conversation box must not turn the page.
			const target = event.target
			if (
				target instanceof HTMLElement &&
				(target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
			) {
				return
			}
			if (['ArrowDown', 'ArrowRight', 'j'].includes(event.key)) {
				event.preventDefault()
				stepRef.current(1)
			} else if (['ArrowUp', 'ArrowLeft', 'k'].includes(event.key)) {
				event.preventDefault()
				stepRef.current(-1)
			}
		}
		window.addEventListener('keydown', onKeydown)
		return () => window.removeEventListener('keydown', onKeydown)
	}, [])

	// A deck's frame reports its slide and asks for steps (keys and swipes inside it). Only the
	// frame this viewer rendered is listened to. A report that disagrees with the position (a move
	// sent before the frame had loaded was lost) is answered with the position, once.
	useEffect(() => {
		function onMessage(event: MessageEvent) {
			const frame = frameRef.current?.contentWindow
			if (!frame || event.source !== frame) return
			const data = event.data as {
				type?: string
				delta?: unknown
				index?: unknown
				total?: unknown
			}
			if (data?.type === VIEWER_STEP_MESSAGE) {
				if (data.delta === 1 || data.delta === -1) stepRef.current(data.delta)
			} else if (data?.type === VIEWER_PAGE_MESSAGE) {
				const total = typeof data.total === 'number' ? data.total : 0
				if (
					typeof data.index === 'number' &&
					data.index !== slideRef.current &&
					slideRef.current < total
				) {
					frame.postMessage({ type: VIEWER_GOTO_PAGE_MESSAGE, page: slideRef.current }, '*')
				}
			}
		}
		window.addEventListener('message', onMessage)
		return () => window.removeEventListener('message', onMessage)
	}, [])

	if (!card) return null

	const agentName = agent?.name || t('foryou.briefing.theAgent')

	return (
		<ResponsiveDialog open onOpenChange={(open) => !open && onClose()}>
			<ResponsiveDialogContent
				data-testid="briefing-viewer"
				overlayClassName="bg-black/50"
				className="flex h-dvh max-h-dvh w-full max-w-none flex-col gap-0 overflow-hidden rounded-none border-0 p-0 md:h-[88dvh] md:max-h-[88dvh] md:w-[calc(100%-2rem)] md:max-w-6xl md:flex-row md:rounded-2xl md:border md:shadow-xl"
			>
				<div className="flex min-h-0 min-w-0 flex-1 flex-col">
					<div className="flex flex-col gap-3 px-4 pb-3 pt-4">
						<nav className="flex gap-1 pr-12 md:pr-0" aria-label={t('foryou.briefing.listLabel')}>
							{cards.map((entry, position) => (
								<button
									key={entry.id}
									type="button"
									aria-label={t('foryou.briefing.segment', {
										n: position + 1,
										headline: entry.headline,
									})}
									aria-current={position === index}
									onClick={() => moveTo(jumpToBriefing(counts, position))}
									className="group flex-1 py-1"
								>
									<span className="block h-[3px] overflow-hidden rounded-full bg-border transition-colors duration-150 group-hover:bg-border-strong">
										<span
											data-testid="briefing-segment-fill"
											className="block h-full rounded-full bg-foreground"
											style={{ width: `${Math.round((fill[position] ?? 0) * 100)}%` }}
										/>
									</span>
								</button>
							))}
						</nav>
						<div className="flex items-center gap-2.5 pr-12 md:pr-0">
							<ActorAvatar name={card.author.name} type={card.author.type} size="md" />
							<div className="min-w-0 flex-1">
								<ResponsiveDialogTitle className="truncate text-sm font-semibold">
									{card.headline}
								</ResponsiveDialogTitle>
								<ResponsiveDialogDescription className="truncate text-xs">
									{card.author.name} · <RelativeTime date={card.updatedAt} />
								</ResponsiveDialogDescription>
							</div>
						</div>
					</div>
					{/* The page fills the whole pane, so a list under a headline gets the full column. */}
					<iframe
						key={card.id}
						ref={frameRef}
						title={card.headline}
						srcDoc={srcDoc}
						sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
						className="block min-h-0 w-full flex-1 bg-background"
					/>
					<div className="flex items-center gap-2 p-3">
						<Button
							type="button"
							variant="secondary"
							size="icon"
							className="shrink-0 rounded-full"
							aria-label={t('foryou.briefing.previous')}
							disabled={!hasPrevious}
							onClick={() => step(-1)}
						>
							<ChevronLeft aria-hidden />
						</Button>
						<span className="min-w-0 flex-1 text-center text-xs text-muted-foreground">
							{pageCount > 1 ? `${slide + 1} / ${pageCount}` : null}
						</span>
						<Button
							type="button"
							variant="secondary"
							size="icon"
							className="shrink-0 rounded-full"
							aria-label={t('foryou.briefing.next')}
							disabled={!hasNext}
							onClick={() => step(1)}
						>
							<ChevronRight aria-hidden />
						</Button>
						<Button asChild variant="secondary" size="icon" className="shrink-0 rounded-full">
							<Link
								to="/$workspaceId/files/$fileId"
								params={{ workspaceId, fileId: card.id }}
								aria-label={t('foryou.briefing.openPage')}
								title={t('foryou.briefing.openThePage')}
							>
								<ArrowUpRight aria-hidden />
							</Link>
						</Button>
					</div>
				</div>

				<aside
					aria-label={t('foryou.briefing.conversation')}
					className="flex shrink-0 flex-col border-t border-border bg-card md:w-72 md:border-l md:border-t-0 lg:w-96"
				>
					<div className="hidden flex-col gap-1 px-4 pb-3 pr-14 pt-4 md:flex">
						<h3 className="text-sm font-semibold">
							{t('foryou.briefing.talkTo', { name: agentName })}
						</h3>
						<p className="text-xs text-muted-foreground">
							{t('foryou.briefing.talkHint', { name: agentName })}
						</p>
					</div>
					<div className="mt-auto flex flex-col gap-3 p-3">
						<div className="flex flex-wrap gap-2">
							<Button
								type="button"
								variant="secondary"
								size="sm"
								className="rounded-full"
								onClick={tellMeMore}
								disabled={createConversation.isPending}
							>
								{createConversation.isPending ? (
									<Loader2 aria-hidden className="animate-spin" />
								) : (
									<MessageSquare aria-hidden />
								)}{' '}
								{t('foryou.briefing.tellMeMore')}
							</Button>
							<Button
								type="button"
								variant="secondary"
								size="sm"
								className="rounded-full"
								onClick={askAboutSlide}
								disabled={createConversation.isPending}
							>
								<MessageCircleQuestion aria-hidden /> {t('foryou.briefing.askSlide')}
							</Button>
						</div>
						<Composer
							workspaceId={workspaceId}
							onSend={onSend}
							longTextAsFile
							disabled={false}
							pending={createConversation.isPending}
							surface="pulse-bar"
							placeholder={t('foryou.briefing.placeholder', { name: agentName })}
							textareaLabel={t('foryou.briefing.textareaLabel')}
							selection={selection}
							onDispatchSelection={dispatchSelection}
							onRemoveAgent={(id) => dispatchSelection({ type: 'remove_agent', id })}
							onRemoveObject={(id) => dispatchSelection({ type: 'remove_object', id })}
							onRemoveNotification={(id) => dispatchSelection({ type: 'remove_notification', id })}
							onRemoveFile={(fileId) => dispatchSelection({ type: 'remove_file', fileId })}
							externalError={sendError}
							onDismissExternalError={() => setSendError(null)}
							fillRequest={fillRequest}
						/>
					</div>
				</aside>
			</ResponsiveDialogContent>
		</ResponsiveDialog>
	)
}

/**
 * Briefings — the row of cards at the top of For you (the web twin of the iOS
 * story row). Unseen cards lead with a brand ring; opening one marks it seen and
 * moves it to the end of the row. A page edited after it was read is unseen again.
 * With no briefings the row draws nothing.
 *
 * The viewer pages through the cards in the order they were written (newest
 * first), not the row's seen/unseen order, so Next never jumps around as pages
 * are marked seen.
 */
export function BriefingRow({ workspaceId }: { workspaceId: string }) {
	const { t } = useTranslation('objects')
	const { cards } = useBriefings(workspaceId)
	const [seen, setSeen] = useState(() => seenBriefingStamps())
	const [openIndex, setOpenIndex] = useState<number | null>(null)

	const row = useMemo(() => orderBriefingRow(cards, seen), [cards, seen])

	const open = useCallback(
		(index: number) => {
			const card = cards[index]
			if (!card) return
			markBriefingSeen(card)
			setSeen(seenBriefingStamps())
			setOpenIndex(index)
			trackBriefingViewed({ entity_id: card.id, entity_type: 'file', kind: 'story' })
		},
		[cards],
	)

	if (cards.length === 0) return null

	return (
		<section
			aria-label={t('foryou.briefing.listLabel')}
			data-testid="briefing-row"
			className="mt-8 mb-6"
		>
			<div className="-mx-1 flex snap-x scroll-px-1 gap-4 [overflow-anchor:none] overflow-x-auto px-1 pb-2">
				{row.map((card) => (
					<BriefingTile
						key={card.id}
						card={card}
						seen={isBriefingSeen(card, seen)}
						onOpen={() => open(cards.findIndex((c) => c.id === card.id))}
					/>
				))}
			</div>
			{openIndex !== null && (
				<BriefingViewer
					workspaceId={workspaceId}
					cards={cards}
					index={openIndex}
					onIndexChange={open}
					onClose={() => setOpenIndex(null)}
				/>
			)}
		</section>
	)
}
