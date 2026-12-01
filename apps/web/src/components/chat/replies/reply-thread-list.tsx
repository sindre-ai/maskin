import { ActorAvatar } from '@/components/shared/actor-avatar'
import { EmptyState } from '@/components/shared/empty-state'
import { RelativeTime } from '@/components/shared/relative-time'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useReplyThreads } from '@/hooks/use-conversation'
import type { ReplyThreadListItem } from '@/lib/api'
import { useChatHeaderThreads } from '@/lib/chat-header-threads'
import { cn } from '@/lib/cn'
import { clockLabel, sortThreadsUnreadFirst, threadStateLabel } from '@/lib/message-threads'
import { Link } from '@tanstack/react-router'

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
	const redesign = useChatHeaderThreads()
	// For one chat the server lists every thread there, including ones the person is not in.
	const { data, isLoading, isError, refetch } = useReplyThreads(workspaceId, { conversationId })
	const all = data?.threads ?? []
	// Unread first only in the redesign; today's list is newest activity first, as the server sends it.
	const threads = redesign ? sortThreadsUnreadFirst(all) : all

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
							title={redesign ? 'Couldn\u2019t load threads' : "Couldn't load your threads"}
							description="Something went wrong reaching the server. Nothing has been lost — this is only the list."
							action={
								<Button variant="link" size="sm" onClick={() => refetch()}>
									Try again →
								</Button>
							}
						/>
					) : threads.length === 0 ? (
						<EmptyState
							title={redesign && conversationId ? 'No threads in this chat yet.' : 'No threads yet'}
							description="Reply to a message in a chat to start one. Threads you are in show up here."
						/>
					) : (
						<div className="flex flex-col gap-px pt-1">
							{threads.map((t) => (
								<ReplyThreadRow
									key={`${t.conversationId}-${t.root.id}`}
									workspaceId={workspaceId}
									item={t}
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
	const redesign = useChatHeaderThreads()
	const { thread, root, lastReply } = item
	const isUnread = thread.unreadCount > 0
	const preview = lastReply ?? root
	const replies = `${thread.replyCount} ${thread.replyCount === 1 ? 'reply' : 'replies'}`
	if (redesign) {
		const time = clockLabel(thread.lastReplyAt ?? root.createdAt)
		// Read: "3 replies · last from Code Reviewer". Unread: "2 new replies · 14:52".
		const state = isUnread
			? threadStateLabel(thread, time)
			: lastReply
				? `${replies} \u00b7 last from ${lastReply.actorName}`
				: replies
		const shown = thread.participants.slice(0, 2)
		const extra = thread.participants.length - shown.length
		return (
			<Link
				to="/$workspaceId/chats/$conversationId"
				params={{ workspaceId, conversationId: item.conversationId }}
				search={{ thread: root.id }}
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
						className={cn(
							'text-xs',
							isUnread ? 'font-semibold text-brand' : 'text-muted-foreground',
						)}
					>
						{state}
					</span>
				</span>
			</Link>
		)
	}
	return (
		<Link
			to="/$workspaceId/chats/$conversationId"
			params={{ workspaceId, conversationId: item.conversationId }}
			search={{ thread: root.id }}
			className="flex flex-col gap-0.5 rounded-[10px] px-2.5 py-2 text-left hover:bg-accent"
		>
			<div className="flex items-center gap-1.5">
				{isUnread ? (
					<span
						aria-label={`${thread.unreadCount} unread`}
						className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand"
					/>
				) : null}
				<span
					className={cn(
						'min-w-0 flex-1 truncate text-[12.5px] tracking-[-0.01em] text-foreground',
						isUnread ? 'font-bold' : 'font-medium',
					)}
				>
					{item.conversationTitle}
				</span>
				<RelativeTime
					date={thread.lastReplyAt ?? root.createdAt}
					format="clock"
					className="shrink-0 text-[10px] text-muted-foreground"
				/>
			</div>
			<span className="line-clamp-1 text-[11.5px] leading-[1.4] text-muted-foreground">
				<span className="font-medium">{root.actorName}: </span>
				{root.content}
			</span>
			<span className="line-clamp-1 text-[11.5px] leading-[1.4] text-muted-foreground">
				{replies}
				{preview !== root ? ` · ${preview.actorName}: ${preview.content}` : ''}
			</span>
		</Link>
	)
}
