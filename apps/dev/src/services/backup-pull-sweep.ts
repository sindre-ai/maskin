/**
 * backup-pull-sweep.ts — the backup pull behind the event triggers.
 *
 * Event triggers stay the main path. They fire on a status change and nothing else, so a task
 * whose session died (a usage limit, a deploy, a crash) or whose trigger never fired sits in its
 * status with nobody on it. Every 30 minutes this sweep, in code and with no agent session of its
 * own, looks for tasks that are stalled:
 *   - in_progress, driven by an agent                -> that agent (the driver)
 *   - in_review                                      -> the Code Reviewer
 *   - validated (approved, waiting for the merge)    -> the CTO, who holds the merge seat
 * and starts one session on the oldest first. A queue with nothing in it starts nothing.
 *
 * A task counts as stalled when all of these hold:
 *   - it has not changed, and no session on it has ended, in the last STALL_GRACE_MS (the event
 *     trigger, the comment dispatcher and the restart of task-session-restart.ts get first go);
 *   - no session on it is live (sessions.initiated_from_object_id, or objects.active_session_id
 *     pointing at a live one);
 *   - fewer than MAX_BACKUP_PULLS_PER_DAY backup pulls were started on it in the last day in that
 *     status. At the cap the task gets one comment mentioning the CTO and nothing more is started.
 *
 * Caps: at most MAX_STARTS_PER_TICK sessions in one tick, and the Code Reviewer is never given
 * more than REVIEW_CAP live sessions at once (what it already runs counts).
 *
 * "PRs approved but unmerged" is read from the task: validated is the status a task has between
 * the Code Reviewer's approval and the merge, so no GitHub call is made from the server.
 *
 * Killswitch env FEATURE_BACKUP_PULL=0. Default ON. Only agents found by name in the task's own
 * workspace are started (Code Reviewer, CTO); a workspace without them is skipped for that lane.
 */

import { and, sql as drizzleSql, eq } from 'drizzle-orm'

import type { Database } from '@maskin/db'
import { events, actors, objects, workspaceMembers } from '@maskin/db/schema'

import { postComment } from '../lib/comments'
import { logger } from '../lib/logger'
import { track } from './dispatch-inflight'
import { SessionNotAdmittedError } from './self-start-limits'
import { TERMINAL_STATUSES, startSession } from './session-lifecycle'

export const BACKUP_PULL_KILLSWITCH_ENV_VAR = 'FEATURE_BACKUP_PULL'
export const BACKUP_PULL_INTERVAL_MS = 30 * 60_000
/** A task that changed, or had a session end, more recently than this is left to the event path. */
export const STALL_GRACE_MS = 20 * 60_000
/** Sessions the Code Reviewer may have live at once, counting what it already runs. */
export const REVIEW_CAP = 2
export const MAX_STARTS_PER_TICK = 5
/** Backup pulls on one task, in one status, in the last day, before the sweep stops and says so. */
export const MAX_BACKUP_PULLS_PER_DAY = 2
export const BACKUP_PULL_CAPPED_ACTION = 'backup_pull_capped'
export const CODE_REVIEWER_NAME = 'Code Reviewer'
export const CTO_NAME = 'CTO'
const CANDIDATE_LIMIT = 100

export type Lane = 'in_progress' | 'in_review' | 'validated'

export type Candidate = {
	taskId: string
	taskTitle: string | null
	workspaceId: string
	status: Lane
	driver: string | null
	driverIsAgent: boolean
	pullsToday: number
}

export type Plan = { candidate: Candidate; actorId: string }

/** The agent that picks a stalled task up, by lane. Null when the lane has no agent to start. */
export function agentForLane(
	candidate: Pick<Candidate, 'status' | 'driver' | 'driverIsAgent'>,
	agents: { reviewerId: string | null; ctoId: string | null },
): string | null {
	if (candidate.status === 'in_progress') {
		return candidate.driverIsAgent ? candidate.driver : null
	}
	if (candidate.status === 'in_review') return agents.reviewerId
	return agents.ctoId
}

/**
 * Which candidates to start now. `candidates` must be oldest first. Capped candidates are not
 * returned (the caller reports them), and the Code Reviewer is held to REVIEW_CAP live sessions
 * counting `reviewerLive` and what this call already picked.
 */
export function pickStarts(
	candidates: Candidate[],
	agentsByWorkspace: Map<string, { reviewerId: string | null; ctoId: string | null }>,
	reviewerLive: Map<string, number>,
	limit: number = MAX_STARTS_PER_TICK,
): { starts: Plan[]; capped: Candidate[] } {
	const starts: Plan[] = []
	const capped: Candidate[] = []
	const live = new Map(reviewerLive)
	const picked = new Set<string>()
	for (const candidate of candidates) {
		if (candidate.pullsToday >= MAX_BACKUP_PULLS_PER_DAY) {
			capped.push(candidate)
			continue
		}
		if (starts.length >= limit || picked.has(candidate.taskId)) continue
		const agents = agentsByWorkspace.get(candidate.workspaceId) ?? {
			reviewerId: null,
			ctoId: null,
		}
		const actorId = agentForLane(candidate, agents)
		if (!actorId) continue
		if (candidate.status === 'in_review') {
			const running = live.get(actorId) ?? 0
			if (running >= REVIEW_CAP) continue
			live.set(actorId, running + 1)
		}
		picked.add(candidate.taskId)
		starts.push({ candidate, actorId })
	}
	return { starts, capped }
}

export function backupPullPrompt(candidate: Candidate): string {
	const title = candidate.taskTitle ?? 'untitled'
	const base = `The task "${title}" (${candidate.taskId}) has sat in ${candidate.status} with no session on it. No person asked for this run: the platform's backup pull started it, because the event that should have started you was missed or the earlier session ended early.`
	if (candidate.status === 'in_review') {
		return `${base}

Read the task, its comments and its pull request, then review it as you normally would. If someone has already reviewed it, say so on the task and stop.`
	}
	if (candidate.status === 'validated') {
		return `${base}

The task is approved and waiting for the merge. Read the pull request and its checks and merge it if your rules allow, or comment on the task with what is stopping it.`
	}
	return `${base}

Read the task and its comments, find what already exists (branch, pull request, last comment) and continue from there instead of starting over. Do not end your turn on a promise: finish the work and move the task to in_review, or comment on the task with what blocks you.`
}

export class BackupPullSweep {
	private timer: NodeJS.Timeout | null = null
	private running = false

	constructor(
		private db: Database,
		private env: NodeJS.ProcessEnv = process.env,
	) {}

	/** Start the interval. Idempotent. */
	start(): void {
		if (this.timer) return
		this.timer = setInterval(() => {
			track(this.sweep()).catch((err) =>
				logger.error('BackupPullSweep tick failed', { error: String(err) }),
			)
		}, BACKUP_PULL_INTERVAL_MS)
		this.timer.unref?.()
		logger.info('BackupPullSweep started', { intervalMs: BACKUP_PULL_INTERVAL_MS })
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer)
			this.timer = null
		}
	}

	/** Public for tests; normally called by the interval. Returns how many sessions it started. */
	async sweep(now: Date = new Date()): Promise<number> {
		if (this.env[BACKUP_PULL_KILLSWITCH_ENV_VAR] === '0') return 0
		if (this.running) return 0
		this.running = true
		try {
			const candidates = await this.findCandidates(now)
			if (candidates.length === 0) return 0

			const workspaceIds = [...new Set(candidates.map((c) => c.workspaceId))]
			const agents = await this.findAgents(workspaceIds)
			const reviewerLive = await this.reviewerLiveCounts(
				[...agents.values()].flatMap((a) => (a.reviewerId ? [a.reviewerId] : [])),
			)
			const { starts, capped } = pickStarts(candidates, agents, reviewerLive)

			for (const candidate of capped) {
				await this.reportCap(candidate, agents.get(candidate.workspaceId)?.ctoId ?? null).catch(
					(err) =>
						logger.error('BackupPullSweep.reportCap failed', {
							taskId: candidate.taskId,
							error: String(err),
						}),
				)
			}

			let started = 0
			for (const plan of starts) {
				const ok = await this.startOne(plan).catch((err) => {
					logger.error('BackupPullSweep.startOne failed', {
						taskId: plan.candidate.taskId,
						error: String(err),
					})
					return false
				})
				if (ok) started++
			}
			if (started > 0) logger.info('BackupPullSweep started sessions', { started })
			return started
		} finally {
			this.running = false
		}
	}

	/** Stalled tasks, oldest change first. Pure read; the checks that decide are all in the WHERE. */
	private async findCandidates(now: Date): Promise<Candidate[]> {
		const cutoff = new Date(now.getTime() - STALL_GRACE_MS)
		const dayAgo = new Date(now.getTime() - 24 * 60 * 60_000)
		const terminal = drizzleSql.join(
			TERMINAL_STATUSES.map((s) => drizzleSql`${s}`),
			drizzleSql`, `,
		)
		const rows = (await this.db.execute(drizzleSql`
			SELECT o.id AS "taskId", o.title AS "taskTitle", o.workspace_id AS "workspaceId",
				o.status AS "status", o.driver AS "driver",
				COALESCE(a.type = 'agent', false) AS "driverIsAgent",
				(
					SELECT count(*)::int FROM sessions p
					WHERE p.initiated_from_object_id = o.id
					AND p.config -> 'backup_pull' ->> 'status' = o.status
					AND p.created_at > ${dayAgo.toISOString()}::timestamptz
				) AS "pullsToday"
			FROM objects o
			LEFT JOIN actors a ON a.id = o.driver
			WHERE o.type = 'task'
			AND o.status IN ('in_progress', 'in_review', 'validated')
			AND o.updated_at <= ${cutoff.toISOString()}::timestamptz
			AND (o.status <> 'in_progress' OR a.type = 'agent')
			AND NOT EXISTS (
				SELECT 1 FROM sessions s
				WHERE s.initiated_from_object_id = o.id
				AND (s.status NOT IN (${terminal}) OR s.completed_at > ${cutoff.toISOString()}::timestamptz OR s.updated_at > ${cutoff.toISOString()}::timestamptz)
			)
			AND (
				o.active_session_id IS NULL
				OR NOT EXISTS (
					SELECT 1 FROM sessions l
					WHERE l.id = o.active_session_id AND l.status NOT IN (${terminal})
				)
			)
			ORDER BY o.updated_at ASC
			LIMIT ${CANDIDATE_LIMIT}
		`)) as unknown as Array<Candidate>
		return rows
	}

	/** The Code Reviewer and CTO of each workspace, found by name among its members. */
	private async findAgents(
		workspaceIds: string[],
	): Promise<Map<string, { reviewerId: string | null; ctoId: string | null }>> {
		const rows = await this.db
			.select({
				workspaceId: workspaceMembers.workspaceId,
				actorId: actors.id,
				name: actors.name,
			})
			.from(workspaceMembers)
			.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
			.where(
				and(
					eq(actors.type, 'agent'),
					drizzleSql`${workspaceMembers.workspaceId} IN (${drizzleSql.join(
						workspaceIds.map((id) => drizzleSql`${id}::uuid`),
						drizzleSql`, `,
					)})`,
					drizzleSql`${actors.name} IN (${CODE_REVIEWER_NAME}, ${CTO_NAME})`,
				),
			)
			.orderBy(actors.createdAt)
		const byWorkspace = new Map<string, { reviewerId: string | null; ctoId: string | null }>()
		for (const row of rows) {
			const entry = byWorkspace.get(row.workspaceId) ?? { reviewerId: null, ctoId: null }
			if (row.name === CODE_REVIEWER_NAME && !entry.reviewerId) entry.reviewerId = row.actorId
			if (row.name === CTO_NAME && !entry.ctoId) entry.ctoId = row.actorId
			byWorkspace.set(row.workspaceId, entry)
		}
		return byWorkspace
	}

	/** Live sessions per reviewer actor, whatever they are running. */
	private async reviewerLiveCounts(reviewerIds: string[]): Promise<Map<string, number>> {
		const counts = new Map<string, number>()
		if (reviewerIds.length === 0) return counts
		const terminal = drizzleSql.join(
			TERMINAL_STATUSES.map((s) => drizzleSql`${s}`),
			drizzleSql`, `,
		)
		const rows = (await this.db.execute(drizzleSql`
			SELECT actor_id AS "actorId", count(*)::int AS "live"
			FROM sessions
			WHERE actor_id IN (${drizzleSql.join(
				reviewerIds.map((id) => drizzleSql`${id}::uuid`),
				drizzleSql`, `,
			)})
			AND status NOT IN (${terminal})
			GROUP BY actor_id
		`)) as unknown as Array<{ actorId: string; live: number }>
		for (const row of rows) counts.set(row.actorId, row.live)
		return counts
	}

	private async startOne({ candidate, actorId }: Plan): Promise<boolean> {
		// Two server copies run this sweep. The lock is held to the end of the transaction, and the
		// recheck inside it sees whatever the winner started.
		return this.db.transaction(async (tx) => {
			const [lock] = (await tx.execute(
				drizzleSql`SELECT pg_try_advisory_xact_lock(hashtext(${`backup-pull:${candidate.taskId}`})) AS locked`,
			)) as unknown as Array<{ locked: boolean } | undefined>
			if (!lock?.locked) return false

			const terminal = drizzleSql.join(
				TERMINAL_STATUSES.map((s) => drizzleSql`${s}`),
				drizzleSql`, `,
			)
			const [still] = (await tx.execute(drizzleSql`
				SELECT o.status AS "status" FROM objects o
				WHERE o.id = ${candidate.taskId}
				AND NOT EXISTS (
					SELECT 1 FROM sessions s
					WHERE s.initiated_from_object_id = o.id AND s.status NOT IN (${terminal})
				)
			`)) as unknown as Array<{ status: string } | undefined>
			if (!still || still.status !== candidate.status) return false

			const handle = await startSession({
				workspaceId: candidate.workspaceId,
				actorId,
				callerKind: 'internal',
				actionPrompt: backupPullPrompt(candidate),
				config: { backup_pull: { status: candidate.status } },
				initiatedFromObjectId: candidate.taskId,
			}).catch((err) => {
				// The self-start gate (cap in a row, back-off, daily budget) says no: not an error.
				if (err instanceof SessionNotAdmittedError) return null
				throw err
			})
			if (!handle) return false

			await tx.insert(events).values({
				workspaceId: candidate.workspaceId,
				actorId,
				action: 'backup_pull_started',
				entityType: 'task',
				entityId: candidate.taskId,
				data: { status: candidate.status, sessionId: handle.sessionId },
			})
			await this.db
				.update(objects)
				.set({ activeSessionId: handle.sessionId })
				.where(
					and(eq(objects.id, candidate.taskId), drizzleSql`${objects.activeSessionId} IS NULL`),
				)
			return true
		})
	}

	/** One comment per task per day when the cap is reached, mentioning the CTO. */
	private async reportCap(candidate: Candidate, ctoId: string | null): Promise<void> {
		const dayAgo = new Date(Date.now() - 24 * 60 * 60_000)
		const [already] = (await this.db.execute(drizzleSql`
			SELECT id FROM events
			WHERE action = ${BACKUP_PULL_CAPPED_ACTION}
			AND entity_id = ${candidate.taskId}
			AND created_at > ${dayAgo.toISOString()}::timestamptz
			LIMIT 1
		`)) as unknown as Array<{ id: number } | undefined>
		if (already) return

		const authorId = ctoId ?? candidate.driver
		if (!authorId) return
		await this.db.insert(events).values({
			workspaceId: candidate.workspaceId,
			actorId: authorId,
			action: BACKUP_PULL_CAPPED_ACTION,
			entityType: 'task',
			entityId: candidate.taskId,
			data: { status: candidate.status, pulls: candidate.pullsToday },
		})
		await postComment(this.db, {
			workspaceId: candidate.workspaceId,
			actorId: authorId,
			entityId: candidate.taskId,
			content: `${ctoId ? '@CTO ' : ''}This task has sat in ${candidate.status} with no session on it, and the platform's backup pull has started ${candidate.pullsToday} sessions on it today without it moving. It will not start more today. Someone needs to look at what is stopping it.`,
			mentions: ctoId ? [ctoId] : undefined,
			attention: 4,
		})
	}
}
