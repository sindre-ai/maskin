import {
	getSessionResultDisplay,
	isSessionIdleAwaitingInput,
	segmentActivityByMessage,
} from '@/components/agents/session-log-transcript'
import { SessionThread } from '@/components/chat/session-thread'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { EmptyState } from '@/components/shared/empty-state'
import { ListSkeleton } from '@/components/shared/loading-skeleton'
import { MarkdownContent } from '@/components/shared/markdown-content'
import { RelativeTime } from '@/components/shared/relative-time'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { useConversationMessages } from '@/hooks/use-conversation'
import { type ConversationThread, useConversationThreads } from '@/hooks/use-conversation-threads'
import { useSessionAffectedObjects } from '@/hooks/use-events'
import { useOpenSessionChat } from '@/hooks/use-open-session-chat'
import { useSendSessionInput, useSession, useSessionLogs } from '@/hooks/use-sessions'
import type { SessionLogResponse } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import {
	type ThreadGroup,
	failureText,
	handoffTitle,
	statusToPill,
	statusToThreadGroup,
	threadPill,
} from '@/lib/handed-off-strip'
import { Link } from '@tanstack/react-router'
import type { TFunction } from 'i18next'
import { ArrowLeft, ArrowUpRight, ExternalLink, Send, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

function groupLabel(group: ThreadGroup, t: TFunction): string {
	switch (group) {
		case 'waiting':
			return t('threadsPane.groupWaiting')
		case 'working':
			return t('threadsPane.groupWorking')
		case 'failed':
			return t('threadsPane.groupFailed')
		case 'done':
			return t('threadsPane.groupDone')
	}
}
const GROUP_ORDER: ThreadGroup[] = ['waiting', 'failed', 'working', 'done']

const groupOf = (t: ConversationThread) => statusToThreadGroup(t.status, t.awaiting !== null)

interface ThreadsPaneProps {
	workspaceId: string
	conversationId: string
	/** Session open in the pane; null shows the list. */
	openSessionId: string | null
	onOpenSession: (sessionId: string | null) => void
	className?: string
}

/**
 * Right-rail pane listing every session a chat handed work to, and — one click
 * in — that session as a thread the human can read and (when the session allows
 * it) reply to. Sits beside the Produced pane and shares its chrome.
 */
export function ThreadsPane({
	workspaceId,
	conversationId,
	openSessionId,
	onOpenSession,
	className,
}: ThreadsPaneProps) {
	const { t } = useTranslation('chats')
	const threads = useConversationThreads(workspaceId, conversationId)
	const messages = useConversationMessages(conversationId, workspaceId)
	const open = threads.find((t) => t.id === openSessionId) ?? null

	return (
		<div
			className={cn('flex h-full min-h-0 w-full flex-col bg-surface-sunken', className)}
			aria-label={t('threadsPane.backgroundSessions')}
		>
			{open ? (
				<ThreadView
					workspaceId={workspaceId}
					conversationId={conversationId}
					thread={open}
					onBack={() => onOpenSession(null)}
					breadcrumb
				/>
			) : messages.isLoading ? (
				<output className="block px-4 py-4" aria-label={t('threadsPane.loadingBackgroundSessions')}>
					<ListSkeleton rows={4} />
				</output>
			) : messages.isError && threads.length === 0 ? (
				<div className="flex flex-col items-start gap-2 px-4 py-4">
					<p className="text-[13px] text-muted-foreground">
						{t('threadsPane.couldntLoadBackgroundSessions')}
					</p>
					<Button type="button" variant="outline" size="sm" onClick={() => void messages.refetch()}>
						{t('threadsPane.tryAgain')}
					</Button>
				</div>
			) : (
				<ThreadsList threads={threads} onOpen={(id) => onOpenSession(id)} />
			)}
		</div>
	)
}

function ThreadsList({
	threads,
	onOpen,
}: { threads: ConversationThread[]; onOpen: (id: string) => void }) {
	const { t } = useTranslation('chats')
	const waiting = threads.filter((t) => groupOf(t) === 'waiting').length
	const working = threads.filter((t) => groupOf(t) === 'working').length
	const failed = threads.filter((t) => groupOf(t) === 'failed').length
	const summary =
		threads.length === 0
			? t('threadsPane.nothingHandedOff')
			: waiting > 0
				? t('threadsPane.summaryWaiting', { count: waiting })
				: failed > 0
					? t('threadsPane.summaryFailed', { count: failed })
					: working > 0
						? t('threadsPane.summaryWorking', { count: working })
						: t('threadsPane.summaryAllDone')
	return (
		<div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4">
			<div>
				<h3 className="text-[20px] font-semibold tracking-[-0.02em] text-foreground">
					{t('threadsPane.overview')}
				</h3>
				<p className="mt-0.5 text-[13px] text-muted-foreground">{summary}</p>
			</div>
			{threads.length === 0 ? (
				<EmptyState
					title={t('threadsPane.noBackgroundSessionsYet')}
					description={t('threadsPane.whenAnAgentInThis')}
				/>
			) : (
				GROUP_ORDER.map((group) => {
					const items = threads.filter((t) => groupOf(t) === group)
					if (items.length === 0) return null
					const label = groupLabel(group, t)
					return (
						<section
							key={group}
							aria-label={t('threadsPane.groupLabel', { group: label, count: items.length })}
						>
							<h4 className="mb-1 flex items-center gap-2 rounded-md bg-muted px-2.5 py-1.5 text-[12.5px] font-medium text-foreground">
								{label}
								<span className="font-normal text-muted-foreground">{items.length}</span>
							</h4>
							<ul className="flex flex-col">
								{items.map((t) => (
									<li key={t.id}>
										<button
											type="button"
											onClick={() => onOpen(t.id)}
											className="flex w-full items-start gap-3 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
										>
											<span className="flex min-w-0 flex-1 flex-col gap-0.5">
												<span className="truncate text-[13.5px] font-medium text-foreground">
													{handoffTitle(t.actionPrompt, t.actorName)}
												</span>
												<span className="truncate text-[12px] text-muted-foreground">
													{t.actorName}
													{group === 'working' && t.currentActivity
														? ` · ${t.currentActivity}`
														: ''}
												</span>
											</span>
											{t.startedAt ? (
												<RelativeTime
													date={t.startedAt}
													compact
													className="shrink-0 pt-0.5 text-[11px] text-muted-foreground"
												/>
											) : null}
										</button>
									</li>
								))}
							</ul>
						</section>
					)
				})
			)}
		</div>
	)
}

/**
 * One session as a thread, with the pane's header: who is working, what on, and its state.
 * Shared by the chat's Threads tab and a background run opened from an agent's page, which
 * has no conversation (`conversationId` null) and no list to go back to (no `onBack`).
 */
export function ThreadView({
	workspaceId,
	conversationId,
	thread,
	title,
	onBack,
	onClose,
	closeLabel,
	breadcrumb = false,
}: {
	workspaceId: string
	conversationId: string | null
	thread: ConversationThread
	/** What the thread is called; defaults to the first line of its prompt. */
	title?: string
	onBack?: () => void
	onClose?: () => void
	closeLabel?: string
	/** An "Overview › title" line over the header; Overview goes back to the list. */
	breadcrumb?: boolean
}) {
	const { t } = useTranslation('chats')
	const { open: openChat, opening: openingChat } = useOpenSessionChat(workspaceId, thread.id)
	const pill = statusToPill(thread.status)
	const display = threadPill(thread.status, thread.awaiting !== null)
	const live = pill === 'WORKING' || pill === 'QUEUED'
	const { data: session } = useSession(thread.latestId, workspaceId)
	const { data: logs, isLoading } = useSessionLogs(thread.latestId, workspaceId, true, { live })
	const { producedObjects, producedFiles } = useSessionAffectedObjects(
		thread.startedAt,
		thread.completedAt,
		workspaceId,
	)
	const idle = useMemo(() => isSessionIdleAwaitingInput(logs ?? []), [logs])

	const sessionTitle = title ?? handoffTitle(thread.actionPrompt, thread.actorName)

	return (
		<>
			{breadcrumb && onBack ? (
				<nav
					aria-label={t('threadsPane.breadcrumb')}
					className="flex shrink-0 items-center gap-1 px-3 pt-2 text-[12px] text-muted-foreground"
				>
					<button
						type="button"
						onClick={onBack}
						className="rounded px-0.5 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						{t('threadsPane.overview')}
					</button>
					<span aria-hidden>›</span>
					<span className="truncate text-foreground" aria-current="page">
						{sessionTitle}
					</span>
				</nav>
			) : null}
			<div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2.5">
				{onBack ? (
					<Button
						type="button"
						variant="ghost"
						size="icon"
						className={cn('h-6 w-6', breadcrumb && 'size-8 rounded-full pointer-coarse:size-11')}
						onClick={onBack}
						aria-label={t('threadsPane.backToBackgroundSessions')}
					>
						<ArrowLeft size={14} />
					</Button>
				) : null}
				<ActorAvatar
					id={thread.actorId}
					name={thread.actorName}
					type="agent"
					size="sm"
					className="shrink-0"
				/>
				<div className="flex min-w-0 flex-1 flex-col">
					<span className="truncate text-[13px] font-semibold text-foreground">
						{thread.actorName}
					</span>
					<span className="truncate text-[11px] text-muted-foreground">
						{title ?? handoffTitle(thread.actionPrompt, thread.actorName)}
					</span>
				</div>
				{display ? (
					<span
						className={cn(
							'shrink-0 rounded px-1.5 py-1 font-mono text-[10px] font-bold uppercase leading-none tracking-wider',
							display.className,
						)}
					>
						{idle && display.label === 'WORKING' ? t('threadsPane.idle') : display.label}
					</span>
				) : null}
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className="h-6 shrink-0 gap-1 px-1.5 text-[12px] text-muted-foreground hover:text-foreground"
					onClick={openChat}
					disabled={openingChat}
				>
					{t('threadsPane.chat')}
					<ArrowUpRight size={12} aria-hidden />
				</Button>
				{onClose ? (
					<Button
						type="button"
						variant="ghost"
						size="icon"
						className="h-6 w-6"
						onClick={onClose}
						aria-label={closeLabel ?? t('threadsPane.closeOverview')}
					>
						<X size={14} />
					</Button>
				) : null}
			</div>

			<SessionThread
				workspaceId={workspaceId}
				conversationId={conversationId}
				thread={thread}
				promptAuthorName={title}
			/>
		</>
	)
}
