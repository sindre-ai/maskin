import type { Database } from '@maskin/db'
import { events } from '@maskin/db/schema'
import { and, eq, lt, sql } from 'drizzle-orm'
import { logger } from '../logger'
import { capturePosthogEvent } from './posthog'

export const SHEET_LINE_ANSWERED_EVENT = 'sheet_line_answered'

// The reply the For You client posts for one line of a batch card: "Send: <label> to <to> (<id>)"
// or "Skip: ...", the id being the line's own id on the card.
const LINE_REPLY_RE = /^(Send|Skip): [\s\S]*\(([^()\s]+)\)\s*$/

/** Which line a reply answers, or null when the text is not a line answer. */
export function parseLineReply(
	content: string,
): { action: 'send' | 'skip'; lineId: string } | null {
	const match = LINE_REPLY_RE.exec(content.trim())
	if (!match) return null
	return { action: match[1] === 'Send' ? 'send' : 'skip', lineId: match[2] as string }
}

/**
 * Fires `sheet_line_answered` once when a person taps Send or Skip on one line of a batch card
 * (a card with `drafts`). It reads the reply the tap posted, so the web and the iPhone app are
 * both counted from one place, and a tap that is posted again for the same line is not counted
 * again. Properties: `card_kind` (the card's own kind, decision or exception), `seconds_to_action`
 * (card posted to tap, whole seconds), `action` (send or skip) and ids. Never the line's text, its
 * label or its recipient.
 *
 * Best-effort: never throws, so callers fire it without awaiting.
 */
export async function maybeTrackSheetLineAnswered(
	db: Database,
	p: {
		workspaceId: string
		actorId: string
		objectId: string
		/** The thread root: the batch card itself. */
		parentEventId: number
		/** The reply that was just posted. */
		commentId: number
		commentAt: Date
		content: string
	},
): Promise<void> {
	try {
		const line = parseLineReply(p.content)
		if (!line) return

		const [card] = await db
			.select({ data: events.data, createdAt: events.createdAt })
			.from(events)
			.where(
				and(
					eq(events.id, p.parentEventId),
					eq(events.workspaceId, p.workspaceId),
					eq(events.entityId, p.objectId),
					eq(events.action, 'commented'),
				),
			)
			.limit(1)
		const decision = (
			card?.data as {
				decision?: { kind?: unknown; drafts?: Array<{ id?: unknown }> }
			} | null
		)?.decision
		const lineIds = (decision?.drafts ?? []).map((d) => d.id)
		if (!card || !lineIds.includes(line.lineId)) return

		// Once per line: an earlier answer to the same line under the same card means this one is a
		// repeat (a retry, or a second tap racing the first).
		const [earlier] = await db
			.select({ id: events.id })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, p.workspaceId),
					eq(events.entityId, p.objectId),
					eq(events.action, 'commented'),
					lt(events.id, p.commentId),
					sql`${events.data}->>'parentEventId' = ${String(p.parentEventId)}`,
					sql`${events.data}->>'content' ~ ${`^(Send|Skip): [\\s\\S]*\\(${escapeRegex(line.lineId)}\\)\\s*$`}`,
				),
			)
			.limit(1)
		if (earlier) return

		const seconds = card.createdAt
			? Math.max(0, Math.round((p.commentAt.getTime() - card.createdAt.getTime()) / 1000))
			: null
		await capturePosthogEvent(SHEET_LINE_ANSWERED_EVENT, p.actorId, {
			workspace_id: p.workspaceId,
			card_id: String(p.parentEventId),
			line_id: line.lineId,
			card_kind: decision?.kind === 'exception' ? 'exception' : 'decision',
			action: line.action,
			seconds_to_action: seconds,
		})
	} catch (err) {
		logger.warn('Failed to emit sheet_line_answered', {
			objectId: p.objectId,
			error: String(err),
		})
	}
}

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
