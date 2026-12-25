import type { Database } from '@maskin/db'
import { events, sessions } from '@maskin/db/schema'
import { type SQL, and, desc, eq, inArray, sql } from 'drizzle-orm'
import { sessionListVisibility } from './session-access'
import { sessionFailureReason } from './session-failure-reason'

/** Ended-session logs are deleted after this long (session-manager LOG_RETENTION_MS). */
export const SESSION_LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

/** Most sessions one object page reads. Newest first; older ones fall off the timeline. */
export const OBJECT_SESSION_ACTIVITY_LIMIT = 50

/** Session events that end a run, mapped to the outcome the timeline shows. */
const FINISH_ACTIONS = {
	session_completed: 'completed',
	session_failed: 'failed',
	session_timeout: 'timeout',
	session_stopped: 'stopped',
} as const

export type SessionOutcome = (typeof FINISH_ACTIONS)[keyof typeof FINISH_ACTIONS]

export interface ObjectSessionActivityRow {
	session_id: string
	agent_id: string
	status: string
	/** The session's own start time. There is no "session started" event. */
	started_at: string | null
	/** Set from the settle event of the session, null while it is live or never settled. */
	finished_at: string | null
	outcome: SessionOutcome | null
	/** Short message, only when the session failed. Never raw log text. */
	failure_reason: string | null
	/** The latest comment this session posted on the object, text trimmed. Null when none. */
	result: { event_id: number; text: string } | null
	/** True when a log may still exist for this session (see sessionLogsKept). */
	logs_kept: boolean
}

const RESULT_MAX_CHARS = 280

function trimResult(content: string): string {
	const flat = content.replace(/\s+/g, ' ').trim()
	return flat.length > RESULT_MAX_CHARS ? `${flat.slice(0, RESULT_MAX_CHARS - 1)}…` : flat
}

/**
 * Whether the session's log can still be read. Interactive chat sessions are exempt from the
 * 30 day cleanup; any other session loses its logs once it completed more than 30 days ago.
 * A live session always has them.
 */
export function sessionLogsKept(
	session: { interactive: boolean; completedAt: Date | null; logsPrunedAt: Date | null },
	now: number = Date.now(),
): boolean {
	if (session.interactive) return true
	if (!session.completedAt) return true
	if (session.logsPrunedAt) return false
	return now - session.completedAt.getTime() <= SESSION_LOG_RETENTION_MS
}

/**
 * The sessions started for one object, with how each ended and the comment it left behind.
 *
 * The join is read-side only, nothing new is stored: sessions link to the object through
 * `sessions.initiated_from_object_id`, session events (completed, failed, timeout, stopped) sit on
 * the session's own id, and a comment names its session in `data.authorSessionId`. It takes three
 * queries however many sessions come back, so a page's cost does not grow per row.
 *
 * Sessions the caller may not read (a person's private session) are left out in SQL, so the
 * limit applies to what is shown.
 */
export async function loadObjectSessionActivity(
	db: Database,
	object: { id: string; workspaceId: string },
	caller: { actorId: string; workspaceRole?: string },
	now: number = Date.now(),
): Promise<ObjectSessionActivityRow[]> {
	const visibility: SQL | undefined = await sessionListVisibility(
		db,
		object.workspaceId,
		caller.actorId,
		caller.workspaceRole,
	)
	const rows = await db
		.select({
			id: sessions.id,
			actorId: sessions.actorId,
			status: sessions.status,
			startedAt: sessions.startedAt,
			createdAt: sessions.createdAt,
			completedAt: sessions.completedAt,
			interactive: sessions.interactive,
			logsPrunedAt: sessions.logsPrunedAt,
			result: sessions.result,
		})
		.from(sessions)
		.where(
			and(
				eq(sessions.workspaceId, object.workspaceId),
				eq(sessions.initiatedFromObjectId, object.id),
				visibility,
			),
		)
		.orderBy(desc(sessions.createdAt))
		.limit(OBJECT_SESSION_ACTIVITY_LIMIT)
	if (rows.length === 0) return []
	const ids = rows.map((row) => row.id)

	const [finishEvents, commentEvents] = await Promise.all([
		db
			.select({
				entityId: events.entityId,
				action: events.action,
				createdAt: events.createdAt,
			})
			.from(events)
			.where(
				and(
					eq(events.workspaceId, object.workspaceId),
					eq(events.entityType, 'session'),
					inArray(events.entityId, ids),
					inArray(events.action, Object.keys(FINISH_ACTIONS)),
				),
			)
			.orderBy(desc(events.id)),
		db
			.select({ id: events.id, data: events.data })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, object.workspaceId),
					eq(events.entityId, object.id),
					eq(events.action, 'commented'),
					sql`${events.data}->>'authorSessionId' IN (${sql.join(
						ids.map((id) => sql`${id}`),
						sql`, `,
					)})`,
				),
			)
			.orderBy(desc(events.id)),
	])

	// Newest event first, so the first hit per session is its latest.
	const finishBySession = new Map<string, { outcome: SessionOutcome; at: Date | null }>()
	for (const event of finishEvents) {
		if (finishBySession.has(event.entityId)) continue
		const outcome = FINISH_ACTIONS[event.action as keyof typeof FINISH_ACTIONS]
		finishBySession.set(event.entityId, { outcome, at: event.createdAt })
	}

	const resultBySession = new Map<string, { event_id: number; text: string }>()
	for (const event of commentEvents) {
		const data = (event.data ?? {}) as { authorSessionId?: unknown; content?: unknown }
		const sessionId = data.authorSessionId
		if (typeof sessionId !== 'string' || typeof data.content !== 'string') continue
		if (resultBySession.has(sessionId)) continue
		const text = trimResult(data.content)
		if (text) resultBySession.set(sessionId, { event_id: event.id, text })
	}

	return rows.map((row) => {
		const finish = finishBySession.get(row.id)
		return {
			session_id: row.id,
			agent_id: row.actorId,
			status: row.status,
			started_at: (row.startedAt ?? row.createdAt)?.toISOString() ?? null,
			finished_at: (finish?.at ?? row.completedAt)?.toISOString() ?? null,
			outcome: finish?.outcome ?? null,
			failure_reason: sessionFailureReason(row.status, row.result),
			result: resultBySession.get(row.id) ?? null,
			logs_kept: sessionLogsKept(row, now),
		}
	})
}
