import type { EventResponse, ObjectSessionActivityRow } from '@/lib/api'
import i18n from '@/lib/i18n'

/**
 * The structured session rows of the Timeline (work-state-roll-up flag). Pure: built from what
 * the server already returns, nothing is stored for them.
 *
 * - A running session is one live row, "<agent> is working on this" (spec, live rows). It is the
 *   only row built from a session that has not ended.
 * - "Started a session" comes from the session's own start time. No event exists for it. It is
 *   drawn only for a session that has ended, next to its "finished" row.
 * - "Finished a session" and "Session ended without a result" come from the session's settle
 *   event, joined to the object on the server (GET /objects/:id/session-activity).
 * - A session event with no linked object (cron and direct starts, seen on a flow page) keeps the
 *   agent and a Session chip and links to no object. It never reads as unknown.
 */
export type SessionRowPhase = 'live' | 'started' | 'finished' | 'ended-without-result'

export interface SessionTimelineRow {
	kind: 'session'
	key: string
	time: string | null
	/** The agent that ran the session; null only when an event carries no actor. */
	agentId: string | null
	sessionId: string
	phase: SessionRowPhase
	/** Short failure line, only on a session that failed. */
	failureReason: string | null
	/** The comment the session left on the object ("Result posted"). Only on a finished row. */
	result: { eventId: number; text: string } | null
	/** The object the session was started for, when it is not the page's own object. */
	object: { id: string; title: string; type: string } | null
	/** True for the newest session of the object: the row that carries the Last output box. */
	carriesLastOutput: boolean
	/** The session's log is still kept, so the Last output box may read it. */
	logsKept: boolean
}

/** Rows for the sessions started for the page's own object. Newest session first. */
export function sessionActivityToRows(sessions: ObjectSessionActivityRow[]): SessionTimelineRow[] {
	const rows: SessionTimelineRow[] = []
	sessions.forEach((session, index) => {
		const newest = index === 0
		const base = {
			kind: 'session' as const,
			agentId: session.agent_id,
			sessionId: session.session_id,
			object: null,
			logsKept: session.logs_kept,
		}
		const finished = session.outcome !== null
		rows.push({
			...base,
			key: `session-start-${session.session_id}`,
			time: session.started_at,
			phase: finished ? 'started' : 'live',
			failureReason: null,
			result: null,
			// A live session shows its last output under its live row; once it ended, the
			// finished row carries it.
			carriesLastOutput: newest && !finished,
		})
		if (!finished) return
		const completed = session.outcome === 'completed'
		rows.push({
			...base,
			key: `session-end-${session.session_id}`,
			time: session.finished_at,
			phase: completed ? 'finished' : 'ended-without-result',
			failureReason: completed ? null : session.failure_reason,
			result:
				completed && session.result
					? { eventId: session.result.event_id, text: session.result.text }
					: null,
			carriesLastOutput: newest,
		})
	})
	return rows
}

const SESSION_END_ACTIONS: Record<string, SessionRowPhase> = {
	session_completed: 'finished',
	session_failed: 'ended-without-result',
	session_timeout: 'ended-without-result',
	session_stopped: 'ended-without-result',
}

function initiatedFrom(event: EventResponse): SessionTimelineRow['object'] {
	const block = (event.data as { initiated_from?: unknown } | null)?.initiated_from as
		| { object_id?: unknown; object_title?: unknown; object_type?: unknown }
		| undefined
	if (!block || typeof block.object_id !== 'string') return null
	return {
		id: block.object_id,
		title: typeof block.object_title === 'string' ? block.object_title : '',
		type: typeof block.object_type === 'string' ? block.object_type : 'task',
	}
}

/**
 * A raw session event (a flow page folds these in). Only an ending is a row; a failed session
 * names its object when the event says which one. Returns null for any other session event.
 */
export function sessionEventToRow(event: EventResponse): SessionTimelineRow | null {
	if (event.entityType !== 'session') return null
	const phase = SESSION_END_ACTIONS[event.action]
	if (!phase) return null
	const reason = (event.data as { failure_reason?: { human_message?: unknown } } | null)
		?.failure_reason?.human_message
	return {
		kind: 'session',
		key: `session-event-${event.id}`,
		time: event.createdAt,
		agentId: event.actorId,
		sessionId: event.entityId,
		phase,
		failureReason: typeof reason === 'string' && reason ? reason : null,
		result: null,
		object: initiatedFrom(event),
		carriesLastOutput: false,
		logsKept: false,
	}
}

export const SESSION_ROW_SENTENCE: Record<SessionRowPhase, string> = {
	get live() {
		return i18n.t('leftovers:mergechat.sessionRow.live')
	},
	get started() {
		return i18n.t('leftovers:mergechat.sessionRow.started')
	},
	get finished() {
		return i18n.t('leftovers:mergechat.sessionRow.finished')
	},
	get 'ended-without-result'() {
		return i18n.t('leftovers:mergechat.sessionRow.endedWithoutResult')
	},
}
