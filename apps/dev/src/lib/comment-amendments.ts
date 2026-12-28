import type { Database } from '@maskin/db'
import { events } from '@maskin/db/schema'
import { and, asc, inArray, sql } from 'drizzle-orm'

/**
 * History (events) is append-only, so a comment is never edited in place. An edit, and the reason a
 * person gives for a Skip or Hold, are new rows that point at the comment through
 * `data.commentEventId`. Every read that returns comments folds them back in here, so clients keep
 * reading one comment row with `content`, `editedAt` and `answer_reason` as before.
 */
export const COMMENT_EDITED_ACTION = 'comment_edited'
export const COMMENT_ANSWER_REASON_ACTION = 'comment_answer_reason'
export const COMMENT_AMENDMENT_ACTIONS = [COMMENT_EDITED_ACTION, COMMENT_ANSWER_REASON_ACTION]

type EventRow = typeof events.$inferSelect

/**
 * Returns the rows with each comment's latest edit and answer reason applied. Only an amendment
 * written by the comment's own author counts. Rows that are not comments pass through unchanged,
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
		const mine = (byComment.get(String(row.id)) ?? []).filter((a) => a.actorId === row.actorId)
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
				data = { ...data, answer_reason: patch.reason }
			}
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
