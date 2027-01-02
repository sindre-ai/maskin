import type { Database } from '@maskin/db'
import { conversationParticipants, conversations } from '@maskin/db/schema'
import { and, eq, isNull } from 'drizzle-orm'

// Bet "New owners never form a weekly habit". An invite sent from a first-routine result carries
// the id of the chat that holds the result, so the person who accepts can open it. Chats are
// participants-only, and an invitee has no actor yet when the invite is written, so the chat is
// remembered on the invite and the invitee is added to it when they accept.

/** The key on workspace_invitations.metadata that names the result chat. */
export const INVITE_RESULT_CONVERSATION_KEY = 'result_conversation_id'

/** The result chat an invite names, or null when it names none. */
export function resultConversationIdOf(metadata: unknown): string | null {
	if (!metadata || typeof metadata !== 'object') return null
	const value = (metadata as Record<string, unknown>)[INVITE_RESULT_CONVERSATION_KEY]
	return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Whether `actorId` is an active participant of a live chat in this workspace. The invite route
 * checks this for the person sending, so nobody can pull a chat they are not in into an invite.
 */
export async function isActiveParticipantOfWorkspaceChat(
	db: Database,
	params: { workspaceId: string; conversationId: string; actorId: string },
): Promise<boolean> {
	const [row] = await db
		.select({ id: conversations.id })
		.from(conversations)
		.innerJoin(
			conversationParticipants,
			and(
				eq(conversationParticipants.conversationId, conversations.id),
				eq(conversationParticipants.actorId, params.actorId),
				isNull(conversationParticipants.leftAt),
			),
		)
		.where(
			and(
				eq(conversations.id, params.conversationId),
				eq(conversations.workspaceId, params.workspaceId),
				isNull(conversations.deletedAt),
			),
		)
		.limit(1)
	return Boolean(row)
}

/**
 * Adds the person who accepted an invite to the result chat it names. Returns the chat id when
 * they are in it, null when the invite names none or the chat is gone. Best effort: joining the
 * workspace has already happened, so a failure here is reported to the caller as null and never
 * undoes the accept.
 */
export async function addInviteeToResultChat(
	db: Database,
	params: { workspaceId: string; metadata: unknown; inviteeId: string; invitedBy: string },
): Promise<string | null> {
	const conversationId = resultConversationIdOf(params.metadata)
	if (!conversationId) return null
	const [chat] = await db
		.select({ id: conversations.id })
		.from(conversations)
		.where(
			and(
				eq(conversations.id, conversationId),
				eq(conversations.workspaceId, params.workspaceId),
				isNull(conversations.deletedAt),
			),
		)
		.limit(1)
	if (!chat) return null
	await db
		.insert(conversationParticipants)
		.values({ conversationId, actorId: params.inviteeId, addedBy: params.invitedBy })
		.onConflictDoUpdate({
			target: [conversationParticipants.conversationId, conversationParticipants.actorId],
			set: { leftAt: null, updatedAt: new Date() },
		})
	return conversationId
}
