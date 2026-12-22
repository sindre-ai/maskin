import type { MessageResponse } from '@/lib/api'
import { isTimelineMessage } from '@/lib/message-threads'

/**
 * The ids of the messages a search matches, oldest first. Only what the main chat draws is searched
 * (a reply that stays in its thread is not on screen to jump to), and system rows and deleted
 * messages are passed over. The match ignores case and surrounding space.
 */
export function findChatMatches(messages: readonly MessageResponse[], query: string): number[] {
	const needle = query.trim().toLowerCase()
	if (needle.length === 0) return []
	return messages
		.filter(
			(m) =>
				m.id > 0 &&
				m.kind === 'message' &&
				!m.deletedAt &&
				isTimelineMessage(m) &&
				m.content.toLowerCase().includes(needle),
		)
		.map((m) => m.id)
}
