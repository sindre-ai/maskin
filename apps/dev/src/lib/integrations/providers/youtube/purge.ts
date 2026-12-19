import type { Database } from '@maskin/db'
import { integrations, sessionLogs, sessions } from '@maskin/db/schema'
import { and, asc, eq, inArray, isNull, lt, notInArray, or, sql } from 'drizzle-orm'
import { logger } from '../../../logger'
import { purgeYoutubeCache } from './cache'

/**
 * Clearing YouTube data we hold once the grant is gone (policy items P1 to P4). Two places hold
 * it: the in-memory read cache, and session logs, where a youtube__ tool result sits in the log
 * line of the session that called it.
 *
 * Sessions still moving (pending, starting, running, snapshotting) are never touched: a live
 * session owns its log stream. Paused and finished sessions are fair game.
 *
 * A log line counts as YouTube data when it contains youtube__ (every tool name starts with it).
 * strpos, not LIKE: an underscore is a LIKE wildcard.
 */
const LIVE_SESSION_STATUSES = sql`('pending', 'starting', 'running', 'snapshotting')`
const LIVE_STATUSES = ['pending', 'starting', 'running', 'snapshotting']
const YOUTUBE_MARKER = 'youtube__'
const RETENTION_DAYS = 30

/** Interactive sessions the retention sweep checks per slice, and slices per hourly run. */
const SWEEP_SLICE = 250
const SWEEP_SLICES_PER_RUN = 8
/** Sessions in a workspace with no active integration that one run may empty. */
const INACTIVE_PURGE_SESSIONS_PER_RUN = 500

export interface YoutubePurgeTarget {
	integrationId: string
	workspaceId: string
}

/**
 * Delete ALL logs of every session in the workspace that is not live and has a youtube__ line.
 * Whole sessions go, not only the matching lines: the text around a tool result quotes it.
 */
export async function purgeYoutubeSessionLogs(db: Database, workspaceId: string): Promise<number> {
	const rows = await db.execute(sql`
		DELETE FROM session_logs
		WHERE session_id IN (
			SELECT s.id FROM sessions s
			WHERE s.workspace_id = ${workspaceId}
				AND s.status NOT IN ${LIVE_SESSION_STATUSES}
				AND EXISTS (
					SELECT 1 FROM session_logs l
					WHERE l.session_id = s.id AND strpos(l.content, ${YOUTUBE_MARKER}) > 0
				)
		)
		RETURNING id
	`)
	return rows.length
}

/**
 * Cache first, then logs. Each part has its own try block so a failing log delete never leaves
 * cached channel data behind. Never throws: the caller is a disconnect or a failed token.
 */
export async function purgeYoutubeData(db: Database, target: YoutubePurgeTarget): Promise<void> {
	try {
		purgeYoutubeCache(target.integrationId)
	} catch (err) {
		logger.warn('YouTube cache purge failed', {
			integrationId: target.integrationId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
	try {
		const deleted = await purgeYoutubeSessionLogs(db, target.workspaceId)
		logger.info('YouTube session logs purged', {
			integrationId: target.integrationId,
			workspaceId: target.workspaceId,
			deleted,
		})
	} catch (err) {
		logger.warn('YouTube session log purge failed', {
			integrationId: target.integrationId,
			workspaceId: target.workspaceId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * The hourly sweep, called from SessionManager.pruneSessionLogs. Candidates are limited to
 * workspaces that have a youtube integration row, so the log scan never reaches other
 * workspaces. For sessions that are not live and contain a youtube__ line:
 *  - logs older than 30 days go, interactive sessions included (the general sweep exempts them);
 *  - every log goes when the workspace no longer has an active youtube integration.
 * Interactive sessions without a youtube__ line are never touched.
 *
 * Both halves are bounded so one run cannot hold a connection past the query timeout. The
 * previous single statement scanned the whole session_logs table (6.4M rows in production)
 * every hour, timed out at 45 s, and repeated forever: Sentry "DB query got no response".
 * The general prune already deletes old logs of non-interactive sessions and marks them, so
 * only interactive sessions can still hold logs past the cutoff; each one is checked once
 * and marked (youtube_logs_pruned_at), which keeps steady state to the sessions that crossed
 * the cutoff since the last run.
 */
export async function sweepYoutubeSessionLogs(
	db: Database,
	now: Date = new Date(),
): Promise<number> {
	const cutoff = new Date(now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000)
	let deleted = 0

	const inactiveWorkspaces = db
		.select({ id: integrations.workspaceId })
		.from(integrations)
		.where(eq(integrations.provider, 'youtube'))
	const activeWorkspaces = db
		.select({ id: integrations.workspaceId })
		.from(integrations)
		.where(and(eq(integrations.provider, 'youtube'), eq(integrations.status, 'active')))

	// 1. Workspaces that no longer hold an active youtube integration: every log of a
	// non-live session that used a youtube tool goes, whatever its age. The disconnect path
	// already empties a workspace when the grant goes; this is the safety net for a purge
	// that never ran. Bounded by sessions per run, so a backlog cannot time the query out.
	const deadSessions = await db
		.select({ id: sessions.id })
		.from(sessions)
		.where(
			and(
				inArray(sessions.workspaceId, inactiveWorkspaces),
				notInArray(sessions.workspaceId, activeWorkspaces),
				notInArray(sessions.status, LIVE_STATUSES),
				sql`EXISTS (
					SELECT 1 FROM session_logs l
					WHERE l.session_id = ${sessions.id} AND strpos(l.content, ${YOUTUBE_MARKER}) > 0
				)`,
			),
		)
		.limit(INACTIVE_PURGE_SESSIONS_PER_RUN)
	if (deadSessions.length > 0) {
		const rows = await db
			.delete(sessionLogs)
			.where(
				inArray(
					sessionLogs.sessionId,
					deadSessions.map((row) => row.id),
				),
			)
			.returning({ id: sessionLogs.id })
		deleted += rows.length
	}

	// 2. Retention inside workspaces that still hold an active integration. Old logs of
	// non-interactive sessions are already gone (the general prune deleted and marked them),
	// so only interactive sessions remain. Each slice is checked once and marked.
	for (let slice = 0; slice < SWEEP_SLICES_PER_RUN; slice++) {
		const candidates = await db
			.select({ id: sessions.id })
			.from(sessions)
			.where(
				and(
					inArray(sessions.workspaceId, activeWorkspaces),
					eq(sessions.interactive, true),
					notInArray(sessions.status, LIVE_STATUSES),
					isNull(sessions.youtubeLogsPrunedAt),
					or(
						lt(sessions.completedAt, cutoff),
						and(isNull(sessions.completedAt), lt(sessions.createdAt, cutoff)),
					),
				),
			)
			.orderBy(asc(sessions.completedAt))
			.limit(SWEEP_SLICE)
		if (candidates.length === 0) break

		const ids = candidates.map((row) => row.id)
		const holding = await db
			.selectDistinct({ id: sessionLogs.sessionId })
			.from(sessionLogs)
			.where(
				and(
					inArray(sessionLogs.sessionId, ids),
					lt(sessionLogs.createdAt, cutoff),
					sql`strpos(${sessionLogs.content}, ${YOUTUBE_MARKER}) > 0`,
				),
			)
		if (holding.length > 0) {
			const rows = await db
				.delete(sessionLogs)
				.where(
					and(
						inArray(
							sessionLogs.sessionId,
							holding.map((row) => row.id),
						),
						lt(sessionLogs.createdAt, cutoff),
					),
				)
				.returning({ id: sessionLogs.id })
			deleted += rows.length
		}

		// Mark the whole slice, sessions with no youtube line included: that is what keeps
		// the next run from reading them again. A delete that throws above leaves the slice
		// unmarked, and the next run picks it up.
		await db.update(sessions).set({ youtubeLogsPrunedAt: now }).where(inArray(sessions.id, ids))
		if (candidates.length < SWEEP_SLICE) break
	}

	return deleted
}
