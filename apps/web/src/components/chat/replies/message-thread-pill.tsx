import { ActorAvatar } from '@/components/shared/actor-avatar'
import { Button } from '@/components/ui/button'
import type { ReplyThreadSummary } from '@/lib/api'
import { cn } from '@/lib/cn'
import { clockLabel, threadStateLabel } from '@/lib/message-threads'
import { useTranslation } from 'react-i18next'

interface MessageThreadPillProps {
	summary: ReplyThreadSummary
	onOpen: () => void
	/** Right-aligned under the person's own message. */
	own?: boolean
	className?: string
}

/**
 * The "N replies" chip under a message that has a reply thread: who has replied,
 * how many, and whether any are new. Opens the thread pane.
 */
export function MessageThreadPill({
	summary,
	onOpen,
	own = false,
	className,
}: MessageThreadPillProps) {
	const { t } = useTranslation('chats')
	const unread = summary.unreadCount > 0
	const label = threadStateLabel(summary, clockLabel(summary.lastReplyAt))
	return (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			onClick={onOpen}
			aria-label={t('messageThreadPill.openThread', { label })}
			className={cn(
				'gap-2 text-xs pointer-coarse:min-h-11',
				own ? 'self-end' : 'ml-[39px] self-start',
				unread ? 'font-semibold text-brand' : 'text-muted-foreground',
				// The unread state is the brand pill, not only brand text.
				unread && 'rounded-full bg-brand-subtle text-brand-subtle-foreground',
				className,
			)}
		>
			<span className="flex items-center">
				{summary.participants.slice(0, 3).map((p, index) => (
					<ActorAvatar
						key={p.actorId}
						id={p.actorId}
						name={p.actorName}
						type={p.actorType}
						className={cn('h-5 w-5 ring-2 ring-background', index > 0 && '-ml-1.5')}
					/>
				))}
			</span>
			{summary.participants.length > 3 ? (
				<span className="-ml-1 text-[11px] font-semibold">+{summary.participants.length - 3}</span>
			) : null}
			{unread ? <span className="h-1.5 w-1.5 rounded-full bg-brand" aria-hidden /> : null}
			<span>{label}</span>
		</Button>
	)
}
