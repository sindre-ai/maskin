import type { Database } from '@maskin/db'
import { conversations } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { type EndStateCheckInput, addEndStateCheck } from './end-state-check'

/**
 * Adds one check to the list stored on a chat, replacing an earlier check for the same thing.
 * The row is locked while the list is read and written, so two registrations made in the same
 * moment (parallel tool calls) both land. Returns 'full' without writing when the chat already
 * holds the most checks it may, so the agent is told instead of an old check disappearing.
 */
export async function storeEndStateCheck(
	db: Database,
	chat: { workspaceId: string; conversationId: string },
	input: EndStateCheckInput,
): Promise<'stored' | 'full'> {
	return db.transaction(async (tx) => {
		const [row] = await tx
			.select({ check: conversations.endStateCheck })
			.from(conversations)
			.where(
				and(
					eq(conversations.id, chat.conversationId),
					eq(conversations.workspaceId, chat.workspaceId),
				),
			)
			.for('update')
		const next = addEndStateCheck(row?.check, input)
		if (!next) return 'full'
		await tx
			.update(conversations)
			.set({ endStateCheck: next })
			.where(
				and(
					eq(conversations.id, chat.conversationId),
					eq(conversations.workspaceId, chat.workspaceId),
				),
			)
		return 'stored'
	})
}
