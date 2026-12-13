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
}

/**
 * One agent's chain-of-thought for a single conversation turn, anchored to the
 * message it belongs to rather than pooled at the bottom of the thread.
 *
 * A live turn is drawn closed: the agent's name, three pulsing dots, one plain
 * line for what it is doing now, and an elapsed readout. A small "Show steps"
 * toggle opens the steps it has taken, with the current one picked out in ink
 * and the rest greyed behind it. A finished turn collapses to a single muted
 * "Show work" line the reader can open if they want the trace.
 */
export function MessageActivity(props: MessageActivityProps) {
	return <ActivityCard {...props} />
}
