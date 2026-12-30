/**
 * stalled-work.ts — the backup pull behind the event triggers, for any kind of work.
 *
 * Event triggers stay the main path. They fire on a status change and nothing else, so an object
 * whose session died (a usage limit, a deploy, a crash) or whose trigger never fired sits in its
 * status with nobody on it. This module, in code and with no agent session of its own, finds that
 * work and starts one session on the oldest first. An empty queue starts nothing.
 *
 * What counts as stalled is a table, LANES. One row says: this object type, in this status, left
 * alone for this long, is picked up by this agent (the object's driver, or whoever holds a role),
 * within these caps. A new kind of work is a new row, not new code. Today's rows:
 *   - task in_progress, session ended early  -> its driver, as the same agent, resuming the work
 *   - task in_progress, nobody on it         -> its driver
 *   - task in_review                         -> the agent with the reviewer role, at most REVIEW_CAP live
 *   - task validated (approved, unmerged)    -> the agent with the merger role
 *   - bet active                             -> its driver
 * The agent is found by role (actors.metadata.roles, see lib/actor-roles.ts), never by name. A
 * lane whose role nobody holds starts nothing and logs one warning per tick.
 *
 * An object is stalled in a lane when all of these hold:
 *   - it has not changed, and no session on it has ended, for the lane's idleMs (the event
 *     trigger, the comment dispatcher and the continuation get first go);
 *   - no session on it is live (sessions.initiated_from_object_id, or objects.active_session_id
 *     pointing at a live one);
 *   - fewer than lane.maxPerDay pulls were started on it in the last day in that status. At the cap
 *     the lane's onCapped decides: block the task, comment once a day, or stay quiet.
 *
 * Caps: at most MAX_STARTS_PER_TICK sessions in one tick; a lane with liveCap never gives its agent
 * more live sessions than that (what it already runs counts). Every start goes through
 * startSession(), so the self-start cap, back-off and daily budget in self-start-limits.ts apply.
 *
 * Who runs it. The server runs it every 30 minutes for every workspace that has no stalled_work
 * trigger. A workspace can instead run it as a cron trigger with the handler stalled_work
 * (services/trigger-handlers/stalled-work.ts): it then shows in the trigger list with its schedule
 * and last run, and the server timer leaves that workspace alone.
 *
 * Killswitch env FEATURE_BACKUP_PULL=0 stops everything. A lane may have its own, for example
 * FEATURE_TASK_SESSION_RESTART=0 stops the resume lane only. Default ON.
 */

import { and, sql as drizzleSql, eq } from 'drizzle-orm'

import type { Database } from '@maskin/db'
import { events, actors, objects, workspaceMembers } from '@maskin/db/schema'

import { MERGER_ROLE, REVIEWER_ROLE, hasRole } from '../lib/actor-roles'
import { postComment } from '../lib/comments'
import { recordEvent } from '../lib/events/record-event'
import { PlanCapExceededError } from '../lib/llm-routing'
import { logger } from '../lib/logger'
import { track } from './dispatch-inflight'
import { planRetry } from './retry-prompt'
import { SessionNotAdmittedError } from './self-start-limits'
import { TERMINAL_STATUSES, startSession } from './session-lifecycle'

export const STALLED_WORK_KILLSWITCH_ENV_VAR = 'FEATURE_BACKUP_PULL'
export const TASK_RESTART_KILLSWITCH_ENV_VAR = 'FEATURE_TASK_SESSION_RESTART'
export const STALLED_WORK_INTERVAL_MS = 30 * 60_000
/** The handler name a workspace's cron trigger uses to run this sweep itself. */
export const STALLED_WORK_HANDLER = 'stalled_work'
/** Sessions the reviewer may have live at once, counting what it already runs. */
export const REVIEW_CAP = 2
export const MAX_STARTS_PER_TICK = 5
/** One pass may take this long before the guard is released. */
export const SWEEP_TIMEOUT_MS = 10 * 60_000
export const STALLED_WORK_CAPPED_ACTION = 'stalled_work_capped'
export const STALLED_WORK_STARTED_ACTION = 'stalled_work_started'
/** Marks the status event of the move to blocked at the cap; a person's or agent's own change carries no such key. */
export const STALLED_WORK_EVENT_SOURCE = 'stalled-work'
const CANDIDATE_LIMIT = 100
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

export type Pickup = { kind: 'driver' } | { kind: 'role'; role: string }

export type Lane = {
	name: string
	objectType: string
	status: string
	/** Left alone this long (no change, no session ended) before it counts as stalled. */
	idleMs: number
	pickup: Pickup
	/** Live sessions the picked agent may have at once, across everything it runs. */
	liveCap?: number
	/** Pulls on one object, in this status, in the last day, before the lane stops. */
	maxPerDay: number
	/** At the cap: block the task (tasks only), comment once a day, or say nothing. */
	onCapped: 'block' | 'comment' | 'none'
	/**
	 * Only an object whose driver's trigger session completed inside this window, started again as
	 * the same agent from that session's saved folder, with what ended it in the prompt.
	 */
	resume?: { windowMs: number }
	/** Extra killswitch env var for this lane alone. */
	killswitch?: string
}

export const LANES: readonly Lane[] = [
	{
		name: 'task_ended_early',
		objectType: 'task',
		status: 'in_progress',
		idleMs: 3 * MINUTE,
		pickup: { kind: 'driver' },
		maxPerDay: 2,
		onCapped: 'block',
		resume: { windowMs: HOUR },
		killswitch: TASK_RESTART_KILLSWITCH_ENV_VAR,
	},
	{
		name: 'task_in_progress',
		objectType: 'task',
		status: 'in_progress',
		idleMs: 20 * MINUTE,
		pickup: { kind: 'driver' },
		maxPerDay: 2,
		onCapped: 'block',
	},
	{
		name: 'task_in_review',
		objectType: 'task',
		status: 'in_review',
		idleMs: 20 * MINUTE,
		pickup: { kind: 'role', role: REVIEWER_ROLE },
		liveCap: REVIEW_CAP,
		maxPerDay: 2,
		onCapped: 'comment',
	},
	{
		name: 'task_validated',
		objectType: 'task',
		status: 'validated',
		idleMs: 20 * MINUTE,
		pickup: { kind: 'role', role: MERGER_ROLE },
		maxPerDay: 2,
		onCapped: 'comment',
	},
	{
		name: 'bet_active',
		objectType: 'bet',
		status: 'active',
		idleMs: 12 * HOUR,
		pickup: { kind: 'driver' },
		maxPerDay: 1,
		onCapped: 'none',
	},
]

export type Candidate = {
	lane: Lane
	objectId: string
	title: string | null
	workspaceId: string
	driver: string | null
	driverIsAgent: boolean
	pullsToday: number
	updatedAt: Date | string
	lastSessionId: string | null
	lastTriggerId: string | null
}

export type RoleAgent = { id: string; name: string }
/** Per workspace: the agent that holds each role. */
export type RoleAgents = Map<string, Map<string, RoleAgent>>

export type Plan = { candidate: Candidate; actorId: string }

/** The agent that picks a stalled object up, by the lane's rule. Null when nobody can. */
export function agentForCandidate(
	candidate: Pick<Candidate, 'lane' | 'driver' | 'driverIsAgent' | 'workspaceId'>,
	roleAgents: RoleAgents,
): string | null {
	const { pickup } = candidate.lane
	if (pickup.kind === 'driver') return candidate.driverIsAgent ? candidate.driver : null
	return roleAgents.get(candidate.workspaceId)?.get(pickup.role)?.id ?? null
}

/**
 * Which candidates to start now. `candidates` must be oldest first. Capped candidates are not
 * returned in `starts` (the caller reports them). A lane with liveCap holds its agent to that many
 * live sessions, counting `agentLive` and what this call already picked.
 */
export function pickStarts(
	candidates: Candidate[],
	roleAgents: RoleAgents,
	agentLive: Map<string, number>,
	limit: number = MAX_STARTS_PER_TICK,
): { starts: Plan[]; capped: Candidate[] } {
	const starts: Plan[] = []
	const capped: Candidate[] = []
	const cappedIds = new Set<string>()
	const live = new Map(agentLive)
	const picked = new Set<string>()
	for (const candidate of candidates) {
		if (candidate.pullsToday >= candidate.lane.maxPerDay) {
			if (!cappedIds.has(candidate.objectId)) capped.push(candidate)
			cappedIds.add(candidate.objectId)
			continue
		}
		if (starts.length >= limit || picked.has(candidate.objectId)) continue
		const actorId = agentForCandidate(candidate, roleAgents)
		if (!actorId) continue
		const { liveCap } = candidate.lane
		if (liveCap !== undefined) {
			const running = live.get(actorId) ?? 0
			if (running >= liveCap) continue
			live.set(actorId, running + 1)
		}
		picked.add(candidate.objectId)
		starts.push({ candidate, actorId })
	}
	return { starts, capped }
}

export function stalledWorkPrompt(candidate: Candidate, attempt?: number): string {
	const { lane } = candidate
	const title = candidate.title ?? 'untitled'
	const base = `The ${lane.objectType} "${title}" (${candidate.objectId}) has sat in ${lane.status} with no session on it. No person asked for this run: the platform's backup pull started it, because the event that should have started you was missed or the earlier session ended early.`
	if (lane.resume) {
		return `Your earlier session on the ${lane.objectType} "${title}" (${candidate.objectId}) ended while it is still in ${lane.status}. This is automatic restart ${attempt ?? 1} of ${lane.maxPerDay} today.

Read it and its comments, find what already exists (branch, pull request, last comment), and continue from there instead of starting over. Do not end your turn on a promise: finish the work and move the task to in_review, or move it to blocked with a comment saying what you need.`
	}
	if (lane.objectType === 'bet') {
		return `${base}

Read the bet, its tasks, its next step and its latest comments. Do the next thing that moves it, or write one comment saying what stops it and who can clear it. Do not end your turn on a promise.`
	}
	if (lane.status === 'in_review') {
		return `${base}

Read the task, its comments and its pull request, then review it as you normally would. If someone has already reviewed it, say so on the task and stop.`
	}
	if (lane.status === 'validated') {
		return `${base}

The task is approved and waiting for the merge. Read the pull request and its checks and merge it if your rules allow, or comment on the task with what is stopping it.`
	}
	return `${base}

Read the task and its comments, find what already exists (branch, pull request, last comment) and continue from there instead of starting over. Do not end your turn on a promise: finish the work and move the task to in_review, or comment on the task with what blocks you.`
}

export type SweepScope = {
	/** Only this workspace: the run of its stalled_work trigger. Without it, every workspace with no such trigger. */
	workspaceId?: string
}

export class StalledWorkSweep {
	private timer: NodeJS.Timeout | null = null
	private running = false

	constructor(
		private db: Database,
		private env: NodeJS.ProcessEnv = process.env,
		private lanes: readonly Lane[] = LANES,
	) {}

	/** Start the interval. Idempotent. */
	start(): void {
		if (this.timer) return
		this.timer = setInterval(() => {
			track(this.sweep()).catch((err) =>
				logger.error('StalledWorkSweep tick failed', { error: String(err) }),
			)
		}, STALLED_WORK_INTERVAL_MS)
		this.timer.unref?.()
		logger.info('StalledWorkSweep started', { intervalMs: STALLED_WORK_INTERVAL_MS })
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer)
			this.timer = null
		}
	}

	/** Public for tests and the trigger handler; the timer calls it with no scope. Returns how many sessions it started. */
	async sweep(now: Date = new Date(), scope: SweepScope = {}): Promise<number> {
		if (this.env[STALLED_WORK_KILLSWITCH_ENV_VAR] === '0') return 0
		if (this.running) return 0
		this.running = true
		// Bound the whole pass: one await that never settles must not pin the flag for ever
		// (docs/pitfalls/reentrancy-flag-no-timeout.md). The hung pass carries on detached.
		let timer: NodeJS.Timeout | undefined
		const pass = this.pass(now, scope)
		pass.catch(() => undefined)
		try {
			return await Promise.race([
				pass,
				new Promise<number>((resolve) => {
					timer = setTimeout(() => {
						logger.error('StalledWorkSweep pass timed out, releasing the guard')
						resolve(0)
					}, SWEEP_TIMEOUT_MS)
				}),
			])
		} finally {
			if (timer) clearTimeout(timer)
			this.running = false
		}
	}

	private async pass(now: Date, scope: SweepScope): Promise<number> {
		const candidates = await this.findCandidates(now, scope)
		if (candidates.length === 0) return 0

		const workspaceIds = [...new Set(candidates.map((c) => c.workspaceId))]
		const roleAgents = await this.findRoleAgents(workspaceIds)
		this.warnMissingRoles(candidates, roleAgents)
		const agentLive = await this.liveCounts(
			candidates.flatMap((c) => {
				const id = c.lane.liveCap !== undefined ? agentForCandidate(c, roleAgents) : null
				return id ? [id] : []
			}),
		)
		const { starts, capped } = pickStarts(candidates, roleAgents, agentLive)

		for (const candidate of capped) {
			await this.reportCap(candidate, roleAgents).catch((err) =>
				logger.error('StalledWorkSweep.reportCap failed', {
					objectId: candidate.objectId,
					error: String(err),
				}),
			)
		}

		let started = 0
		// A workspace over its plan cap (trial ended, usage used up) refuses every start the same way,
		// so one refusal skips its other work for the rest of this pass.
		const overCap = new Set<string>()
		for (const plan of starts) {
			if (overCap.has(plan.candidate.workspaceId)) continue
			const ok = await this.startOne(plan).catch((err) => {
				if (err instanceof PlanCapExceededError) {
					// Decided, not failed: the plan limit is expected, so it is info and not an error.
					overCap.add(plan.candidate.workspaceId)
					logger.info('StalledWorkSweep: workspace is over its plan cap, not starting', {
						workspaceId: plan.candidate.workspaceId,
						objectId: plan.candidate.objectId,
						plan: err.plan,
					})
					return false
				}
				logger.error('StalledWorkSweep.startOne failed', {
					objectId: plan.candidate.objectId,
					error: String(err),
				})
				return false
			})
			if (ok) started++
		}
		if (started > 0) logger.info('StalledWorkSweep started sessions', { started })
		return started
	}

	/** Stalled objects of every lane, oldest change first. Pure read; the checks that decide are all in the WHERE. */
	private async findCandidates(now: Date, scope: SweepScope): Promise<Candidate[]> {
		const terminal = drizzleSql.join(
			TERMINAL_STATUSES.map((s) => drizzleSql`${s}`),
			drizzleSql`, `,
		)
		const dayAgo = new Date(now.getTime() - DAY).toISOString()
		const all: Candidate[] = []
		for (const lane of this.lanes) {
			if (lane.killswitch && this.env[lane.killswitch] === '0') continue
			const cutoff = new Date(now.getTime() - lane.idleMs).toISOString()
			const driverOnly =
				lane.pickup.kind === 'driver' ? drizzleSql`AND a.type = 'agent'` : drizzleSql``
			const workspaceCond = scope.workspaceId
				? drizzleSql`AND o.workspace_id = ${scope.workspaceId}::uuid`
				: drizzleSql`AND NOT EXISTS (
						SELECT 1 FROM triggers t
						WHERE t.workspace_id = o.workspace_id AND t.enabled AND t.type = 'cron'
						AND t.config ->> 'handler' = ${STALLED_WORK_HANDLER}
					)`
			const resumeCond = lane.resume
				? drizzleSql`AND ls.id IS NOT NULL AND ls.status = 'completed' AND ls.trigger_id IS NOT NULL
						AND ls.completed_at >= ${new Date(now.getTime() - lane.resume.windowMs).toISOString()}::timestamptz
						AND ls.completed_at <= ${cutoff}::timestamptz`
				: drizzleSql``
			const rows = (await this.db.execute(drizzleSql`
				SELECT o.id AS "objectId", o.title AS "title", o.workspace_id AS "workspaceId",
					o.driver AS "driver", o.updated_at AS "updatedAt",
					COALESCE(a.type = 'agent', false) AS "driverIsAgent",
					ls.id AS "lastSessionId", ls.trigger_id AS "lastTriggerId",
					(
						SELECT count(*)::int FROM sessions p
						WHERE p.initiated_from_object_id = o.id
						AND p.config -> 'stalled_work' ->> 'status' = o.status
						AND p.created_at > ${dayAgo}::timestamptz
					) AS "pullsToday"
				FROM objects o
				LEFT JOIN actors a ON a.id = o.driver
				LEFT JOIN LATERAL (
					SELECT s.id, s.trigger_id, s.status, s.completed_at FROM sessions s
					WHERE s.initiated_from_object_id = o.id AND s.actor_id = o.driver
					ORDER BY s.created_at DESC LIMIT 1
				) ls ON true
				WHERE o.type = ${lane.objectType}
				AND o.status = ${lane.status}
				AND o.updated_at <= ${cutoff}::timestamptz
				${driverOnly}
				${workspaceCond}
				${resumeCond}
				AND NOT EXISTS (
					SELECT 1 FROM sessions s
					WHERE s.initiated_from_object_id = o.id
					AND (s.status NOT IN (${terminal}) OR s.completed_at > ${cutoff}::timestamptz OR s.updated_at > ${cutoff}::timestamptz)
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
			`)) as unknown as Array<Omit<Candidate, 'lane'>>
			for (const row of rows) all.push({ ...row, lane })
		}
		// Stable: an object in two lanes keeps the earlier lane, which is the more specific one.
		return all.sort((x, y) => new Date(x.updatedAt).getTime() - new Date(y.updatedAt).getTime())
	}

	/** The agent holding each role, per workspace. The oldest agent wins a tie. */
	private async findRoleAgents(workspaceIds: string[]): Promise<RoleAgents> {
		const roles = [
			...new Set(this.lanes.flatMap((l) => (l.pickup.kind === 'role' ? [l.pickup.role] : []))),
		]
		const byWorkspace: RoleAgents = new Map()
		if (roles.length === 0) return byWorkspace
		const rows = await this.db
			.select({
				workspaceId: workspaceMembers.workspaceId,
				actorId: actors.id,
				name: actors.name,
				metadata: actors.metadata,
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
				),
			)
			.orderBy(actors.createdAt)
		for (const row of rows) {
			for (const role of roles) {
				if (!hasRole(row.metadata, role)) continue
				const entry = byWorkspace.get(row.workspaceId) ?? new Map<string, RoleAgent>()
				if (!entry.has(role)) entry.set(role, { id: row.actorId, name: row.name })
				byWorkspace.set(row.workspaceId, entry)
			}
		}
		return byWorkspace
	}

	/** One warning per lane and workspace when stalled work has no agent to go to. */
	private warnMissingRoles(candidates: Candidate[], roleAgents: RoleAgents): void {
		const seen = new Set<string>()
		for (const c of candidates) {
			if (c.lane.pickup.kind !== 'role') continue
			if (agentForCandidate(c, roleAgents)) continue
			const key = `${c.lane.name}:${c.workspaceId}`
			if (seen.has(key)) continue
			seen.add(key)
			logger.warn('StalledWorkSweep: stalled work but no agent holds the role', {
				lane: c.lane.name,
				role: c.lane.pickup.role,
				workspaceId: c.workspaceId,
			})
		}
	}

	/** Live sessions per actor, whatever they are running. */
	private async liveCounts(actorIds: string[]): Promise<Map<string, number>> {
		const counts = new Map<string, number>()
		const ids = [...new Set(actorIds)]
		if (ids.length === 0) return counts
		const terminal = drizzleSql.join(
			TERMINAL_STATUSES.map((s) => drizzleSql`${s}`),
			drizzleSql`, `,
		)
		const rows = (await this.db.execute(drizzleSql`
			SELECT actor_id AS "actorId", count(*)::int AS "live"
			FROM sessions
			WHERE actor_id IN (${drizzleSql.join(
				ids.map((id) => drizzleSql`${id}::uuid`),
				drizzleSql`, `,
			)})
			AND status NOT IN (${terminal})
			GROUP BY actor_id
		`)) as unknown as Array<{ actorId: string; live: number }>
		for (const row of rows) counts.set(row.actorId, row.live)
		return counts
	}

	private async startOne({ candidate, actorId }: Plan): Promise<boolean> {
		const { lane } = candidate
		// Two server copies run this sweep. The lock is held to the end of the transaction, and the
		// recheck inside it sees whatever the winner started.
		return this.db.transaction(async (tx) => {
			const [lock] = (await tx.execute(
				drizzleSql`SELECT pg_try_advisory_xact_lock(hashtext(${`stalled-work:${candidate.objectId}`})) AS locked`,
			)) as unknown as Array<{ locked: boolean } | undefined>
			if (!lock?.locked) return false

			const terminal = drizzleSql.join(
				TERMINAL_STATUSES.map((s) => drizzleSql`${s}`),
				drizzleSql`, `,
			)
			const [still] = (await tx.execute(drizzleSql`
				SELECT o.status AS "status" FROM objects o
				WHERE o.id = ${candidate.objectId}
				AND NOT EXISTS (
					SELECT 1 FROM sessions s
					WHERE s.initiated_from_object_id = o.id AND s.status NOT IN (${terminal})
				)
			`)) as unknown as Array<{ status: string } | undefined>
			if (!still || still.status !== lane.status) return false

			const resumeFrom = lane.resume ? candidate.lastSessionId : null
			let actionPrompt = stalledWorkPrompt(candidate, candidate.pullsToday + 1)
			let retryOfWorkItemId: string | undefined
			if (resumeFrom) {
				// Same block the retry scheduler and the Restart button add: what ended it, and the note it left.
				const plan = await planRetry(this.db, {
					workspaceId: candidate.workspaceId,
					sessionId: resumeFrom,
					actorId,
					actionPrompt,
					failure: {
						reasonCode: 'ended_early',
						reasonLine: `The session ended while the ${lane.objectType} was still in ${lane.status}.`,
					},
					coding: true,
				})
				actionPrompt = plan.actionPrompt
				retryOfWorkItemId = plan.retryOfWorkItemId
			}

			// The self-start gate (cap in a row, back-off, daily budget) says no: not an error.
			const handle = await startSession({
				workspaceId: candidate.workspaceId,
				actorId,
				callerKind: 'internal',
				actionPrompt,
				retryOfWorkItemId,
				config: { stalled_work: { status: lane.status, lane: lane.name } },
				triggerId: resumeFrom ? (candidate.lastTriggerId ?? undefined) : undefined,
				initiatedFromObjectId: candidate.objectId,
				// Restore the ended session's /agent folder (checkout, branch); a missing snapshot starts fresh.
				parentSessionId: resumeFrom ?? undefined,
			}).catch((err) => {
				if (err instanceof SessionNotAdmittedError) return null
				throw err
			})
			if (!handle) return false

			await tx.insert(events).values({
				workspaceId: candidate.workspaceId,
				actorId,
				action: STALLED_WORK_STARTED_ACTION,
				entityType: lane.objectType,
				entityId: candidate.objectId,
				data: { lane: lane.name, status: lane.status, sessionId: handle.sessionId },
			})
			// The new session is the object's live one; the trigger path links it the same way.
			await this.db
				.update(objects)
				.set({ activeSessionId: handle.sessionId })
				.where(
					and(eq(objects.id, candidate.objectId), drizzleSql`${objects.activeSessionId} IS NULL`),
				)
			return true
		})
	}

	/** At the cap: block a task, or one comment per object per day, as the lane says. */
	private async reportCap(candidate: Candidate, roleAgents: RoleAgents): Promise<void> {
		const { lane } = candidate
		if (lane.onCapped === 'none') return
		const merger = roleAgents.get(candidate.workspaceId)?.get(MERGER_ROLE) ?? null
		const authorId = agentForCandidate(candidate, roleAgents) ?? merger?.id ?? candidate.driver
		if (!authorId) return

		await this.db.transaction(async (tx) => {
			const dayAgo = new Date(Date.now() - DAY).toISOString()
			const [already] = (await tx.execute(drizzleSql`
				SELECT id FROM events
				WHERE action = ${STALLED_WORK_CAPPED_ACTION}
				AND entity_id = ${candidate.objectId}
				AND created_at > ${dayAgo}::timestamptz
				LIMIT 1
			`)) as unknown as Array<{ id: number } | undefined>
			if (already) return

			await tx.insert(events).values({
				workspaceId: candidate.workspaceId,
				actorId: authorId,
				action: STALLED_WORK_CAPPED_ACTION,
				entityType: lane.objectType,
				entityId: candidate.objectId,
				data: { lane: lane.name, status: lane.status, pulls: candidate.pullsToday },
			})

			let blocked = false
			if (lane.onCapped === 'block') {
				// Only while it is still in that status, so a status the agent set meanwhile wins.
				const [row] = await tx
					.update(objects)
					.set({ status: 'blocked', updatedAt: new Date() })
					.where(and(eq(objects.id, candidate.objectId), eq(objects.status, lane.status)))
					.returning({ id: objects.id })
				if (row) {
					blocked = true
					await recordEvent(tx, {
						workspaceId: candidate.workspaceId,
						actorId: authorId,
						action: 'status_changed',
						entityType: lane.objectType,
						entityId: candidate.objectId,
						data: {
							source: STALLED_WORK_EVENT_SOURCE,
							changes: [{ field: 'status', old: lane.status, new: 'blocked' }],
						},
					})
				}
			}

			const lead = merger ? `@${merger.name} ` : ''
			const content = blocked
				? `${lead}The platform moved this ${lane.objectType} to blocked. It sat in ${lane.status} with no session on it, and ${candidate.pullsToday} sessions the platform started did not move it. It will not start more today. Someone needs to pick it up and move it back.`
				: `${lead}This ${lane.objectType} has sat in ${lane.status} with no session on it, and the platform's backup pull has started ${candidate.pullsToday} sessions on it today without it moving. It will not start more today. Someone needs to look at what is stopping it.`
			await postComment(tx, {
				workspaceId: candidate.workspaceId,
				actorId: authorId,
				entityId: candidate.objectId,
				content,
				mentions: merger ? [merger.id] : undefined,
				attention: 4,
			})
		})
	}
}
