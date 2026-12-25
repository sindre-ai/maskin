import { isSessionIdleAwaitingInput } from '@/components/agents/session-log-transcript'
import { Composer } from '@/components/chat/chat'
import { PREVIEW_BOUNDS_ATTR } from '@/components/chat/linked-object-reference'
import { MessageActivity } from '@/components/chat/message-activity'
import { MessageBubble } from '@/components/chat/message-bubble'
import { QuestionOptions } from '@/components/chat/question-options'
import { EmptyState } from '@/components/shared/empty-state'
import { FloatingFooter } from '@/components/shared/floating-footer'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useActors } from '@/hooks/use-actors'
import { flattenMessagesOldestFirst, useConversationMessages } from '@/hooks/use-conversation'
import type { ConversationThread } from '@/hooks/use-conversation-threads'
import {
	useContinueSession,
	useSendSessionInput,
	useSession,
	useSessionChainLogs,
} from '@/hooks/use-sessions'
import { getStoredActor } from '@/lib/auth'
import { EMPTY_CHAT_SELECTION, chatSelectionReducer } from '@/lib/chat-selection'
import { failureText, statusToPill } from '@/lib/handed-off-strip'
import { buildThreadChat } from '@/lib/session-thread'
import type { TFunction } from 'i18next'
import { Lock } from 'lucide-react'
import { useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

const OLD_FOLLOW_UP_MARK = 'What the person says now:\n'

/**
 * The text of a thread's first message. Follow-ups started before the person's own words
 * became the prompt carry a wrapper around them: only what the person said is theirs.
 */
function promptText(prompt: string, isFollowUp: boolean): string {
	if (!isFollowUp) return prompt
	const at = prompt.indexOf(OLD_FOLLOW_UP_MARK)
	return at === -1 ? prompt : prompt.slice(at + OLD_FOLLOW_UP_MARK.length)
}

/**
 * A sub-session drawn as a normal chat: the same bubbles and composer as the main chat,
 * with the agent's replies, its steps, and anything the person sent into it. The
 * transcript is the session's own log, so nothing here is stored as a chat message.
 */
export function SessionThread({
	workspaceId,
	conversationId,
	thread,
	promptAuthorName,
}: {
	workspaceId: string
	/** The chat the thread belongs to; null for a background run, which has no chat. */
	conversationId: string | null
	thread: ConversationThread
	/** Who the first message is from when no chat message carries it, such as a trigger. */
	promptAuthorName?: string
}) {
	const { t } = useTranslation('chats')
	const pill = statusToPill(thread.status)
	const live = pill === 'WORKING' || pill === 'QUEUED'
	// The newest session is the one a message goes into and whose state the thread shows.
	const { data: session } = useSession(thread.latestId, workspaceId)
	const chainLogs = useSessionChainLogs(thread.sessionIds, workspaceId, { live })
	const isLoading = chainLogs.some((q) => q.isLoading)
	const loadFailed = chainLogs.some((q) => q.isError)
	const logs = chainLogs[chainLogs.length - 1]?.data
	const { data: pages } = useConversationMessages(conversationId ?? '', workspaceId, {
		enabled: !!conversationId,
	})
	const me = getStoredActor()
	// Names for whoever typed into the run, so each message carries its own author.
	const { data: actors } = useActors(workspaceId)
	const resolveActor = useMemo(() => {
		const byId = new Map((actors ?? []).map((a) => [a.id, a]))
		return (id: string) => {
			const actor = byId.get(id)
			if (!actor) return undefined
			return {
				id: actor.id,
				name: actor.name,
				type: actor.type === 'agent' ? ('agent' as const) : ('human' as const),
			}
		}
	}, [actors])

	// Whoever handed the work off wrote the message the thread hangs from: that is who
	// the first bubble belongs to.
	const author = useMemo(
		() => ({ id: me?.id ?? '', name: me?.name ?? t('sessionThread.you'), type: 'human' as const }),
		[me?.id, me?.name, t],
	)
	// Whoever handed the work off wrote the message the thread hangs from: that is who the
	// first bubble belongs to.
	const handedOffBy = useMemo(() => {
		const from = flattenMessagesOldestFirst(pages).find((m) => m.id === thread.messageId)
		return from
			? { id: from.actorId, name: from.actorName, type: from.actorType }
			: {
					id: '',
					name: promptAuthorName ?? t('sessionThread.backgroundRun'),
					type: 'agent' as const,
				}
	}, [pages, thread.messageId, promptAuthorName, t])

	// One conversation: the first session, then each follow-up the person wrote, all in order.
	const chainData = chainLogs.map((q) => q.data)
	const chat = useMemo(() => {
		const parts = thread.sessionIds.map((sessionId, i) => {
			const follow = i > 0 ? thread.followUps[i - 1] : undefined
			return buildThreadChat(chainData[i] ?? [], {
				conversationId: conversationId ?? '',
				sessionId,
				agent: { id: thread.actorId, name: thread.actorName, type: 'agent' },
				me: author,
				resolveActor,
				prompt: follow
					? {
							author,
							content: promptText(follow.actionPrompt, true),
							createdAt: follow.createdAt,
						}
					: {
							author: handedOffBy,
							// A background run's own prompt is its trigger's instructions and the event
							// that fired it, not something anyone said: only what people write is shown.
							content: conversationId ? thread.actionPrompt : '',
							createdAt: thread.createdAt,
						},
			})
		})
		let nextId = -1
		const items = parts
			.flatMap((p) => p.items)
			.map((item) => ({ ...item, message: { ...item.message, id: nextId-- } }))
		return { items, liveSteps: parts[parts.length - 1]?.liveSteps ?? [] }
	}, [chainData, conversationId, thread, author, handedOffBy, resolveActor])

	const idle = useMemo(() => isSessionIdleAwaitingInput(logs ?? []), [logs])
	const working = live && !idle && !thread.awaiting
	const failed = pill === 'FAILED'
	// The thread is shown in this chat, so anyone who can see it may carry on with it. Writing
	// into a running session has the server's stricter rule: whoever started it, or the chat
	// it asks its questions in.
	const canWriteLive =
		!!session &&
		session.config?.interactive === true &&
		session.status === 'running' &&
		// A background run belongs to the workspace, so anyone who can see it may write to it;
		// the server has the final say.
		(!conversationId ||
			session.createdBy === me?.id ||
			session.config?.ask_conversation_id === conversationId)
	const mode: ComposerMode = canWriteLive
		? 'live'
		: ENDED.has(thread.status)
			? 'continue'
			: 'closed'

	const endRef = useRef<HTMLDivElement>(null)
	const size = chat.items.length + chat.liveSteps.length
	// The reader's place is theirs: the log follows new lines only while they are at the bottom.
	// Scrolled up, it stays put and a pill counts what arrived and takes them down.
	const atBottomRef = useRef(true)
	const seenSizeRef = useRef(0)
	const [newLines, setNewLines] = useState(0)
	useEffect(() => {
		if (atBottomRef.current) {
			endRef.current?.scrollIntoView({ block: 'end' })
			seenSizeRef.current = size
			setNewLines(0)
		} else {
			setNewLines(Math.max(0, size - seenSizeRef.current))
		}
	}, [size])
	const jumpToLatest = () => {
		endRef.current?.scrollIntoView({ block: 'end' })
		atBottomRef.current = true
		seenSizeRef.current = size
		setNewLines(0)
	}

	return (
		<div className="relative flex min-h-0 flex-1 flex-col">
			<div
				// The scroller clips a chip's hover preview, so the preview places itself inside it.
				{...{ [PREVIEW_BOUNDS_ATTR]: '' }}
				data-floating-scroller
				onScroll={(e) => {
					const el = e.currentTarget
					const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
					atBottomRef.current = atBottom
					if (atBottom && newLines > 0) {
						seenSizeRef.current = size
						setNewLines(0)
					}
				}}
				// `pt-9` leaves room for the hover toolbar above the first message.
				className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pt-9 pb-[calc(var(--session-composer-h,5rem)+8px)] scroll-pb-[calc(var(--session-composer-h,5rem)+8px)]"
			>
				{isLoading ? (
					<div className="flex items-center gap-2 text-[12.5px] text-muted-foreground">
						<Spinner />
						<span>{t('sessionThread.loadingThisSession')}</span>
					</div>
				) : loadFailed ? (
					<div role="alert" className="flex flex-col items-start gap-2">
						<p className="text-[13px] text-muted-foreground">
							{t('sessionThread.couldntLoadThisSession')}
						</p>
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() => {
								for (const q of chainLogs) if (q.isError) q.refetch()
							}}
						>
							{t('sessionThread.tryAgain')}
						</Button>
					</div>
				) : chat.items.length === 0 && !working ? (
					<EmptyState
						title={t('sessionThread.noMessagesYet')}
						description={t('sessionThread.nothingHasBeenWrittenHere')}
					/>
				) : null}
				{chat.items.map(({ message, steps }) => (
					<MessageBubble
						key={message.id}
						workspaceId={workspaceId}
						message={message}
						activity={
							steps.length > 0 ? (
								<MessageActivity
									workspaceId={workspaceId}
									turn={{
										sessionId: thread.id,
										actorId: thread.actorId,
										steps,
										inProgress: false,
									}}
									layout="inline"
								/>
							) : undefined
						}
					/>
				))}
				{working ? (
					<MessageActivity
						workspaceId={workspaceId}
						turn={{
							sessionId: thread.id,
							actorId: thread.actorId,
							steps: chat.liveSteps,
							inProgress: true,
							starting: pill === 'QUEUED',
						}}
					/>
				) : null}
				{failed && !isLoading ? (
					<p className="rounded-lg border border-border bg-card px-3 py-2 text-[12.5px] text-muted-foreground">
						{failureText(thread.result)}
					</p>
				) : null}
				{thread.awaiting && conversationId ? (
					<div className="rounded-lg border border-border bg-card px-3 py-2">
						<span className="eyebrow">{t('sessionThread.waitingOnYou')}</span>
						<QuestionOptions
							conversationId={conversationId}
							workspaceId={workspaceId}
							questionMessageId={thread.awaiting.message_id}
							question={{ ...thread.awaiting.question, reply_to_session: true }}
							answered={false}
						/>
					</div>
				) : null}
				<div ref={endRef} />
			</div>
			{newLines > 0 ? (
				<div className="pointer-events-none absolute inset-x-0 bottom-[calc(var(--session-composer-h,5rem)+16px)] flex justify-center">
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="pointer-events-auto rounded-full shadow-md"
						onClick={jumpToLatest}
					>
						{t('sessionThread.newLines', { count: newLines })}
					</Button>
				</div>
			) : null}
			<SessionComposer
				workspaceId={workspaceId}
				conversationId={conversationId}
				thread={thread}
				mode={mode}
				starting={live && mode === 'closed'}
			/>
		</div>
	)
}

const ENDED: ReadonlySet<string> = new Set(['completed', 'failed', 'timeout', 'user_stopped'])

/**
 * live: the session is open, so the message goes into it. continue: it has ended, so the
 * message starts a follow-up session for the same agent. closed: neither is possible
 * yet (still starting, or not the person's to write to).
 */
type ComposerMode = 'live' | 'continue' | 'closed'

/**
 * The main chat's composer, sending into the thread. Only the text is sent: a session
 * takes no attachments or references.
 */
function SessionComposer({
	workspaceId,
	conversationId,
	thread,
	mode,
	starting,
}: {
	workspaceId: string
	conversationId: string | null
	thread: ConversationThread
	mode: ComposerMode
	/** The session is queued or just started, so it cannot take a message yet. */
	starting: boolean
}) {
	const { t } = useTranslation('chats')
	const [selection, dispatch] = useReducer(chatSelectionReducer, EMPTY_CHAT_SELECTION)
	const [error, setError] = useState<string | null>(null)
	const send = useSendSessionInput(workspaceId)
	const carryOn = useContinueSession(workspaceId, conversationId)

	return (
		<FloatingFooter name="--session-composer-h" keepAtBottom className="px-3 pt-2.5 pb-3.5">
			{mode === 'closed' && !starting ? (
				<p className="mb-1.5 flex items-center gap-1.5 text-[12.5px] text-muted-foreground">
					<Lock size={13} aria-hidden className="shrink-0" />
					{t('sessionThread.youCanReadThisSession')}
				</p>
			) : null}
			<Composer
				workspaceId={workspaceId}
				onSend={async (content) => {
					setError(null)
					try {
						if (mode === 'live') {
							await send.mutateAsync({ id: thread.latestId, content })
						} else {
							await carryOn.mutateAsync({ id: thread.latestId, content })
						}
					} catch (err) {
						setError(err instanceof Error ? err.message : t('sessionThread.failedToSendMessage'))
						throw err
					}
				}}
				disabled={mode === 'closed'}
				pending={send.isPending || carryOn.isPending}
				surface="sheet"
				placeholder={composerPlaceholder(mode, starting, thread.actorName, t)}
				selection={selection}
				onDispatchSelection={dispatch}
				onRemoveAgent={(id) => dispatch({ type: 'remove_agent', id })}
				onRemoveObject={(id) => dispatch({ type: 'remove_object', id })}
				onRemoveNotification={(id) => dispatch({ type: 'remove_notification', id })}
				onRemoveFile={(fileId) => dispatch({ type: 'remove_file', fileId })}
				externalError={error}
				onDismissExternalError={() => setError(null)}
				textareaLabel={t('sessionThread.messageAgent', { name: thread.actorName })}
				draftKey={`session:${thread.id}`}
			/>
		</FloatingFooter>
	)
}

/** Each state says what a message will do, so the box never promises the wrong thing. */
function composerPlaceholder(
	mode: ComposerMode,
	starting: boolean,
	agentName: string,
	t: TFunction,
): string {
	if (mode === 'live') return t('sessionThread.placeholderLive', { name: agentName })
	if (mode === 'continue') return t('sessionThread.placeholderContinue', { name: agentName })
	return starting
		? t('sessionThread.placeholderStarting', { name: agentName })
		: t('sessionThread.readOnly')
}
