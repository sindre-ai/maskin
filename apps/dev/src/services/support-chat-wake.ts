import type { Database } from '@maskin/db'
import { actors, conversationParticipants } from '@maskin/db/schema'
import { and, eq, isNull } from 'drizzle-orm'
import { logger } from '../lib/logger'
import { evaluateAndRespond } from './conversation-responder'
import type { SessionManager } from './session-manager'
import { CUSTOMER_SUCCESS_NAME, type TeamCopy } from './support-relay'

/**
 * Wakes Customer Success for a customer message that was just copied into our copy of a support
 * chat (bet "Message us from inside Maskin"). The copy is written with skipRelay and goes through
 * insertConversationMessage, which never wakes anyone, so without this nothing answers the
 * customer.
 *
 * What keeps it from looping or double-waking:
 * - It runs only from the relay's onCopiedToTeam hook, which fires once per fresh copy of a
 *   customer's message. A team message, a relay notice and a Customer Success reply are never
 *   copied to the team side, so none of them reaches here, and a copy the unique copy index
 *   refused (already made) does not fire it either.
 * - It wakes exactly one agent, Customer Success, by id, and only if it is an active participant
 *   of this chat. The group-chat wake rule would not pick it (the copy has no @mention and the
 *   last writer is the relay actor), so the turn is addressed to it directly.
 * - The session is started for our copy (conversationId and workspaceId come from the copy
 *   itself), so the support-chat scope guard binds it to that chat and nothing else.
 */
export async function wakeCustomerSuccessForCopy(
	ctx: { db: Database; sessionManager: SessionManager },
	copy: TeamCopy,
): Promise<'woken' | 'no_customer_success'> {
	const { db, sessionManager } = ctx
	const [cs] = await db
		.select({ id: actors.id })
		.from(conversationParticipants)
		.innerJoin(actors, eq(actors.id, conversationParticipants.actorId))
		.where(
			and(
				eq(conversationParticipants.conversationId, copy.conversationId),
				isNull(conversationParticipants.leftAt),
				eq(actors.type, 'agent'),
				eq(actors.name, CUSTOMER_SUCCESS_NAME),
			),
		)
		.limit(1)
	if (!cs) {
		logger.warn('Support chat has no Customer Success to wake', {
			conversationId: copy.conversationId,
			messageId: copy.messageId,
		})
		return 'no_customer_success'
	}
	await evaluateAndRespond({
		db,
		sessionManager,
		workspaceId: copy.workspaceId,
		conversationId: copy.conversationId,
		messageId: copy.messageId,
		options: { forceRespond: true, targetAgentId: cs.id },
	})
	return 'woken'
}

/**
 * The hook the post route hands to insertConversationMessage. Fire and forget, like the route's
 * own responder call: a slow or failing agent start never delays the customer's message.
 */
export function wakeCustomerSuccessHook(ctx: { db: Database; sessionManager: SessionManager }) {
	return (copy: TeamCopy): void => {
		wakeCustomerSuccessForCopy(ctx, copy).catch((err: unknown) =>
			logger.error('Waking Customer Success failed', {
				conversationId: copy.conversationId,
				messageId: copy.messageId,
				error: String(err),
			}),
		)
	}
}
