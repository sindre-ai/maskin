import type { Database, Transaction } from '@maskin/db'
import { events, forYouWithdrawals } from '@maskin/db/schema'
import { isDecisionExpired, parseCommentDecision } from '@maskin/shared'
import { and, eq, sql } from 'drizzle-orm'

/** A decision card older than this no longer counts as live, whatever its own expiry says. */
export const DECISION_CARD_MAX_AGE_MS = 14 * 24 * 60 * 60_000

export interface DecisionCardRow {
	id: number
	actorId: string
	entityId: string
	data: unknown
	createdAt: Date | null
}

/**
 * Whether a decision card is live: it carries a decision block that parses, it is not past its own
 * expiry or the 14 day age cap, it was not withdrawn, and nobody but its author has commented on
 * the object since. A person is then being waited on. This is the one reading of live: the sweep
 * (findObjectsWithLiveDecisionCard) and the next step block rule both call it.
 */
export async function isDecisionCardLive(
	db: Database | Transaction,
	card: DecisionCardRow,
	now: Date,
): Promise<boolean> {
	if (card.createdAt && card.createdAt.getTime() < now.getTime() - DECISION_CARD_MAX_AGE_MS) {
		return false
	}
	const decision = parseCommentDecision((card.data as { decision?: unknown } | null)?.decision)
	if (!decision || isDecisionExpired(decision, now)) return false
	const [answered] = await db
		.select({ id: events.id })
		.from(events)
		.where(
			and(
				eq(events.entityId, card.entityId),
				eq(events.action, 'commented'),
				sql`${events.id} > ${card.id}`,
				sql`${events.actorId} <> ${card.actorId}`,
			),
		)
		.limit(1)
	if (answered) return false
	const [withdrawn] = await db
		.select({ id: forYouWithdrawals.sourceCommentId })
		.from(forYouWithdrawals)
		.where(eq(forYouWithdrawals.sourceCommentId, card.id))
		.limit(1)
	return !withdrawn
}
