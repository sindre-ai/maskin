import type { Database } from '@maskin/db'
import { events, messages, relationships } from '@maskin/db/schema'
import { and, eq, gte, sql } from 'drizzle-orm'
import { openLinks } from './relationship-links'

/**
 * Did this session write anything: an object or file, a comment, or a chat message?
 * It is the `made_change` property on `agent_session_completed`, the baseline for the "code
 * finds the work" bet (a run that changed nothing is a run a gate could have saved).
 *
 * Read from the writes the platform already records, nothing new is stored:
 * - object or file: a `produced_by` edge from the session (every object and file write through
 *   the API carries the session id and upserts one),
 * - comment: a `commented` event by the session's agent whose data names the session,
 * - message: a chat message row carrying the session id.
 *
 * True on the first hit, false when none is found. Throws on a database error: the caller leaves
 * the property off rather than guess, so "unknown" never reads as "changed nothing".
 *
 * `createdAt` may be missing. The comment lookup then skips its time filter, which is safe because
 * it also matches on the session id.
 */
export async function sessionMadeChange(
	db: Database,
	session: { id: string; actorId: string; workspaceId: string; createdAt?: Date | null },
): Promise<boolean> {
	const [edge] = await db
		.select({ id: relationships.id })
		.from(relationships)
		.where(
			and(openLinks, eq(relationships.sourceId, session.id), eq(relationships.type, 'produced_by')),
		)
		.limit(1)
	if (edge) return true

	const [message] = await db
		.select({ id: messages.id })
		.from(messages)
		.where(eq(messages.sessionId, session.id))
		.limit(1)
	if (message) return true

	const [comment] = await db
		.select({ id: events.id })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, session.workspaceId),
				eq(events.actorId, session.actorId),
				eq(events.action, 'commented'),
				session.createdAt ? gte(events.createdAt, session.createdAt) : undefined,
				sql`${events.data}->>'authorSessionId' = ${session.id}`,
			),
		)
		.limit(1)
	return Boolean(comment)
}
