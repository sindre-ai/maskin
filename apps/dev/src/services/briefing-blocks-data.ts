/**
 * briefing-blocks-data.ts — the two "briefing" blocks of the daily mail, read from the database:
 * "Last 24 hours" (what agents did) and "Goals" (up to three of the person's own targets).
 *
 * Counts and rules only. No model call, no message text, and every sentence is written by code
 * in briefing-blocks-text.ts from the numbers here. A block with no data comes back as null (or an
 * empty list), so the mail leaves it out, heading included.
 *
 * Cost: the "Last 24 hours" numbers are three grouped reads over the `events` rows of the window,
 * each one workspace-list scan on the (workspace_id, created_at) index, however many tasks moved.
 * The goals are one read of the person's own target objects. No query runs per workspace, per
 * task or per agent, so a reader in 25 workspaces costs the same four reads as one in a single
 * workspace. Muted workspaces are left out, as for the Updates in the digest.
 */
import type { Database } from '@maskin/db'
import { actors, objects } from '@maskin/db/schema'
import { TARGET_TYPE } from '@maskin/ext-targets/shared'
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'

/** Most agent rows under the tiles. */
export const MAX_AGENT_ROWS = 3
/** Most goals in the mail. */
export const MAX_GOALS = 3
/** A goal due within this many days and under half done is "At risk". */
export const AT_RISK_DAYS = 14
/** Only open targets are shown: hit, missed, dropped and archived goals are finished, so no chip fits them. */
const OPEN_TARGET_STATUS = 'open'
const DAY_MS = 86_400_000

export interface LastDayTiles {
	tasksDone: number
	inReview: number
	findingsFiled: number
	contactsAdded: number
}

/** Task counts by the status the task has now, for tasks that had any change in the window. */
export interface TouchedByStatus {
	done: number
	inProgress: number
	inReview: number
	blocked: number
}

export interface AgentRow {
	name: string
	/** Tasks this agent moved to done in the window. */
	finished: number
}

export interface LastDayBlock {
	/** The workspace with the most finished, reviewed or created items in the window; the mail names it when nothing waits. */
	anchorWorkspaceId: string | null
	tiles: LastDayTiles
	touched: TouchedByStatus
	agents: AgentRow[]
}

export type GoalState = 'at_risk' | 'stalled' | 'on_track'

export interface GoalRow {
	title: string
	actual: number
	target: number
	/** 0 to 100, whole number. */
	percent: number
	state: GoalState
	/** When the target object last changed. */
	changedAt: Date
	deadline: Date | null
	/** Whole days from now to the deadline; negative when it has passed. Null with no deadline. */
	daysLeft: number | null
	path: string
}

export interface BriefingBlocks {
	lastDay: LastDayBlock | null
	goals: GoalRow[]
}

export interface LoadBriefingBlocksInput {
	actorId: string
	/** The workspaces the person belongs to and has not muted. */
	workspaceIds: string[]
	now: Date
	/** Start of the digest's look-back, for the goals' "no change since the last mail". The counts always read the last 24 hours. */
	since: Date
}

const EMPTY: BriefingBlocks = { lastDay: null, goals: [] }

type Meta = Record<string, unknown>

function numberOf(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function deadlineOf(meta: Meta): Date | null {
	if (typeof meta.deadline !== 'string') return null
	const at = new Date(meta.deadline)
	return Number.isNaN(at.getTime()) ? null : at
}

/**
 * Pure: the chip for one goal. At risk is due within AT_RISK_DAYS (or already past) and under half
 * done. Stalled is no change since `since`. On track is the rest. At risk wins over Stalled, so a
 * goal that is both reads as the more urgent one.
 */
export function goalState(args: {
	actual: number
	target: number
	deadline: Date | null
	changedAt: Date
	now: Date
	since: Date
}): GoalState {
	const { actual, target, deadline, changedAt, now, since } = args
	if (
		deadline &&
		deadline.getTime() - now.getTime() <= AT_RISK_DAYS * DAY_MS &&
		actual * 2 < target
	) {
		return 'at_risk'
	}
	if (changedAt.getTime() < since.getTime()) return 'stalled'
	return 'on_track'
}

const STATE_RANK: Record<GoalState, number> = { at_risk: 0, stalled: 1, on_track: 2 }

/** Pure: order goals at risk first, then stalled, then on track; sooner deadline, then title, within a state. */
export function rankGoals(goals: GoalRow[]): GoalRow[] {
	return [...goals].sort((a, b) => {
		const byState = STATE_RANK[a.state] - STATE_RANK[b.state]
		if (byState !== 0) return byState
		const da = a.deadline?.getTime() ?? Number.POSITIVE_INFINITY
		const db = b.deadline?.getTime() ?? Number.POSITIVE_INFINITY
		if (da !== db) return da - db
		return a.title.localeCompare(b.title, 'en', { sensitivity: 'base', numeric: true })
	})
}

export async function loadBriefingBlocks(
	db: Database,
	input: LoadBriefingBlocksInput,
): Promise<BriefingBlocks> {
	const { actorId, workspaceIds, now, since } = input
	if (workspaceIds.length === 0) return EMPTY
	const [lastDay, goals] = await Promise.all([
		loadLastDay(db, workspaceIds, new Date(now.getTime() - DAY_MS)),
		loadGoals(db, { actorId, workspaceIds, now, since }),
	])
	return { lastDay, goals }
}

async function loadLastDay(
	db: Database,
	workspaceIds: string[],
	since: Date,
): Promise<LastDayBlock | null> {
	const wsList = sql.join(
		workspaceIds.map((id) => sql`${id}::uuid`),
		sql`, `,
	)

	// 1. Tasks that moved to done or in review in the window, per actor. A task counted once per
	// actor and status, even if it bounced. "Finished a task" is a status change to done.
	const moved = await db.execute<{
		workspace_id: string
		actor_id: string
		to_status: string
		n: string
	}>(sql`
		SELECT e.workspace_id, e.actor_id, c->>'new' AS to_status, count(DISTINCT e.entity_id)::text AS n
		FROM events e
		CROSS JOIN LATERAL jsonb_array_elements(
			CASE WHEN jsonb_typeof(e.data->'changes') = 'array' THEN e.data->'changes' ELSE '[]'::jsonb END
		) AS c
		WHERE e.workspace_id IN (${wsList})
			AND e.created_at > ${since.toISOString()}::timestamptz
			AND e.action = 'status_changed'
			AND e.entity_type = 'task'
			AND c->>'field' = 'status'
			AND c->>'new' IN ('done', 'in_review')
		GROUP BY e.workspace_id, e.actor_id, c->>'new'
	`)

	// 2. Findings (insights) and contacts created in the window.
	const created = await db.execute<{ workspace_id: string; entity_type: string; n: string }>(sql`
		SELECT e.workspace_id, e.entity_type, count(DISTINCT e.entity_id)::text AS n
		FROM events e
		WHERE e.workspace_id IN (${wsList})
			AND e.created_at > ${since.toISOString()}::timestamptz
			AND e.action = 'created'
			AND e.entity_type IN ('insight', 'contact')
		GROUP BY e.workspace_id, e.entity_type
	`)

	// 3. Tasks with any change in the window, by the status they have now.
	const touchedRows = await db.execute<{ status: string; n: string }>(sql`
		SELECT o.status, count(*)::text AS n
		FROM objects o
		WHERE o.workspace_id IN (${wsList})
			AND o.type = 'task'
			AND o.id IN (
				SELECT DISTINCT e.entity_id FROM events e
				WHERE e.workspace_id IN (${wsList})
					AND e.created_at > ${since.toISOString()}::timestamptz
					AND e.entity_type = 'task'
					AND e.action IN ('created', 'updated', 'status_changed')
			)
		GROUP BY o.status
	`)

	let tasksDone = 0
	let inReview = 0
	const doneByActor = new Map<string, number>()
	const movedByWorkspace = new Map<string, number>()
	for (const r of moved) {
		const n = Number(r.n)
		movedByWorkspace.set(r.workspace_id, (movedByWorkspace.get(r.workspace_id) ?? 0) + n)
		if (r.to_status === 'done') {
			doneByActor.set(r.actor_id, (doneByActor.get(r.actor_id) ?? 0) + n)
			// A task finished by two actors in one day is rare; the per-actor sum is the honest count of finishes.
			tasksDone += n
		} else if (r.to_status === 'in_review') {
			inReview += n
		}
	}
	let findingsFiled = 0
	let contactsAdded = 0
	for (const r of created) {
		const n = Number(r.n)
		movedByWorkspace.set(r.workspace_id, (movedByWorkspace.get(r.workspace_id) ?? 0) + n)
		if (r.entity_type === 'insight') findingsFiled += n
		else if (r.entity_type === 'contact') contactsAdded += n
	}
	// The busiest workspace; ties go to the lower id so the same day always names the same one.
	const anchorWorkspaceId =
		[...movedByWorkspace.entries()].sort(
			([ia, na], [ib, nb]) => nb - na || ia.localeCompare(ib),
		)[0]?.[0] ?? null
	const touched: TouchedByStatus = { done: 0, inProgress: 0, inReview: 0, blocked: 0 }
	for (const r of touchedRows) {
		const n = Number(r.n)
		if (r.status === 'done') touched.done = n
		else if (r.status === 'in_progress') touched.inProgress = n
		else if (r.status === 'in_review') touched.inReview = n
		else if (r.status === 'blocked') touched.blocked = n
	}

	// Agent rows: the agents with the most finished tasks. Humans are not agent rows.
	const topActorIds = [...doneByActor.entries()]
		.sort(([ia, na], [ib, nb]) => nb - na || ia.localeCompare(ib))
		.slice(0, MAX_AGENT_ROWS * 2)
		.map(([id]) => id)
	const agents: AgentRow[] = []
	if (topActorIds.length > 0) {
		const names = await db
			.select({ id: actors.id, name: actors.name })
			.from(actors)
			.where(and(inArray(actors.id, topActorIds), eq(actors.type, 'agent')))
		const nameById = new Map(names.map((a) => [a.id, a.name]))
		for (const id of topActorIds) {
			const name = nameById.get(id)
			if (name) agents.push({ name, finished: doneByActor.get(id) ?? 0 })
			if (agents.length === MAX_AGENT_ROWS) break
		}
	}

	const tiles: LastDayTiles = { tasksDone, inReview, findingsFiled, contactsAdded }
	const hasTile = Object.values(tiles).some((n) => n > 0)
	// Nothing real to show: the whole block is left out, heading included.
	if (!hasTile && agents.length === 0) return null
	return { anchorWorkspaceId, tiles, touched, agents }
}

async function loadGoals(
	db: Database,
	args: { actorId: string; workspaceIds: string[]; now: Date; since: Date },
): Promise<GoalRow[]> {
	const { actorId, workspaceIds, now, since } = args
	const rows = await db
		.select({
			id: objects.id,
			workspaceId: objects.workspaceId,
			title: objects.title,
			metadata: objects.metadata,
			updatedAt: objects.updatedAt,
			createdAt: objects.createdAt,
		})
		.from(objects)
		.where(
			and(
				eq(objects.type, TARGET_TYPE),
				eq(objects.driver, actorId),
				inArray(objects.workspaceId, workspaceIds),
				eq(objects.status, OPEN_TARGET_STATUS),
			),
		)
		.orderBy(desc(objects.updatedAt), asc(objects.id))
		.limit(100)

	const goals: GoalRow[] = []
	for (const row of rows) {
		const meta = (row.metadata ?? {}) as Meta
		const title = row.title?.trim()
		const actual = numberOf(meta.actual)
		const target = numberOf(meta.target)
		if (!title || actual === null || target === null || target <= 0) continue
		// A live-counted target (query: or metric:) keeps its number somewhere else; the stored one
		// may be old, and a wrong number in a mail is worse than a missing goal.
		const source = typeof meta.source === 'string' ? meta.source : ''
		if (source.startsWith('query:') || source.startsWith('metric:')) continue
		const deadline = deadlineOf(meta)
		const changedAt = row.updatedAt ?? row.createdAt ?? now
		goals.push({
			title,
			actual,
			target,
			percent: Math.max(0, Math.min(100, Math.round((actual / target) * 100))),
			state: goalState({ actual, target, deadline, changedAt, now, since }),
			changedAt,
			deadline,
			daysLeft: deadline ? Math.ceil((deadline.getTime() - now.getTime()) / DAY_MS) : null,
			path: `/${row.workspaceId}/objects/${row.id}`,
		})
	}
	return rankGoals(goals).slice(0, MAX_GOALS)
}
