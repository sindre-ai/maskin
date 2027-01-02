/**
 * ask-repost.ts — refuses a card that repeats an ask that already ran out.
 *
 * Many of the pushes a person gets are the same ask posted again after it lapsed. A new card by
 * the same agent on the same object, whose title is at least 80 percent the same as a card of that
 * agent that lapsed in the last 7 days, is refused with a message naming the lapsed card. The
 * Chief of Staff is exempt, so a truly urgent ask can still go through it.
 *
 * Bet "Fewer asks that learn from answers", task "Refuse a repost of a lapsed ask".
 */
import type { Database } from '@maskin/db'
import { events, actors, forYouWithdrawals } from '@maskin/db/schema'
import { REPOST_TITLE_SIMILARITY, parseCommentDecision, titleSimilarity } from '@maskin/shared'
import { and, desc, eq, gt, gte, inArray, sql } from 'drizzle-orm'
import { findChiefOfStaffId } from './chief-of-staff'

/** A card counts as lapsed for this long after its end date. */
export const REPOST_WINDOW_MS = 7 * 24 * 60 * 60_000
/** Cards live at most 14 days (see MAX_CARD_LIFETIME_MS), so none older than this can have lapsed inside the window. */
const LOOKBACK_MS = REPOST_WINDOW_MS + 14 * 24 * 60 * 60_000
/** What the lapse claims write as their reason (ask-escalation.ts, decision-default-wake.ts). */
const LAPSE_REASON_PREFIX = 'Deadline passed with no answer'

export interface LapsedRepost {
	cardId: number
	title: string
	expiresAt: Date
	similarity: number
}

/**
 * The card of this agent, on this object, that lapsed in the last 7 days and that `title` repeats,
 * or null. Lapsed means its end date passed, no person commented after it, and it was not retired
 * for another reason (an agent that withdrew a card because the work was done is not reposting).
 */
export async function findLapsedRepost(
	db: Database,
	input: {
		workspaceId: string
		authorId: string
		objectId: string
		title: string
		now?: Date
	},
): Promise<LapsedRepost | null> {
	const chiefOfStaffId = await findChiefOfStaffId(db, input.workspaceId)
	if (input.authorId === chiefOfStaffId) return null

	const now = input.now ?? new Date()
	const cards = await db
		.select({ id: events.id, data: events.data })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, input.workspaceId),
				eq(events.actorId, input.authorId),
				eq(events.entityId, input.objectId),
				eq(events.action, 'commented'),
				eq(events.entityType, 'object'),
				gte(events.createdAt, new Date(now.getTime() - LOOKBACK_MS)),
				sql`${events.data}->'decision'->>'expires_at' IS NOT NULL`,
			),
		)
		.orderBy(desc(events.id))
		.limit(200)

	const lapsed: Array<{ id: number; title: string; expiresAt: Date; similarity: number }> = []
	for (const card of cards) {
		const decision = parseCommentDecision((card.data as { decision?: unknown } | null)?.decision)
		if (!decision?.expires_at) continue
		const expiresAt = new Date(decision.expires_at)
		const ago = now.getTime() - expiresAt.getTime()
		if (ago < 0 || ago > REPOST_WINDOW_MS) continue
		const similarity = titleSimilarity(decision.title, input.title)
		if (similarity < REPOST_TITLE_SIMILARITY) continue
		lapsed.push({ id: Number(card.id), title: decision.title, expiresAt, similarity })
	}
	if (lapsed.length === 0) return null

	// Retired for another reason, or answered by a person: not a lapse.
	const ids = lapsed.map((card) => card.id)
	const withdrawn = await db
		.select({ id: forYouWithdrawals.sourceCommentId, reason: forYouWithdrawals.reason })
		.from(forYouWithdrawals)
		.where(inArray(forYouWithdrawals.sourceCommentId, ids))
	const retired = new Set(
		withdrawn.filter((row) => !row.reason?.startsWith(LAPSE_REASON_PREFIX)).map((row) => row.id),
	)
	for (const card of lapsed) {
		if (retired.has(card.id)) continue
		const [answer] = await db
			.select({ id: events.id })
			.from(events)
			.innerJoin(actors, eq(actors.id, events.actorId))
			.where(
				and(
					eq(events.workspaceId, input.workspaceId),
					eq(events.entityId, input.objectId),
					eq(events.action, 'commented'),
					gt(events.id, card.id),
					eq(actors.type, 'human'),
				),
			)
			.limit(1)
		if (answer) continue
		return {
			cardId: card.id,
			title: card.title,
			expiresAt: card.expiresAt,
			similarity: card.similarity,
		}
	}
	return null
}

/** What the refused agent is told. Names the lapsed card and its date, and the two ways out. */
export function repostMessage(lapsed: LapsedRepost): string {
	const date = lapsed.expiresAt.toISOString().slice(0, 10)
	return `This repeats your card "${lapsed.title}" (comment ${lapsed.cardId}), which ran out unanswered on ${date}. Nobody answered it, so asking again will not change that. Take a safe step you can undo, or hand it to the Chief of Staff with your recommendation. If the situation really is different, change the question so it is not the same ask, or ask the Chief of Staff to post it.`
}
