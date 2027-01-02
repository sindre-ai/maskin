import type { Database } from '@maskin/db'
import { sessions } from '@maskin/db/schema'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { canReadSession, sessionListVisibility } from '../lib/session-access'
import { sessionFailureReason } from '../lib/session-failure-reason'

export interface ObjectLastSession {
	id: string
	status: string
	agent_id: string
	started_at: string | null
	/** Short message, set only when the session failed. Never raw log text. */
	failure_reason: string | null
	/** The chat the session answered in or was started from, if any. */
	chat_id: string | null
	created_by_actor_id: string
}

function stringOrNull(value: unknown): string | null {
	return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * The newest session started for an object, for the failure, origin and
 * Watch/Stop cards. A live session (`activeSessionId`) wins; otherwise the
 * latest row linked through `sessions.initiated_from_object_id`. Null when the
 * object has no session, or the caller may not read it (a session a person
 * started stays private to them, same rule as GET /sessions/:id).
 */
export async function loadObjectLastSession(
	db: Database,
	object: { id: string; workspaceId: string; activeSessionId: string | null },
	caller: { actorId: string; workspaceRole?: string },
): Promise<ObjectLastSession | null> {
	const scope = eq(sessions.workspaceId, object.workspaceId)
	const [row] = await db
		.select()
		.from(sessions)
		.where(
			and(
				scope,
				object.activeSessionId
					? eq(sessions.id, object.activeSessionId)
					: eq(sessions.initiatedFromObjectId, object.id),
			),
		)
		.orderBy(desc(sessions.createdAt))
		.limit(1)
	if (!row) return null
	if (!(await canReadSession(db, row, caller.actorId, caller.workspaceRole))) return null

	const config = (row.config ?? {}) as Record<string, unknown>
	return {
		id: row.id,
		status: row.status,
		agent_id: row.actorId,
		started_at: row.startedAt?.toISOString() ?? null,
		failure_reason: sessionFailureReason(row.status, row.result),
		chat_id:
			row.conversationId ??
			stringOrNull(config.origin_conversation_id) ??
			stringOrNull(config.ask_conversation_id),
		created_by_actor_id: row.createdBy,
	}
}

// A claimed task (in progress or in review) is the only one a failed last session makes stalled.
const CLAIMED_STATUSES = ['in_progress', 'in_review']

/**
 * The status of the newest session started for each claimed object that has no live session, as one
 * batch query for a whole list (never one per row). It feeds the work-state roll-up, which reads a
 * failed last session as stalled, so the list and bar say what the object page says. Same newest-session
 * rule and same visibility as loadObjectLastSession. Keyed by object id; objects with no readable session
 * are absent.
 */
export async function hydrateLastSessionStates(
	db: Database,
	workspaceId: string,
	rows: Array<{ id: string; status: string; activeSessionId: string | null }>,
	caller: { actorId: string; workspaceRole?: string },
): Promise<Map<string, string>> {
	const ids = rows
		.filter((r) => !r.activeSessionId && CLAIMED_STATUSES.includes(r.status))
		.map((r) => r.id)
	if (ids.length === 0) return new Map()

	const visibility = await sessionListVisibility(
		db,
		workspaceId,
		caller.actorId,
		caller.workspaceRole,
	)
	const latest = await db
		.selectDistinctOn([sessions.initiatedFromObjectId], {
			objectId: sessions.initiatedFromObjectId,
			status: sessions.status,
		})
		.from(sessions)
		.where(
			and(
				eq(sessions.workspaceId, workspaceId),
				inArray(sessions.initiatedFromObjectId, ids),
				visibility,
			),
		)
		.orderBy(sessions.initiatedFromObjectId, desc(sessions.createdAt))

	const states = new Map<string, string>()
	for (const row of latest) {
		if (row.objectId) states.set(row.objectId, row.status)
	}
	return states
}
