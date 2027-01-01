import { PREVIEW_BOUNDS_ATTR } from '@/components/chat/linked-object-reference'
import { MessageActivity } from '@/components/chat/message-activity'
import { MessageBubble } from '@/components/chat/message-bubble'
import { MessageDivider } from '@/components/chat/message-divider'
import { ThreadComposer } from '@/components/chat/thread-composer'
import { EmptyState } from '@/components/shared/empty-state'
import { FloatingFooter } from '@/components/shared/floating-footer'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
	flattenMessagesOldestFirst,
	useConversation,
	useConversationMessages,
	useMarkThreadRead,
	useReplyThreads,
	useThreadReplies,
} from '@/hooks/use-conversation'
import { useConversationActivity } from '@/hooks/use-conversation-activity'
import { useIsDesktopViewport } from '@/hooks/use-mobile'
import { ApiError } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import {
	defaultReplyRecipient,
	newRepliesDividerLabel,
	threadParticipantIds,
} from '@/lib/message-threads'
import { answeredQuestionIds } from '@/lib/question-answers'
import { X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

interface MessageThreadPaneProps {
	workspaceId: string
	conversationId: string
	rootId: number
	onClose: () => void
	className?: string
}

/**
 * The reply thread under one top-level message: the root, its replies oldest
 * first, and a composer that posts under it. The chat route renders it with
 * `key={rootId}`, so scroll, the "also send to chat" box and the draft reset
 * when a different root opens.
 */
export function MessageThreadPane({
	workspaceId,
	conversationId,
	rootId,
	onClose,
	className,
}: MessageThreadPaneProps) {
	const { t } = useTranslation('chats')
	const self = getStoredActor()
	const { data: conversation } = useConversation(conversationId, workspaceId)
	const groupChat =
		(conversation?.participants ?? []).filter((p) => p.actorType === 'agent').length > 1
	const main = useConversationMessages(conversationId, workspaceId)
	const mainMessages = useMemo(() => flattenMessagesOldestFirst(main.data), [main.data])
	const mainRoot = mainMessages.find((m) => m.id === rootId)
	// A root older than the loaded main pages comes from the thread list instead.
	const replyThreads = useReplyThreads(workspaceId, { enabled: !mainRoot && !main.isLoading })
	const listed = replyThreads.data?.threads.find(
		(t) => t.root.id === rootId && t.conversationId === conversationId,
	)
	const root = mainRoot ?? listed?.root
	const summary = mainRoot?.thread ?? listed?.thread ?? null

	const replies = useThreadReplies(conversationId, workspaceId, rootId)
	const replyMessages = useMemo(() => flattenMessagesOldestFirst(replies.data), [replies.data])

	// Activity pairs reply messages to turns 1:1 in order, so it gets everything we hold.
	const everything = useMemo(() => {
		const byId = new Map(mainMessages.map((m) => [m.id, m]))
		for (const m of replyMessages) byId.set(m.id, m)
		return [...byId.values()].sort((a, b) => a.id - b.id)
	}, [mainMessages, replyMessages])
	// Which questions in this thread are answered, so a picked or dismissed card collapses here too.
	const answeredQuestions = useMemo(
		() => answeredQuestionIds(everything, self?.id),
		[everything, self?.id],
	)
	const { byReplyMessageId, byTriggerMessageId, fallback } = useConversationActivity(
		workspaceId,
		conversationId,
		everything,
		{ threadRootId: rootId },
	)

	// A turn that has no message tag yet (its first moments) hangs under the newest message. When
	// that message is a reply in this thread, the wait belongs here, not in the main chat. This
	// thread's own session always waits here, whichever message is newest.
	const newest = everything[everything.length - 1]
	const newestIsHere = !!newest && newest.threadRootId === rootId && !newest.threadAlsoInChannel
	const fallbackHere = fallback.filter((turn) => turn.threadRootId === rootId || newestIsHere)

	const markRead = useMarkThreadRead(conversationId, workspaceId)
	const markReadMutate = markRead.mutate
	const lastMarkedRef = useRef(0)
	const newestConfirmedId = replyMessages.reduce((max, m) => (m.id > max ? m.id : max), 0)
	// Only while the pane is open: a reply that lands with the pane closed is not read.
	useEffect(() => {
		if (newestConfirmedId <= lastMarkedRef.current) return
		lastMarkedRef.current = newestConfirmedId
		markReadMutate({ rootId, lastReadMessageId: newestConfirmedId })
	}, [newestConfirmedId, rootId, markReadMutate])

	// The summary counts every reply; the loaded pages only the ones fetched so far.
	// Replies the person does not read (see the list below) are not counted, like on the server.
	const shownReplies = replyMessages.filter(
		(m) => !(m.metadata?.helper_return || m.metadata?.hidden_from_chat),
	).length
	const totalReplies = Math.max(summary?.replyCount ?? 0, shownReplies)

	// What was new when the thread opened. Opening marks it read, so the summary's count drops to
	// zero a moment later; the divider keeps the count and the reply it points at from the first look.
	const [newAtOpen, setNewAtOpen] = useState<number | null>(null)
	useEffect(() => {
		if (newAtOpen === null && summary) setNewAtOpen(summary.unreadCount)
	}, [summary, newAtOpen])
	const [firstNewReplyId, setFirstNewReplyId] = useState<number | null>(null)
	useEffect(() => {
		if (firstNewReplyId !== null || !newAtOpen || replies.isLoading) return
		// The unread ones are the newest replies by other people.
		const others = replyMessages.filter(
			(m) => m.actorId !== self?.id && !(m.metadata?.helper_return || m.metadata?.hidden_from_chat),
		)
		if (others.length >= newAtOpen) setFirstNewReplyId(others[others.length - newAtOpen].id)
	}, [firstNewReplyId, newAtOpen, replies.isLoading, replyMessages, self?.id])
	const everyReplyNew = !!newAtOpen && !!summary && newAtOpen >= summary.replyCount

	const [alsoInChannel, setAlsoInChannel] = useState(false)
	const recipient = useMemo(
		() =>
			root
				? defaultReplyRecipient(
						root,
						[...(summary?.participants ?? []), ...(conversation?.participants ?? [])],
						self?.id,
					)
				: null,
		[root, summary?.participants, conversation?.participants, self?.id],
	)

	// Only the people in this thread, not the whole chat, lead the composer's mention list.
	const participantIds = useMemo(
		() => (root ? threadParticipantIds(root, replyMessages, summary?.participants) : []),
		[root, replyMessages, summary?.participants],
	)

	const reply = useMemo(
		() => ({
			rootId,
			recipient,
			alsoInChannel,
			participantIds,
			onSent: () => setAlsoInChannel(false),
		}),
		[rootId, recipient, alsoInChannel, participantIds],
	)

	const paneRef = useRef<HTMLDivElement | null>(null)
	const scrollerRef = useRef<HTMLDivElement | null>(null)
	const bottomRef = useRef<HTMLDivElement | null>(null)
	const nearBottomRef = useRef(true)
	const replyCount = replyMessages.length
	const lastReplyCountRef = useRef(0)
	useEffect(() => {
		const grew = replyCount > lastReplyCountRef.current
		lastReplyCountRef.current = replyCount
		if (grew && nearBottomRef.current) bottomRef.current?.scrollIntoView({ block: 'end' })
	}, [replyCount])

	const isDesktop = useIsDesktopViewport()
	const rootReady = !!root
	// Focus the reply box when the thread opens, on desktop only: on a phone or tablet it would raise
	// the keyboard over the sheet for someone who just wants to read.
	// biome-ignore lint/correctness/useExhaustiveDependencies: rootReady only decides when the composer exists; it is not read inside.
	useEffect(() => {
		if (!isDesktop) return
		const frame = requestAnimationFrame(() =>
			// The reply box's accessible name, as ThreadComposer labels it in the shown language.
			paneRef.current
				?.querySelector<HTMLElement>(`[aria-label="${t('threadComposer.replyInThread')}"]`)
				?.focus(),
		)
		return () => cancelAnimationFrame(frame)
	}, [rootReady, isDesktop, t])

	const handleScroll = () => {
		const el = scrollerRef.current
		if (!el) return
		nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120
	}

	const resolving = !root && (main.isLoading || replyThreads.isLoading)
	const notFound = !root || (markRead.error instanceof ApiError && markRead.error.status === 404)

	return (
		<div
			ref={paneRef}
			aria-label={t('messageThreadPane.thread')}
			onKeyDown={(e) => {
				if (e.key === 'Escape' && !e.defaultPrevented) onClose()
			}}
			className={cn('relative flex h-full min-h-0 w-full flex-col bg-surface-sunken', className)}
		>
			<div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
				<div className="min-w-0">
					<h2 className="text-sm font-semibold text-foreground">{t('messageThreadPane.thread')}</h2>
					{conversation && root ? (
						<p className="truncate text-xs text-muted-foreground">
							{conversation.title} · {root.actorName}
						</p>
					) : null}
				</div>
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							type="button"
							variant="ghost"
							size="icon"
							className="size-8 rounded-full pointer-coarse:size-11"
							onClick={onClose}
							aria-label={t('messageThreadPane.closeThread')}
						>
							<X size={14} />
						</Button>
					</TooltipTrigger>
					<TooltipContent>{t('messageThreadPane.closeEsc')}</TooltipContent>
				</Tooltip>
			</div>
			{resolving ? (
				<div className="flex flex-1 items-center justify-center">
					<Spinner />
				</div>
			) : notFound || !root ? (
				<EmptyState
					className="flex-1"
					title={t('messageThreadPane.thisThreadCouldntBeFound')}
					description={t('messageThreadPane.theMessageMayHaveBeen')}
					action={
						<Button variant="link" size="sm" onClick={onClose}>
							{t('messageThreadPane.close')}
						</Button>
					}
				/>
			) : (
				<>
					<div
						ref={scrollerRef}
						onScroll={handleScroll}
						// The scroller clips a chip's hover preview, so the preview places itself inside it.
						{...{ [PREVIEW_BOUNDS_ATTR]: '' }}
						data-floating-scroller
						// `pt-9` leaves room for the hover toolbar above the first message.
						className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pt-9 pb-[calc(var(--reply-composer-h,6rem)+8px)] scroll-pb-[calc(var(--reply-composer-h,6rem)+8px)]"
					>
						<MessageBubble
							workspaceId={workspaceId}
							message={root}
							questionAnswer={answeredQuestions.get(root.id)}
							activity={(byReplyMessageId.get(root.id) ?? []).map((turn, i) => (
								<MessageActivity
									groupChat={groupChat}
									key={`${turn.sessionId}-above-${i}`}
									workspaceId={workspaceId}
									turn={turn}
									layout="inline"
								/>
							))}
						/>
						{everyReplyNew && newAtOpen ? (
							<MessageDivider tone="brand" label={newRepliesDividerLabel(newAtOpen, newAtOpen)} />
						) : (
							<MessageDivider
								label={
									totalReplies === 0
										? t('messageThreadPane.noRepliesYet')
										: t('messageThreadPane.replyCount', { count: totalReplies })
								}
							/>
						)}
						{replies.hasNextPage ? (
							<div className="flex justify-center">
								<Button
									type="button"
									variant="ghost"
									size="sm"
									onClick={() => replies.fetchNextPage()}
									disabled={replies.isFetchingNextPage}
								>
									{replies.isFetchingNextPage ? (
										<Spinner />
									) : (
										t('messageThreadPane.loadEarlierReplies')
									)}
								</Button>
							</div>
						) : null}
						{replies.isLoading ? (
							<div className="flex justify-center">
								<Spinner />
							</div>
						) : null}
						{replyMessages.map((reply) => {
							const started = (byTriggerMessageId.get(reply.id) ?? []).map((turn, i) => (
								<MessageActivity
									groupChat={groupChat}
									key={`${turn.sessionId}-below-${i}`}
									workspaceId={workspaceId}
									turn={turn}
								/>
							))
							// A helper's result handed back to the agent, or a card button's nudge: the
							// agent gets it, the person does not read it (the main chat hides it too).
							// The turn it started still shows, so the wait for the answer is visible.
							if (reply.metadata?.helper_return || reply.metadata?.hidden_from_chat) {
								return started.length > 0 ? (
									<div key={reply.id} className="flex flex-col gap-1">
										{started}
									</div>
								) : null
							}
							return (
								<div key={reply.id} data-message-id={reply.id} className="flex flex-col gap-1">
									{!everyReplyNew && reply.id === firstNewReplyId && newAtOpen ? (
										<MessageDivider
											tone="brand"
											label={newRepliesDividerLabel(newAtOpen, totalReplies)}
										/>
									) : null}
									<MessageBubble
										workspaceId={workspaceId}
										message={reply}
										questionAnswer={answeredQuestions.get(reply.id)}
										activity={(byReplyMessageId.get(reply.id) ?? []).map((turn, i) => (
											<MessageActivity
												groupChat={groupChat}
												key={`${turn.sessionId}-above-${i}`}
												workspaceId={workspaceId}
												turn={turn}
												layout="inline"
											/>
										))}
									/>
									{started}
								</div>
							)
						})}
						{fallbackHere.map((turn, i) => (
							<MessageActivity
								groupChat={groupChat}
								key={`${turn.sessionId}-pending-${i}`}
								workspaceId={workspaceId}
								turn={turn}
							/>
						))}
						<div ref={bottomRef} />
					</div>
					<FloatingFooter
						name="--reply-composer-h"
						keepAtBottom
						className="flex flex-col gap-2 bg-surface-sunken px-4 pt-2 pb-3.5"
					>
						<ThreadComposer
							workspaceId={workspaceId}
							conversationId={conversationId}
							reply={reply}
							onEscape={onClose}
						/>
						<div className="flex items-center gap-2">
							<Checkbox
								id={`also-in-channel-${rootId}`}
								checked={alsoInChannel}
								onCheckedChange={(checked) => setAlsoInChannel(checked === true)}
							/>
							<Label
								htmlFor={`also-in-channel-${rootId}`}
								className="text-xs text-muted-foreground"
							>
								{t('messageThreadPane.alsoSendToChat')}
							</Label>
						</div>
					</FloatingFooter>
				</>
			)}
		</div>
	)
}
