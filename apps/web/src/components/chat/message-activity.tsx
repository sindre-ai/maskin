import { ActivityCard, type RetryTarget } from '@/components/chat/activity-card'
import type { MessageTurnActivity } from '@/hooks/use-conversation-activity'

interface MessageActivityProps {
	workspaceId: string
	turn: MessageTurnActivity
	/**
	 * `block` — a standalone row with its own avatar, sitting in the transcript
	 * under the message that triggered it. This is the live "…is writing a
	 * reply" indicator (mockup 450–476).
	 * `inline` — a one-line, muted summary rendered *inside* the agent's own
	 * message, directly under its name, for a turn that has already finished.
	 */
	layout?: 'block' | 'inline'
	/** Passed to the activity card so a failed turn can offer Try again. */
	retry?: RetryTarget
	/** Passed to the activity card: with several agents in the chat the working row starts with the agent's name. */
	groupChat?: boolean
}

/**
 * One agent's activity for a single conversation turn, anchored to the message it belongs to
 * rather than pooled at the bottom of the thread: a live turn, a waiting question, a failed or
 * stopped turn and the finished "Worked" line all draw as the one activity card.
 */
export function MessageActivity(props: MessageActivityProps) {
	return <ActivityCard {...props} />
}
