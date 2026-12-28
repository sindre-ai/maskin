import type { Database } from '@maskin/db'
import { events } from '@maskin/db/schema'
import { and, asc, inArray, sql } from 'drizzle-orm'

/**
 * History (events) is append-only, so a comment is never edited in place. An edit, the reason a
 * person gives for a Skip or Hold, the answer record of a card that ended with no reply (or of an
 * old reply, from the backfill) and the outcome an asking agent reports are new rows that point at
 * the comment through `data.commentEventId`. Every read that returns comments folds them back in
 * here, so clients keep reading one comment row with `content`, `editedAt`, `answer_reason` and
 * `answer` (card_answers.ts, cardAnswerSchema) as before.
 */
export const COMMENT_EDITED_ACTION = 'comment_edited'
export const COMMENT_ANSWER_REASON_ACTION = 'comment_answer_reason'
/** `data.answer` for a comment that has none: a card ended by default or lapse, or a backfilled reply. */
export const COMMENT_ANSWER_RECORDED_ACTION = 'comment_answer_recorded'
/** `data.answer.outcome` on an answer, reported by the agent that asked. */
export const COMMENT_ANSWER_OUTCOME_ACTION = 'comment_answer_outcome'
export const COMMENT_AMENDMENT_ACTIONS = [
	COMMENT_EDITED_ACTION,
	COMMENT_ANSWER_REASON_ACTION,
	COMMENT_ANSWER_RECORDED_ACTION,
	COMMENT_ANSWER_OUTCOME_ACTION,
]

// Edits and reasons count only from the comment's own author. The other two are written by the
// server after it has checked who may write them (the card's agent, the system), and no route
// lets a caller create them.
const AUTHOR_ONLY_ACTIONS = [COMMENT_EDITED_ACTION, COMMENT_ANSWER_REASON_ACTION]

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v)

type EventRow = typeof events.$inferSelect

/**
 * Returns the rows with each comment's latest edit, answer reason, answer record and outcome
 * applied. An edit or reason counts only when written by the comment's own author. Rows that are not comments pass through unchanged,
 * and the input rows are not modified.
 */
export async function foldCommentAmendments<T extends EventRow>(
	db: Pick<Database, 'select'>,
	rows: T[],
): Promise<T[]> {
	const comments = rows.filter((r) => r.action === 'commented')
	if (comments.length === 0) return rows

	const amendments = await db
		.select()
		.from(events)
		.where(
			and(
				inArray(events.workspaceId, [...new Set(comments.map((r) => r.workspaceId))]),
				inArray(events.entityId, [...new Set(comments.map((r) => r.entityId))]),
				inArray(events.action, COMMENT_AMENDMENT_ACTIONS),
				inArray(
					sql<string>`${events.data}->>'commentEventId'`,
					comments.map((r) => String(r.id)),
				),
			),
		)
		.orderBy(asc(events.id))
	if (amendments.length === 0) return rows

	const byComment = new Map<string, EventRow[]>()
	for (const a of amendments) {
		const key = String((a.data as { commentEventId?: unknown } | null)?.commentEventId)
		byComment.set(key, [...(byComment.get(key) ?? []), a])
	}

	return rows.map((row) => {
		if (row.action !== 'commented') return row
		const mine = (byComment.get(String(row.id)) ?? []).filter(
			(a) => !AUTHOR_ONLY_ACTIONS.includes(a.action) || a.actorId === row.actorId,
		)
		if (mine.length === 0) return row
		let data = { ...((row.data ?? {}) as Record<string, unknown>) }
		for (const a of mine) {
			const patch = (a.data ?? {}) as Record<string, unknown>
			if (a.action === COMMENT_EDITED_ACTION && typeof patch.content === 'string') {
				data = {
					...data,
					content: patch.content,
					editedAt: a.createdAt ? a.createdAt.toISOString() : undefined,
				}
			}
			if (a.action === COMMENT_ANSWER_REASON_ACTION && typeof patch.reason === 'string') {
				data = {
					...data,
					answer_reason: patch.reason,
					// The reason also goes on the answer record, next to the option it explains.
					...(isRecord(data.answer) ? { answer: { ...data.answer, reason: patch.reason } } : {}),
				}
			}
			// The first record written is the one that counts, and a stored one is never replaced.
			if (a.action === COMMENT_ANSWER_RECORDED_ACTION && isRecord(patch.answer) && !data.answer) {
				data = { ...data, answer: patch.answer }
			}
			if (a.action === COMMENT_ANSWER_OUTCOME_ACTION && isRecord(patch.outcome)) {
				if (isRecord(data.answer))
					data = { ...data, answer: { ...data.answer, outcome: patch.outcome } }
			}
		}
		// A reason given before the answer record was written still lands on it.
		if (isRecord(data.answer) && typeof data.answer_reason === 'string' && !data.answer.reason) {
			data = { ...data, answer: { ...data.answer, reason: data.answer_reason } }
		}
		return { ...row, data } as T
	})
}

/** The comment with its amendments applied, or the row as it is when there are none. */
export async function foldCommentAmendment<T extends EventRow>(
	db: Pick<Database, 'select'>,
	row: T,
): Promise<T> {
	return (await foldCommentAmendments(db, [row]))[0] as T
}
