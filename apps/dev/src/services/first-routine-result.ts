/**
 * first-routine-result.ts — the result of a new outside workspace's first routine, put where its
 * owner will see it (bet "New owners never form a weekly habit").
 *
 * When a scheduled run of that routine finishes, the owner gets:
 *   1. a chat that holds the run's result, opened from the run the same way a person opening a
 *      background run as a chat gets it, with one closing line that links to the send page;
 *   2. a For You card with the same link, written the way the other system cards are (curated,
 *      no object: see blocked-login.ts).
 *
 * The link opens the Send this to a colleague page (apps/web), which sends the live email invite
 * as a viewer and remembers this chat, so the colleague can open the result after they join.
 *
 * Which runs count is decided in lib/first-routine-window.ts and is not decided again here. Only
 * runs that made a result produce anything. Best effort throughout: the run is already settled and
 * nothing here may undo that, so this never throws.
 */
import type { Database } from '@maskin/db'
import {
	actors,
	conversations,
	messages,
	notifications,
	sessionLogs,
	sessions,
	workspaceMembers,
} from '@maskin/db/schema'
import { FOR_YOU_KIND, MESSAGE_MAX_LENGTH, parseResultLine, splitLines } from '@maskin/shared'
import { and, asc, eq, sql } from 'drizzle-orm'
import { FLAGS, isFlagEnabled } from '../lib/feature-flags'
import { readFirstRoutineWindow } from '../lib/first-routine-window'
import { logger } from '../lib/logger'
import { insertNotificationsWithEvents } from '../lib/notifications'
import { previewText } from './chat-notifications'
import { resolveSourceActor } from './push-schedule-shared'
import { ensureChatForSession } from './session-chat'

export const FIRST_ROUTINE_RESULT_SOURCE = 'first_routine_result'

/** Below the run-death card (20), so a broken workspace's alert still leads the list. */
export const FIRST_ROUTINE_RESULT_CARD_RANK = 30

/** How much of the result the card shows. The chat has all of it. */
const CARD_PREVIEW_CHARS = 280

export const SEND_TO_COLLEAGUE_LABEL = 'Send this to a colleague'

/** What the owner is told before anything is sent. The page says the same, in the same words. */
export const SEND_TO_COLLEAGUE_WARNING =
	'They join as a viewer and see the whole workspace, not only this result.'

/** The page the link opens. The chat id rides along so the invite can name it. */
export function sendToColleagueUrl(workspaceId: string, conversationId: string): string {
	const base = process.env.APP_URL?.trim().replace(/\/+$/, '') || 'http://localhost:5173'
	return `${base}/${workspaceId}/send-to-colleague?conversation=${encodeURIComponent(conversationId)}`
}

/** The closing line of the chat. */
export function chatClosingLine(url: string): string {
	return `Want a colleague to see this? [${SEND_TO_COLLEAGUE_LABEL}](${url}). ${SEND_TO_COLLEAGUE_WARNING}`
}

/** The card's text, from the result and the link. */
export function cardText(resultText: string, url: string) {
	return {
		headline: 'Your routine ran. Share the result?',
		rationale: `${previewText(resultText, CARD_PREVIEW_CHARS)}\n\n[${SEND_TO_COLLEAGUE_LABEL}](${url}). ${SEND_TO_COLLEAGUE_WARNING}`,
	}
}

/** The last non-error result text of a run, from its output; null when it made none. */
async function resultTextOf(db: Database, sessionId: string): Promise<string | null> {
	const logs = await db
		.select({ content: sessionLogs.content })
		.from(sessionLogs)
		.where(and(eq(sessionLogs.sessionId, sessionId), eq(sessionLogs.stream, 'stdout')))
		.orderBy(asc(sessionLogs.id))
	let found: string | null = null
	for (const log of logs) {
		for (const line of splitLines(log.content).lines) {
			const result = parseResultLine(line)
			const text = result?.text?.trim()
			if (result && !result.isError && text) found = text
		}
	}
	return found
}

/** The workspace's first human owner, who is who the result is for. */
async function firstOwner(db: Database, workspaceId: string): Promise<string | null> {
	const [owner] = await db
		.select({ id: actors.id })
		.from(workspaceMembers)
		.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				eq(workspaceMembers.role, 'owner'),
				eq(actors.type, 'human'),
			),
		)
		.orderBy(asc(actors.id))
		.limit(1)
	return owner?.id ?? null
}

export type FirstRoutineResultOutcome =
	| 'created'
	| 'skipped_not_first_routine'
	| 'skipped_flag_off'
	| 'skipped_no_owner'
	| 'skipped_no_result'
	| 'skipped_already_posted'
	| 'skipped_error'

/**
 * Call when a session has completed. Cheap for everything that is not a first-routine run: a
 * session with no trigger returns at once, and a workspace past day 14 or on a paid plan costs one
 * row read. Once per session: a second call for the same run does nothing.
 */
export async function recordFirstRoutineResult(
	db: Database,
	sessionId: string,
): Promise<FirstRoutineResultOutcome> {
	try {
		const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1)
		if (!session?.triggerId || session.status !== 'completed') return 'skipped_not_first_routine'

		// A run that spent the last of the ceiling still made a result, so it is shown.
		const window = await readFirstRoutineWindow(db, {
			workspaceId: session.workspaceId,
			triggerId: session.triggerId,
		})
		if (window === 'closed') return 'skipped_not_first_routine'

		const ownerId = await firstOwner(db, session.workspaceId)
		if (!ownerId) return 'skipped_no_owner'
		if (!isFlagEnabled(ownerId, FLAGS.SEND_TO_COLLEAGUE)) return 'skipped_flag_off'

		const already = await db
			.select({ id: notifications.id })
			.from(notifications)
			.where(
				and(
					eq(notifications.workspaceId, session.workspaceId),
					eq(notifications.sessionId, session.id),
					sql`${notifications.metadata}->>'source' = ${FIRST_ROUTINE_RESULT_SOURCE}`,
				),
			)
			.limit(1)
		if (already.length > 0) return 'skipped_already_posted'

		const resultText = await resultTextOf(db, session.id)
		if (!resultText) return 'skipped_no_result'

		const sourceActorId = await resolveSourceActor(db, session.workspaceId, ownerId)
		if (!sourceActorId) return 'skipped_no_owner'

		const { conversationId } = await ensureChatForSession(db, session, ownerId)
		const url = sendToColleagueUrl(session.workspaceId, conversationId)

		const now = new Date()
		await db.insert(messages).values({
			conversationId,
			actorId: session.actorId,
			content: chatClosingLine(url).slice(0, MESSAGE_MAX_LENGTH),
			sessionId: session.id,
			metadata: { source: FIRST_ROUTINE_RESULT_SOURCE },
			createdAt: now,
		})
		await db
			.update(conversations)
			.set({ lastMessageAt: now, updatedAt: now })
			.where(eq(conversations.id, conversationId))

		const text = cardText(resultText, url)
		await db.transaction(async (tx) => {
			await insertNotificationsWithEvents(tx, {
				workspaceId: session.workspaceId,
				actorId: sourceActorId,
				rows: [
					{
						workspaceId: session.workspaceId,
						type: 'needs_input',
						title: text.headline,
						content: text.rationale,
						sourceActorId,
						targetActorId: ownerId,
						sessionId: session.id,
						status: 'pending',
						metadata: {
							kind: FOR_YOU_KIND,
							rank: FIRST_ROUTINE_RESULT_CARD_RANK,
							headline: text.headline,
							rationale: text.rationale,
							source: FIRST_ROUTINE_RESULT_SOURCE,
							conversation_id: conversationId,
						},
					},
				],
			})
		})
		return 'created'
	} catch (err) {
		logger.warn('First routine result failed', { sessionId, error: String(err) })
		return 'skipped_error'
	}
}
