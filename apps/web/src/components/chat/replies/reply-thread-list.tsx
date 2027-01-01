import { ActorAvatar } from '@/components/shared/actor-avatar'
import { EmptyState } from '@/components/shared/empty-state'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useReplyThreads } from '@/hooks/use-conversation'
import { trackEvent } from '@/lib/analytics'
import type { ReplyThreadListItem } from '@/lib/api'
import { cn } from '@/lib/cn'
import {
	clockLabel,
	newestReplyLine,
	sortThreadsUnreadFirst,
	threadStateLabel,
} from '@/lib/message-threads'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

/** Threads the viewer is in, newest activity first, each opening its thread in its chat. */
export function ReplyThreadList({
	workspaceId,
	className,
	expanded,
	conversationId,
}: {
	workspaceId: string
	className?: string
	expanded?: boolean
	/** Limits the list to the threads of one chat (the chat header's Threads view). */
	conversationId?: string
}) {
	const { t } = useTranslation('chats')
	// For one chat the server lists every thread there, including ones the person is not in.
	const { data, isLoading, isError, refetch } = useReplyThreads(workspaceId, { conversationId })
	const all = data?.threads ?? []
	const threads = sortThreadsUnreadFirst(all)

	return (
		<div data-testid="reply-thread-list" className={cn('flex min-h-0 flex-1 flex-col', className)}>
			<div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3">
				<div className={cn('w-full', expanded && 'mx-auto max-w-[900px]')}>
					{isLoading ? (
						<div className="flex justify-center py-8">
							<Spinner />
						</div>
					) : isError ? (
						<EmptyState
							title={t('replyThreadList.couldntLoadThreads')}
							description={t('replyThreadList.somethingWentWrongReachingThe')}
							action={
								<Button variant="link" size="sm" onClick={() => refetch()}>
									{t('replyThreadList.tryAgain')}
								</Button>
							}
						/>
					) : threads.length === 0 ? (
						<EmptyState
							title={
								conversationId
									? t('replyThreadList.noThreadsInThisChat')
									: t('replyThreadList.noThreadsYet')
							}
							description={t('replyThreadList.replyToAMessageIn')}
						/>
					) : (
						<div className="flex flex-col gap-px pt-1">
							{threads.map((row) => (
								<ReplyThreadRow
									key={`${row.conversationId}-${row.root.id}`}
									workspaceId={workspaceId}
									item={row}
									showChat={!conversationId}
								/>
							))}
						</div>
					)}
				</div>
			</div>
		</div>
	)
}

function ReplyThreadRow({
	workspaceId,
	item,
	showChat,
}: { workspaceId: string; item: ReplyThreadListItem; showChat: boolean }) {
	const { t } = useTranslation('chats')
	const { thread, root, lastReply } = item
	const isUnread = thread.unreadCount > 0
	const replies = t('replyThreadList.replies', { count: thread.replyCount })
	const time = clockLabel(thread.lastReplyAt ?? root.createdAt)
	// Read: "3 replies · last from Code Reviewer". Unread: "2 new replies · 14:52".
	const state = isUnread
		? threadStateLabel(thread, time)
		: lastReply
			? t('replyThreadList.repliesLastFrom', {
					replies,
					name: lastReply.actorName,
				})
			: replies
	const preview = newestReplyLine(lastReply)
	const shown = thread.participants.slice(0, 2)
	const extra = thread.participants.length - shown.length
	return (
		<Link
			to="/$workspaceId/chats/$conversationId"
			params={{ workspaceId, conversationId: item.conversationId }}
			search={{ thread: root.id }}
			onClick={() => trackEvent('thread_opened', { source: 'list', unread: isUnread })}
			className="flex items-start gap-2.5 rounded-[10px] px-2.5 py-2 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
		>
			<span className="relative mt-0.5 flex shrink-0 items-center">
				{shown.map((p, index) => (
					<ActorAvatar
						key={p.actorId}
						id={p.actorId}
						name={p.actorName}
						type={p.actorType}
						className={cn('size-6 ring-2 ring-background', index > 0 && '-ml-2')}
					/>
				))}
				{extra > 0 ? (
					<span className="-ml-2 grid size-6 place-items-center rounded-full bg-secondary text-[10px] font-bold ring-2 ring-background">
						+{extra}
					</span>
				) : null}
				{isUnread ? (
					<span
						aria-hidden
						data-testid="thread-row-unread-dot"
						className="absolute -top-0.5 -left-0.5 size-2 rounded-full bg-brand ring-2 ring-background"
					/>
				) : null}
			</span>
			<span className="flex min-w-0 flex-1 flex-col gap-0.5">
				{showChat ? (
					<span className="truncate text-xs text-muted-foreground">{item.conversationTitle}</span>
				) : null}
				<span
					className={cn(
						'line-clamp-1 text-sm text-foreground',
						isUnread ? 'font-semibold' : 'font-medium',
					)}
				>
					<span className="text-muted-foreground">{root.actorName}: </span>
					{root.content}
				</span>
				<span
					className={cn('text-xs', isUnread ? 'font-semibold text-brand' : 'text-muted-foreground')}
				>
					{state}
				</span>
				{isUnread && preview ? (
					<span className="truncate text-xs text-muted-foreground">{preview}</span>
				) : null}
			</span>
		</Link>
	)
}
