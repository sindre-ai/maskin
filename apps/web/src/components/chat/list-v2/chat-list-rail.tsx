import { ActorAvatar } from '@/components/shared/actor-avatar'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useConversationsInfinite } from '@/hooks/use-conversations'
import { getStoredActor } from '@/lib/auth'
import { RAIL_WIDTH } from '@/lib/chat-columns'
import { keepListFilter } from '@/lib/chat-list-search'
import { Link } from '@tanstack/react-router'
import { MessageCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'

/**
 * The chat list folded to a column of avatars, with a dot on the chats that have news. It stands
 * in for the list while the Overview drawer is open and the conversation needs the room, then
 * the list comes back. Same chats, same order, same links.
 */
export function ChatListRail({ workspaceId }: { workspaceId: string }) {
	const { t } = useTranslation('chats')
	const { data, isError } = useConversationsInfinite(workspaceId)
	const self = getStoredActor()
	const chats = (data?.pages.flatMap((p) => p.conversations) ?? []).filter((c) => !c.archived)
	return (
		<nav
			aria-label={t('chatListRail.chats')}
			style={{ width: RAIL_WIDTH }}
			className="flex min-h-0 flex-none flex-col items-center gap-2 overflow-y-auto py-3"
		>
			{isError ? (
				<span className="px-1 text-center text-[11px] text-muted-foreground">
					{t('chatListRail.couldntLoadChats')}
				</span>
			) : null}
			{chats.map((c) => {
				const others = c.participants.filter((p) => p.actorId !== self?.id)
				const lead = others[0] ?? c.participants[0]
				const label = (others.length > 0 ? others : c.participants)
					.map((p) => p.actorName)
					.join(', ')
				return (
					<Tooltip key={c.id}>
						<TooltipTrigger asChild>
							<Link
								to="/$workspaceId/chats/$conversationId"
								params={{ workspaceId, conversationId: c.id }}
								search={keepListFilter}
								aria-label={c.unread_count > 0 ? t('chatListRail.unread', { label }) : label}
								activeProps={{ className: 'bg-accent' }}
								className="relative grid size-11 flex-none place-items-center rounded-full hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
							>
								{lead ? (
									<ActorAvatar
										name={lead.actorName}
										type={lead.actorType}
										id={lead.actorId}
										size="md"
										className="size-8"
									/>
								) : (
									<MessageCircle size={16} aria-hidden />
								)}
								{c.unread_count > 0 ? (
									<span
										aria-hidden
										className="absolute top-1 right-1 size-2 rounded-full bg-brand ring-2 ring-background"
									/>
								) : null}
							</Link>
						</TooltipTrigger>
						<TooltipContent side="right">{label}</TooltipContent>
					</Tooltip>
				)
			})}
		</nav>
	)
}
