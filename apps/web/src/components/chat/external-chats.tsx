import { EmptyState } from '@/components/shared/empty-state'
import { Spinner } from '@/components/ui/spinner'
import { useReplyThreads } from '@/hooks/use-conversation'
import { useConversationsInfinite } from '@/hooks/use-conversations'
import type { ConversationListItemResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { MessageCircle } from 'lucide-react'
import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { ConversationListRow } from './conversation-list-row'

/**
 * The support chats with people outside the workspace: the customer's copy for a customer, our copy
 * of each customer's chat for us (our copy only exists in the list once it holds a message). Its own
 * fetch, so the pill and its list are whole whatever the main list leaves out as quiet. A server
 * that does not know the filter answers with every chat, and only a chat marked external is kept.
 */
export function useExternalChats(workspaceId: string) {
	const query = useConversationsInfinite(workspaceId, { external: true })
	const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = query
	useEffect(() => {
		if (hasNextPage && !isFetchingNextPage && !isFetchNextPageError) fetchNextPage()
	}, [hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage])
	const rows = useMemo<ConversationListItemResponse[]>(
		() =>
			(query.data?.pages ?? [])
				.flatMap((page) => page.conversations)
				.filter((c) => c.external && !c.archived),
		[query.data],
	)
	// An unread message in a support chat is a dot on the pill, never a buzz.
	const unread = useMemo(() => rows.some((c) => c.unread_count > 0), [rows])
	return { query, rows, unread }
}

/**
 * The External pill at the top of the Chats list, under the list head. Only there when the person
 * has a support chat (or while it is selected). Carries a dot when one of them is unread.
 */
export function ExternalPill({
	workspaceId,
	active,
	onToggle,
}: {
	workspaceId: string
	active: boolean
	onToggle: () => void
}) {
	const { t } = useTranslation('chats')
	const { rows, unread } = useExternalChats(workspaceId)
	if (rows.length === 0 && !active) return null
	return (
		<div className="flex flex-none px-4 pb-3 lg:pl-7">
			<button
				type="button"
				data-testid="external-pill"
				aria-pressed={active}
				onClick={onToggle}
				className={cn(
					'relative inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-[13px] font-semibold touch-hit focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
					active ? 'bg-foreground text-background' : 'bg-secondary text-foreground hover:bg-accent',
				)}
			>
				{t('externalChats.external')}
				{!active && unread ? (
					<span
						role="img"
						aria-label={t('externalChats.unread')}
						data-testid="external-unread-dot"
						className="size-[7px] rounded-full bg-brand"
					/>
				) : null}
			</button>
		</div>
	)
}

/** The list under the External pill: the support chats, newest first. */
export function ExternalChatList({ workspaceId }: { workspaceId: string }) {
	const { t } = useTranslation('chats')
	const { query, rows } = useExternalChats(workspaceId)
	const { data: replyThreads } = useReplyThreads(workspaceId)
	const threadUnreadByChat = new Map<string, number>()
	for (const t of replyThreads?.threads ?? []) {
		threadUnreadByChat.set(
			t.conversationId,
			(threadUnreadByChat.get(t.conversationId) ?? 0) + t.thread.unreadCount,
		)
	}
	return (
		<div
			data-testid="external-chat-list"
			className="min-h-0 flex-1 overflow-y-auto px-3 pb-3 lg:pr-4 lg:pl-10"
		>
			{query.isLoading ? (
				<div className="flex justify-center py-8" aria-busy="true">
					<Spinner />
				</div>
			) : rows.length === 0 ? (
				<EmptyState
					icon={<MessageCircle size={24} aria-hidden="true" />}
					title={t('externalChats.noChatsWithPeopleOutside')}
				/>
			) : (
				<section aria-label={t('externalChats.external')} className="flex flex-col gap-px">
					{rows.map((c) => (
						<ConversationListRow
							key={c.id}
							workspaceId={workspaceId}
							conversation={c}
							threadUnread={threadUnreadByChat.get(c.id) ?? 0}
						/>
					))}
				</section>
			)}
		</div>
	)
}
