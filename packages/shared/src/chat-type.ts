/**
 * The type of a chat. One rule, used by the chats list filter on the server and by Group by Type
 * on the web, so the two never disagree.
 *
 * Topic: the chat has a subject. Direct: no subject and 2 or fewer active participants counting
 * the caller (a chat with only the caller is Direct). Group: no subject and 3 or more.
 * Active means the participant has not left.
 */
export const CHAT_TYPES = ['direct', 'topic', 'group'] as const
export type ChatType = (typeof CHAT_TYPES)[number]

/** The most active participants a chat without a subject can have and still be Direct. */
export const DIRECT_CHAT_MAX_PARTICIPANTS = 2

export function chatType(chat: {
	subjectType?: string | null
	subjectId?: string | null
	activeParticipantCount: number
}): ChatType {
	if (chat.subjectType != null || chat.subjectId != null) return 'topic'
	return chat.activeParticipantCount <= DIRECT_CHAT_MAX_PARTICIPANTS ? 'direct' : 'group'
}
