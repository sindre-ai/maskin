import { Button } from '@/components/ui/button'
import { useSubscribe, useSubscribers, useUnsubscribe } from '@/hooks/use-subscriptions'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import { BellOff, Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ActorAvatar } from './actor-avatar'

const MAX_VISIBLE = 4

/**
 * Watchers UI for any subscribable entity. Renders a stack of subscriber
 * avatars; the current actor's avatar is clickable to unsubscribe. A `+`
 * button appears at the end of the row to subscribe. When the current
 * actor is subscribed but their avatar has overflowed past `MAX_VISIBLE`,
 * a fallback `BellOff` button is rendered so they can still unsubscribe.
 *
 * Entity-agnostic — accepts entityType + entityId so threads, sessions, etc.
 * can reuse this once they become subscribable on the backend.
 */
export function SubscribeToggle({
	workspaceId,
	entityType,
	entityId,
	isSubscribed,
	className,
}: {
	workspaceId: string
	entityType: string
	entityId: string
	isSubscribed: boolean | undefined
	className?: string
}) {
	const { t } = useTranslation('leftovers')
	const { data: subscribers } = useSubscribers(workspaceId, entityType, entityId)
	const subscribe = useSubscribe(workspaceId)
	const unsubscribe = useUnsubscribe(workspaceId)
	const currentActorId = getStoredActor()?.id

	const list = subscribers?.actors ?? []
	const visible = list.slice(0, MAX_VISIBLE)
	const overflow = Math.max(0, list.length - MAX_VISIBLE)
	const pending = subscribe.isPending || unsubscribe.isPending
	const currentActorInVisible = !!currentActorId && visible.some((a) => a.id === currentActorId)

	return (
		<div className={cn('inline-flex items-center gap-1', className)}>
			{visible.length > 0 && (
				<div className="flex items-center" title={list.map((a) => a.name).join(', ')}>
					{visible.map((actor, i) => {
						if (actor.id === currentActorId) {
							return (
								<Button
									key={actor.id}
									variant="ghost"
									size="icon"
									onClick={() => unsubscribe.mutate({ entityType, entityId })}
									disabled={pending}
									aria-label={t('shared.subscribe.unsubscribeFrom', { entityType })}
									title={t('shared.subscribe.clickAvatar')}
									className={cn(
										'h-5 w-5 rounded-full p-0 transition-opacity hover:bg-transparent hover:opacity-70',
										i > 0 && '-ml-1.5',
									)}
								>
									<ActorAvatar
										name={actor.name}
										type={actor.type}
										size="sm"
										className="ring-1 ring-bg-surface"
									/>
								</Button>
							)
						}
						return (
							<ActorAvatar
								key={actor.id}
								name={actor.name}
								type={actor.type}
								size="sm"
								className={cn('ring-1 ring-bg-surface', i > 0 && '-ml-1.5')}
							/>
						)
					})}
					{overflow > 0 && (
						<span className="-ml-1.5 inline-flex h-5 items-center justify-center rounded-full bg-muted px-1.5 text-xs text-muted-foreground ring-1 ring-bg-surface">
							+{overflow}
						</span>
					)}
				</div>
			)}
			{!isSubscribed && (
				<Button
					variant="outline"
					size="icon"
					onClick={() => subscribe.mutate({ entityType, entityId })}
					disabled={pending}
					aria-label={t('shared.subscribe.subscribeTo', { entityType })}
					title={t('shared.subscribe.subscribeHint')}
					className="h-5 w-5 rounded-full border-dashed bg-transparent p-0 text-muted-foreground hover:bg-accent hover:text-foreground [&_svg]:size-3"
				>
					<Plus />
				</Button>
			)}
			{isSubscribed && !currentActorInVisible && currentActorId && (
				<Button
					variant="ghost"
					size="icon"
					onClick={() => unsubscribe.mutate({ entityType, entityId })}
					disabled={pending}
					aria-label={t('shared.subscribe.unsubscribeFrom', { entityType })}
					title={t('shared.subscribe.unsubscribeHint')}
					className="h-5 w-5 rounded-full p-0 text-muted-foreground hover:bg-accent hover:text-foreground [&_svg]:size-3"
				>
					<BellOff />
				</Button>
			)}
		</div>
	)
}
