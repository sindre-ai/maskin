import { ActorAvatar } from '@/components/shared/actor-avatar'
import { RelativeTime } from '@/components/shared/relative-time'
import { Checkbox } from '@/components/ui/checkbox'
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import type { useChatRowActions } from '@/hooks/use-chat-row-actions'
import type { ChatListErrorReason, ConversationListItemResponse } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { keepListFilter } from '@/lib/chat-list-search'
import { chatRowLines, previewMarker } from '@/lib/chat-list-v2'
import { cn } from '@/lib/cn'
import { plainPreview } from '@/lib/linked-objects'
import { Link } from '@tanstack/react-router'
import { Hash, MessageCircle, MoreHorizontal } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ConversationAvatarStack } from '../conversation-avatar-stack'

type RowActions = ReturnType<typeof useChatRowActions>

/** The reason line on a stopped chat, verbatim from the states addendum. Keys, resolved with t() at render time. */
const ERROR_COPY_KEY: Record<ChatListErrorReason, string> = {
	usage_limit: 'chatRow.stoppedUsageLimitLine',
	other: 'chatRow.stoppedOtherLine',
	connection: 'chatRow.stoppedConnectionLine',
}

const ERROR_LABEL_KEY: Record<ChatListErrorReason, string> = {
	usage_limit: 'chatRow.stoppedUsageLimitLabel',
	other: 'chatRow.stoppedOtherLabel',
	connection: 'chatRow.stoppedConnectionLabel',
}

interface ChatRowProps {
	workspaceId: string
	conversation: ConversationListItemResponse
	actions: RowActions
	/** Unread replies in this chat's threads (0 when none); a chat can look read while one is not. */
	threadUnread?: number
	/** The row was opened from the list (click or Enter). */
	onOpen?: () => void
	/** Select-several mode: a checkbox leads the row, a click ticks it instead of opening the chat. */
	selection?: { checked: boolean; onToggle: () => void }
}

const HOVER_BUTTON =
	'hidden h-6 items-center rounded-full px-2 text-xs font-semibold text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring can-hover:inline-flex'

/**
 * One chat in the new list: three lines (the chat's subject and time, the agent names, a one-line
 * preview), or two for a direct message, which has no subject. A chat with no real subject yet keeps
 * the names on the first line and its title on the second. A gutter dot for unread, and at most one marker
 * on the preview line (error, working). Row
 * actions sit top right: on hover where hover exists, and always behind the ··· button.
 */
export function ChatRow({
	workspaceId,
	conversation,
	actions,
	threadUnread = 0,
	onOpen,
	selection,
}: ChatRowProps) {
	const { t } = useTranslation('chats')
	const self = getStoredActor()
	const others = conversation.participants.filter((p) => p.actorId !== self?.id)
	const lead = others[0] ?? conversation.participants[0]
	const isDirect = !!conversation.directPairKey
	// A team channel is a topical chat tagged with a team (the tags the team: filter reads).
	const isTeamChannel = !isDirect && (conversation.tags?.length ?? 0) > 0
	const lines = chatRowLines({
		title: conversation.title,
		isDirect,
		names: (others.length > 0 ? others : conversation.participants).map((p) => p.actorName),
	})
	const isUnread = conversation.unread_count > 0
	const marker = previewMarker(conversation)
	const error = conversation.error
	const canRetry = error?.last_person_message_id != null
	const workingIds = new Set((conversation.working ?? []).map((w) => w.agent_id))
	const workingNames = conversation.participants
		.filter((p) => workingIds.has(p.actorId))
		.map((p) => p.actorName)

	const preview = conversation.snippet
		? plainPreview(conversation.snippet).map((part, index) =>
				part.muted ? (
					// biome-ignore lint/suspicious/noArrayIndexKey: parts are rebuilt from the text on every render and never reorder
					<span key={index} className="opacity-80">
						{part.text}
					</span>
				) : (
					part.text
				),
			)
		: t('chatRow.noMessagesYet')

	return (
		<div
			data-testid="chat-row"
			className="group/row relative border-t border-border first:border-t-0"
			style={{ '--cluster-w': canRetry ? '196px' : '128px' } as React.CSSProperties}
		>
			{isUnread ? (
				<span
					role="img"
					aria-label={t('chatRow.unread')}
					className="absolute top-[18px] left-0 size-[7px] rounded-full bg-brand lg:-left-3.5"
				/>
			) : null}
			{selection ? (
				<Checkbox
					checked={selection.checked}
					onCheckedChange={selection.onToggle}
					aria-label={t('chatRow.selectTitle', { title: conversation.title })}
					className="absolute top-[18px] left-3 z-10 rounded-full"
				/>
			) : null}
			<Link
				to="/$workspaceId/chats/$conversationId"
				params={{ workspaceId, conversationId: conversation.id }}
				search={keepListFilter}
				onClick={(e) => {
					if (selection) {
						e.preventDefault()
						selection.onToggle()
						return
					}
					onOpen?.()
				}}
				data-chat-row-link
				activeProps={{ className: selection ? undefined : 'bg-accent' }}
				className={cn(
					'flex items-start gap-3 rounded-lg px-2 py-[11px] text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
					selection && 'pl-9',
					selection?.checked && 'bg-accent',
				)}
			>
				{isTeamChannel ? (
					<span
						data-testid="chat-row-team-tile"
						aria-hidden="true"
						className="mt-px grid size-8 shrink-0 place-items-center rounded-[30%] bg-type-conversation-bg text-muted-foreground"
					>
						<Hash className="size-4" />
					</span>
				) : others.length > 1 ? (
					<ConversationAvatarStack participants={others} className="mt-1 w-[46px]" />
				) : lead ? (
					<ActorAvatar
						name={lead.actorName}
						type={lead.actorType}
						id={lead.actorId}
						size="md"
						round={lead.actorType !== 'agent'}
						className="mt-px size-8 shrink-0"
					/>
				) : (
					// No known participant: the conversation glyph, never initials made from the title.
					<span
						aria-hidden="true"
						className="mt-px grid size-8 shrink-0 place-items-center rounded-[30%] bg-type-conversation-bg text-muted-foreground"
					>
						<MessageCircle className="size-4" />
					</span>
				)}
				<div className="min-w-0 flex-1">
					<div className="flex items-center gap-2">
						<span
							className={cn(
								'min-w-0 flex-1 truncate text-[14.5px] text-foreground',
								isUnread ? 'font-bold' : 'font-semibold',
							)}
						>
							{lines.primary}
						</span>
						{conversation.pinned ? (
							<span className="shrink-0 text-xs text-muted-foreground">{t('chatRow.pinned')}</span>
						) : null}
						<RelativeTime
							date={conversation.lastMessageAt ?? conversation.createdAt}
							format="clock"
							className={cn(
								'shrink-0 text-xs text-muted-foreground',
								// The hover buttons give way to the checkbox in select mode, so the time keeps its place.
								!selection &&
									'mr-8 can-hover:group-focus-within/row:mr-(--cluster-w) can-hover:group-hover/row:mr-(--cluster-w) max-sm:mr-9',
							)}
						/>
					</div>
					{lines.secondary === null ? null : (
						<div
							className={cn(
								'mt-0.5 truncate text-sm font-medium',
								lines.secondaryIsNames ? 'text-muted-foreground' : 'text-foreground',
							)}
						>
							{lines.secondary}
						</div>
					)}
					<div className="mt-0.5 flex items-start gap-1.5 text-[13px] text-muted-foreground">
						{marker === 'error' ? (
							<span
								role="img"
								aria-label={error ? t(ERROR_LABEL_KEY[error.reason]) : t('chatRow.stopped')}
								className="mt-[5px] size-2 shrink-0 rounded-full bg-error"
							/>
						) : null}
						<span
							className={cn('line-clamp-1 min-w-0', marker === 'error' && 'font-medium text-error')}
						>
							{marker === 'error' && error
								? t(ERROR_COPY_KEY[error.reason])
								: marker === 'working' && workingNames.length > 0
									? t('chatRow.namesWorking', {
											names: workingNames.join(', '),
											count: workingNames.length,
										})
									: preview}
						</span>
					</div>
					{threadUnread > 0 ? (
						<span className="mt-0.5 block text-[11px] font-medium text-brand">
							{t('chatRow.unreadRepliesInThreads', { count: threadUnread })}
						</span>
					) : null}
				</div>
			</Link>
			{selection ? null : (
				<div
					className={cn(
						// pr-2, not right-2: the actions button's tap area (touch-hit) reaches 8px past it, and padding keeps that inside this box.
						'absolute top-[9px] right-0 flex items-center gap-0.5 pr-2 max-sm:top-1',
						'can-hover:opacity-0 can-hover:focus-within:opacity-100 can-hover:group-hover/row:opacity-100',
					)}
				>
					{canRetry ? (
						<button
							type="button"
							className={HOVER_BUTTON}
							onClick={() => actions.retry(conversation, 'hover')}
						>
							{t('chatRow.tryAgain')}
						</button>
					) : null}
					<button
						type="button"
						className={HOVER_BUTTON}
						onClick={() => actions.done(conversation, 'hover')}
					>
						{t('chatRow.archive')}
					</button>
					<button
						type="button"
						className={HOVER_BUTTON}
						onClick={() => actions.later(conversation, 'hover')}
					>
						{t('chatRow.later')}
					</button>
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<button
								type="button"
								aria-label={t('chatRow.actionsForTitle', { title: conversation.title })}
								className="relative grid h-6 w-7 place-items-center rounded-full text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:size-11 touch-hit"
							>
								<MoreHorizontal size={14} aria-hidden />
							</button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end">
							{canRetry ? (
								<DropdownMenuItem onSelect={() => actions.retry(conversation, 'menu')}>
									{t('chatRow.tryAgain')}
								</DropdownMenuItem>
							) : null}
							<DropdownMenuItem onSelect={() => actions.done(conversation, 'menu')}>
								{t('chatRow.archive')}
							</DropdownMenuItem>
							<DropdownMenuItem onSelect={() => actions.later(conversation, 'menu')}>
								{t('chatRow.later')}
							</DropdownMenuItem>
							<DropdownMenuItem onSelect={() => actions.togglePinned(conversation)}>
								{conversation.pinned ? t('chatRow.unpin') : t('chatRow.pin')}
							</DropdownMenuItem>
							<DropdownMenuItem
								onSelect={() =>
									isUnread ? actions.markRead(conversation) : actions.markUnread(conversation)
								}
							>
								{isUnread ? t('chatRow.markRead') : t('chatRow.markUnread')}
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				</div>
			)}
		</div>
	)
}
