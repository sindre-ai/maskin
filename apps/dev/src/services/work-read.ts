/**
 * work-read.ts — the read surface of work items (bet Every attempt is a record, task 3).
 *
 * Answers "is it done, who has it, what is it waiting for, what did the last run do" from the
 * work_items table and the object it points at. Reads only: nothing here writes, and none of it
 * runs on the start or settle path. Rows are short (about 300 bytes) and carry no prompt text.
 *
 * What counts as an attempt: every item except a coalesced one that never got a session (a start
 * the lock dropped). In shadow a coalesced start still runs, so its item has a session and is an
 * attempt. Live means queued, running, deferred or blocked, or a coalesced item whose session is
 * still going.
 *
 * Docs: docs/reference/work.md.
 */
import type { Database } from '@maskin/db'
import { actors, objects, relationships, sessions, workItems } from '@maskin/db/schema'
import {
	LIVE_WORK_STATE_NAMES,
	type ObjectWorkSummary,
	TERMINAL_STATUSES_BY_TYPE,
	type WorkAnswers,
	type WorkDetailResponse,
	type WorkRow,
	type WorkStart,
	type WorkState,
} from '@maskin/shared'
import { type SQL, and, desc, eq, inArray, lt, sql } from 'drizzle-orm'
import { getLiveNextStep, serializeNextStep } from '../lib/next-steps'

type WorkItemRow = typeof workItems.$inferSelect

const LIVE_SESSION_SQL = sql`('pending', 'starting', 'queued', 'running', 'paused')`

/** An attempt: anything but a coalesced item that never got a session. */
const isAttemptSql = sql`(${workItems.state} <> 'coalesced' OR EXISTS (
	SELECT 1 FROM sessions s WHERE s.work_item_id = ${workItems.id}
))`

/** A live attempt: a live state, or a coalesced item (shadow) whose session is still going. */
const isLiveSql = sql`(${workItems.state} IN ('queued', 'running', 'deferred', 'blocked') OR (
	${workItems.state} = 'coalesced' AND EXISTS (
		SELECT 1 FROM sessions s WHERE s.work_item_id = ${workItems.id} AND s.status IN ${LIVE_SESSION_SQL}
	)
))`

const latestSessionIdSql = sql<string | null>`(
	SELECT s.id FROM sessions s WHERE s.work_item_id = ${workItems.id} ORDER BY s.created_at DESC LIMIT 1
)`

const rowColumns = {
	id: workItems.id,
	objectId: workItems.objectId,
	assigneeActorId: workItems.assigneeActorId,
	state: workItems.state,
	cause: workItems.cause,
	attemptCount: workItems.attemptCount,
	coalescedInto: workItems.coalescedInto,
	updatedAt: workItems.updatedAt,
	createdAt: workItems.createdAt,
	latestSessionId: latestSessionIdSql,
}

type RowSource = {
	id: string
	objectId: string | null
	assigneeActorId: string
	state: string
	cause: string
	attemptCount: number
	coalescedInto: string | null
	updatedAt: Date
	latestSessionId: string | null
}

/** One attempt as a short row. Null fields are left out so the row stays small. */
export function toWorkRow(r: RowSource): WorkRow {
	return {
		id: r.id,
		...(r.objectId ? { object_id: r.objectId } : {}),
		assignee_id: r.assigneeActorId,
		state: r.state as WorkState,
		cause: r.cause,
		attempt: r.attemptCount,
		...(r.latestSessionId ? { session_id: r.latestSessionId } : {}),
		...(r.coalescedInto ? { coalesced_into: r.coalescedInto } : {}),
		updated_at: r.updatedAt.toISOString(),
	}
}

// ── List ───────────────────────────────────────────────────────────────────

export interface ListWorkFilters {
	objectId?: string
	assigneeId?: string
	state?: WorkState
	before?: string
	limit: number
}

/**
 * Attempts in the workspace, most recently changed first. With no state and no object it lists live attempts only:
 * that is the question people ask ("what is running"), and it keeps the page on the live index.
 */
export async function listWork(
	db: Database,
	workspaceId: string,
	filters: ListWorkFilters,
): Promise<{ rows: WorkRow[]; nextCursor?: string }> {
	const conditions: SQL[] = [eq(workItems.workspaceId, workspaceId)]
	if (filters.objectId) conditions.push(eq(workItems.objectId, filters.objectId))
	if (filters.assigneeId) conditions.push(eq(workItems.assigneeActorId, filters.assigneeId))
	if (filters.state) {
		conditions.push(eq(workItems.state, filters.state))
	} else if (!filters.objectId) {
		conditions.push(inArray(workItems.state, [...LIVE_WORK_STATE_NAMES]))
	}
	if (filters.before) conditions.push(lt(workItems.updatedAt, new Date(filters.before)))

	// One extra row tells whether there is a next page.
	const found = await db
		.select(rowColumns)
		.from(workItems)
		.where(and(...conditions))
		.orderBy(desc(workItems.updatedAt))
		.limit(filters.limit + 1)
	const page = found.slice(0, filters.limit)
	const last = page[page.length - 1]
	return {
		rows: page.map(toWorkRow),
		nextCursor: found.length > filters.limit && last ? last.updatedAt.toISOString() : undefined,
	}
}

// ── On an object ───────────────────────────────────────────────────────────

/** The object's live attempt, its latest finished one and how many came before those. */
export async function getObjectWork(db: Database, objectId: string): Promise<ObjectWorkSummary> {
	const onObject = and(eq(workItems.objectId, objectId), isAttemptSql)
	const [current, last, total] = await Promise.all([
		db
			.select(rowColumns)
			.from(workItems)
			.where(and(onObject, isLiveSql))
			.orderBy(desc(workItems.createdAt))
			.limit(1),
		db
			.select(rowColumns)
			.from(workItems)
			.where(and(onObject, sql`NOT ${isLiveSql}`))
			.orderBy(desc(workItems.createdAt))
			.limit(1),
		db.select({ n: sql<number>`count(*)::int` }).from(workItems).where(onObject),
	])
	const currentRow = current[0]
	const lastRow = last[0]
	const earlier = (total[0]?.n ?? 0) - (currentRow ? 1 : 0) - (lastRow ? 1 : 0)
	return {
		current: currentRow ? toWorkRow(currentRow) : null,
		last: lastRow ? toWorkRow(lastRow) : null,
		history_count: Math.max(0, earlier),
	}
}

// ── Detail: the four answers ───────────────────────────────────────────────

export type WorkRef = { workItemId: string } | { objectId: string }

/**
 * The four answers for one attempt (by id) or for an object (its live attempt, else its latest
 * finished one). Null when the id or object is not in the workspace.
 */
export async function getWorkDetail(
	db: Database,
	workspaceId: string,
	ref: WorkRef,
): Promise<WorkDetailResponse | null> {
	let item: WorkItemRow | null = null
	let objectId: string | null = null

	if ('workItemId' in ref) {
		const [found] = await db
			.select()
			.from(workItems)
			.where(and(eq(workItems.id, ref.workItemId), eq(workItems.workspaceId, workspaceId)))
			.limit(1)
		if (!found) return null
		item = found
		objectId = found.objectId
	} else {
		const [obj] = await db
			.select({ id: objects.id })
			.from(objects)
			.where(and(eq(objects.id, ref.objectId), eq(objects.workspaceId, workspaceId)))
			.limit(1)
		if (!obj) return null
		objectId = obj.id
		const onObject = and(eq(workItems.objectId, objectId), isAttemptSql)
		const [current] = await db
			.select()
			.from(workItems)
			.where(and(onObject, isLiveSql))
			.orderBy(desc(workItems.createdAt))
			.limit(1)
		item = current ?? null
		if (!item) {
			const [lastDone] = await db
				.select()
				.from(workItems)
				.where(onObject)
				.orderBy(desc(workItems.createdAt))
				.limit(1)
			item = lastDone ?? null
		}
	}

	const [object] = objectId
		? await db
				.select({
					id: objects.id,
					type: objects.type,
					status: objects.status,
					driver: objects.driver,
				})
				.from(objects)
				.where(eq(objects.id, objectId))
				.limit(1)
		: []

	const [nextStep, itemSessions, closedStatuses, lastClosed] = await Promise.all([
		object ? getLiveNextStep(db, object.id) : Promise.resolve(null),
		item
			? db
					.select({
						id: sessions.id,
						attempt: sessions.attempt,
						status: sessions.status,
						createdAt: sessions.createdAt,
					})
					.from(sessions)
					.where(eq(sessions.workItemId, item.id))
					.orderBy(desc(sessions.createdAt))
					.limit(10)
			: Promise.resolve([]),
		object ? closedStatusesFor(db, object.id, object.type) : Promise.resolve([]),
		lastFinishedAttempt(db, item, objectId),
	])

	const itemIsLive = item ? await isLive(db, item) : false
	const assigneeId = item?.assigneeActorId ?? null
	const ownerId = object?.driver ?? null
	const names = await actorNames(db, [assigneeId, ownerId])

	const run = itemIsLive ? lastClosed : (item ?? lastClosed)
	const answers: WorkAnswers = {
		done: {
			done: object ? closedStatuses.includes(object.status) : item?.state === 'done',
			object_status: object?.status ?? null,
			closed_statuses: closedStatuses,
			work_state: (item?.state as WorkState | undefined) ?? null,
		},
		who_has_it: {
			assignee_id: assigneeId,
			assignee_name: assigneeId ? (names.get(assigneeId) ?? null) : null,
			owner_id: ownerId,
			owner_name: ownerId ? (names.get(ownerId) ?? null) : null,
		},
		waiting_for: {
			record: item && itemIsLive ? waitsOf(item) : null,
			next_step: nextStep ? serializeNextStep(nextStep) : null,
		},
		last_run: {
			work_item_id: run?.id ?? null,
			state: (run?.state as WorkState | undefined) ?? null,
			session_id: run ? await newestSessionId(db, run.id) : null,
			finished_at: run?.closedAt ? run.closedAt.toISOString() : null,
			outcome: (run?.lastOutcome as WorkAnswers['last_run']['outcome']) ?? null,
		},
	}

	const latestSessionId = itemSessions[0]?.id ?? null
	return {
		work_item: item
			? {
					...toWorkRow({ ...item, latestSessionId }),
					mode: item.mode,
					...(item.triggerId ? { trigger_id: item.triggerId } : {}),
					...(item.parentWorkItemId ? { parent_work_item_id: item.parentWorkItemId } : {}),
					max_attempts: item.maxAttempts,
					pending_causes: Array.isArray(item.pendingCauses) ? item.pendingCauses.length : 0,
					started_at: item.startedAt.toISOString(),
					...(item.closedAt ? { closed_at: item.closedAt.toISOString() } : {}),
				}
			: null,
		sessions: itemSessions.map((s) => ({
			id: s.id,
			attempt: s.attempt,
			status: s.status,
			created_at: (s.createdAt ?? new Date(0)).toISOString(),
		})),
		answers,
	}
}

/** What a live attempt is waiting for, from its own record. Empty fields are left out. */
function waitsOf(item: WorkItemRow): Record<string, unknown> {
	const waits: Record<string, unknown> = {
		state: item.state,
		deferred_until: item.deferredUntil?.toISOString() ?? null,
		deferred_reason: item.deferredReason,
		blocked_on_actor_id: item.blockedOnActorId,
		blocked_on_object_id: item.blockedOnObjectId,
		blocked_on_work_item_id: item.blockedOnWorkItemId,
		blocked_reason: item.blockedReason,
		blocked_question: item.blockedQuestion,
		coalesced_into: item.coalescedInto,
	}
	return Object.fromEntries(Object.entries(waits).filter(([, v]) => v !== null))
}

async function isLive(db: Database, item: WorkItemRow): Promise<boolean> {
	const [row] = await db
		.select({ live: sql<boolean>`${isLiveSql}` })
		.from(workItems)
		.where(eq(workItems.id, item.id))
		.limit(1)
	return row?.live ?? false
}

async function newestSessionId(db: Database, workItemId: string): Promise<string | null> {
	const [row] = await db
		.select({ id: sessions.id })
		.from(sessions)
		.where(eq(sessions.workItemId, workItemId))
		.orderBy(desc(sessions.createdAt))
		.limit(1)
	return row?.id ?? null
}

/** The newest finished attempt on the object, other than the one being read. */
async function lastFinishedAttempt(
	db: Database,
	item: WorkItemRow | null,
	objectId: string | null,
): Promise<WorkItemRow | null> {
	if (!objectId) return null
	const [row] = await db
		.select()
		.from(workItems)
		.where(
			and(
				eq(workItems.objectId, objectId),
				isAttemptSql,
				sql`NOT ${isLiveSql}`,
				item ? sql`${workItems.id} <> ${item.id}` : sql`true`,
			),
		)
		.orderBy(desc(workItems.createdAt))
		.limit(1)
	return row ?? null
}

async function actorNames(
	db: Database,
	ids: Array<string | null>,
): Promise<Map<string, string | null>> {
	const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))]
	if (wanted.length === 0) return new Map()
	const rows = await db
		.select({ id: actors.id, name: actors.name })
		.from(actors)
		.where(inArray(actors.id, wanted))
	return new Map(rows.map((r) => [r.id, r.name]))
}

/**
 * Statuses that close the object: the closed_statuses of each flow it is in (the flow's own list
 * for the type wins), else the shared default for the type. Closed in any of its flows counts.
 */
async function closedStatusesFor(db: Database, objectId: string, type: string): Promise<string[]> {
	const loops = await db
		.select({ metadata: objects.metadata })
		.from(relationships)
		.innerJoin(objects, eq(objects.id, relationships.sourceId))
		.where(
			and(
				eq(relationships.targetId, objectId),
				eq(relationships.type, 'in_loop'),
				eq(objects.type, 'loop'),
			),
		)
	const statuses = new Set<string>()
	for (const loop of loops) {
		const own = (loop.metadata as { closed_statuses?: Record<string, unknown> } | null)
			?.closed_statuses?.[type]
		for (const s of Array.isArray(own) ? own : (TERMINAL_STATUSES_BY_TYPE[type] ?? [])) {
			if (typeof s === 'string') statuses.add(s)
		}
	}
	if (loops.length === 0) {
		for (const s of TERMINAL_STATUSES_BY_TYPE[type] ?? []) statuses.add(s)
	}
	return [...statuses]
}

/**
 * What a start call says about the record of a session that already exists (a live session the
 * start joined, a paused one it resumed, an idempotency hit). Null when the session carries no
 * item: work items off, or a chat or voice session.
 */
export async function workStartForSession(
	db: Database,
	sessionId: string,
): Promise<WorkStart | null> {
	const [row] = await db
		.select({
			id: workItems.id,
			state: workItems.state,
			coalescedInto: workItems.coalescedInto,
		})
		.from(sessions)
		.innerJoin(workItems, eq(workItems.id, sessions.workItemId))
		.where(eq(sessions.id, sessionId))
		.limit(1)
	if (!row) return null
	return {
		work_item_id: row.id,
		status: row.state as WorkState,
		session_id: sessionId,
		coalesced_into: row.coalescedInto,
	}
}
