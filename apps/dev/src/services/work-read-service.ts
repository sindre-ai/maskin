/**
 * work-read-service.ts: the read side of work items (bet Every attempt is a record, read call).
 *
 * One short row per attempt for lists, one detail that answers four questions about a piece of
 * work (done or not, who has it, what it waits for, what the last run did), and the small summary
 * an object carries. Reads only: nothing here writes. Docs: docs/reference/work.md.
 */
import type { Database } from '@maskin/db'
import { nextSteps, objects, relationships, sessions, workItems } from '@maskin/db/schema'
import {
	type ObjectWork,
	type StartedWork,
	TERMINAL_STATUSES_BY_TYPE,
	type WorkDetailResponse,
	type WorkRow,
	type WorkState,
} from '@maskin/shared'
import { type SQL, and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm'
import { LIVE_WORK_STATES } from './work-service'

type WorkItemRow = typeof workItems.$inferSelect

const DEFAULT_LIMIT = 25
const NEXT_STEP_LIVE = ['open', 'blocked']

// ── Rows ───────────────────────────────────────────────────────────────────

/**
 * The newest session of an attempt, as a column the row query can select. The outer id is written
 * out in full: drizzle prints a bare "id" in a single-table select, which the subquery would read
 * as sessions.id and never match.
 */
const latestSessionId = sql<string | null>`(
	SELECT s.id FROM sessions s
	WHERE s.work_item_id = "work_items"."id"
	ORDER BY s.created_at DESC
	LIMIT 1
)`

const rowColumns = {
	id: workItems.id,
	objectId: workItems.objectId,
	assigneeId: workItems.assigneeActorId,
	cause: workItems.cause,
	state: workItems.state,
	attempt: workItems.attemptCount,
	coalescedInto: workItems.coalescedInto,
	lastOutcome: workItems.lastOutcome,
	startedAt: workItems.startedAt,
	closedAt: workItems.closedAt,
	createdAt: workItems.createdAt,
	sessionId: latestSessionId,
}

type RowSource = {
	id: string
	objectId: string | null
	assigneeId: string
	cause: string
	state: string
	attempt: number
	coalescedInto: string | null
	lastOutcome: { status: string } | null
	startedAt: Date
	closedAt: Date | null
	sessionId: string | null
}

/** Whole seconds: a row is for scanning, and the cursor keeps the full time. */
function shortIso(d: Date): string {
	return d.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** Empty fields are left out so a row stays near 300 bytes. */
export function toWorkRow(r: RowSource): WorkRow {
	return {
		id: r.id,
		...(r.objectId ? { object_id: r.objectId } : {}),
		assignee_id: r.assigneeId,
		cause: r.cause,
		state: r.state as WorkState,
		attempt: r.attempt,
		...(r.sessionId ? { session_id: r.sessionId } : {}),
		...(r.coalescedInto ? { coalesced_into: r.coalescedInto } : {}),
		...(r.lastOutcome?.status ? { outcome: r.lastOutcome.status } : {}),
		started_at: shortIso(r.startedAt),
		...(r.closedAt ? { closed_at: shortIso(r.closedAt) } : {}),
	}
}

export interface ListWorkFilters {
	workspaceId: string
	objectId?: string
	assigneeId?: string
	/** One state, or `live` for queued, running, deferred and blocked. */
	state?: WorkState | 'live'
	cursor?: string
	limit?: number
}

/** Newest first. The cursor is `<created_at ISO>|<id>`, so rows with equal times never repeat. */
export async function listWork(
	db: Database,
	filters: ListWorkFilters,
): Promise<{ work: WorkRow[]; nextCursor?: string }> {
	const limit = Math.min(filters.limit ?? DEFAULT_LIMIT, 100)
	const conditions: SQL[] = [eq(workItems.workspaceId, filters.workspaceId)]
	if (filters.objectId) conditions.push(eq(workItems.objectId, filters.objectId))
	if (filters.assigneeId) conditions.push(eq(workItems.assigneeActorId, filters.assigneeId))
	if (filters.state === 'live') conditions.push(inArray(workItems.state, [...LIVE_WORK_STATES]))
	else if (filters.state) conditions.push(eq(workItems.state, filters.state))
	const cursor = parseCursor(filters.cursor)
	if (cursor) {
		const cond = or(
			lt(workItems.createdAt, cursor.createdAt),
			and(eq(workItems.createdAt, cursor.createdAt), lt(workItems.id, cursor.id)),
		)
		if (cond) conditions.push(cond)
	}

	const rows = await db
		.select(rowColumns)
		.from(workItems)
		.where(and(...conditions))
		.orderBy(desc(workItems.createdAt), desc(workItems.id))
		.limit(limit + 1)

	const page = rows.slice(0, limit)
	const last = page[page.length - 1]
	return {
		work: page.map(toWorkRow),
		nextCursor:
			rows.length > limit && last
				? `${(last.createdAt as Date).toISOString()}|${last.id}`
				: undefined,
	}
}

function parseCursor(raw: string | undefined): { createdAt: Date; id: string } | null {
	if (!raw) return null
	const [iso, id] = raw.split('|')
	const createdAt = new Date(iso ?? '')
	if (!id || Number.isNaN(createdAt.getTime())) return null
	return { createdAt, id }
}

// ── Object summary ─────────────────────────────────────────────────────────

const LIVE_SQL = sql`${workItems.state} IN ('queued', 'running', 'deferred', 'blocked')`
const ENDED_SQL = sql`${workItems.state} IN ('done', 'failed', 'cancelled')`

async function newestWhere(
	db: Database,
	objectId: string,
	condition: SQL,
): Promise<WorkRow | null> {
	const [row] = await db
		.select(rowColumns)
		.from(workItems)
		.where(and(eq(workItems.objectId, objectId), condition))
		.orderBy(desc(workItems.createdAt), desc(workItems.id))
		.limit(1)
	return row ? toWorkRow(row) : null
}

/**
 * The attempts of one object: the live one, the newest that ended, and how many others were
 * recorded (including starts that were queued behind another). Three index reads and a count.
 */
export async function getObjectWork(db: Database, objectId: string): Promise<ObjectWork> {
	const [current, last, [counted]] = await Promise.all([
		newestWhere(db, objectId, LIVE_SQL),
		newestWhere(db, objectId, ENDED_SQL),
		db
			.select({ n: sql<number>`COUNT(*)::int` })
			.from(workItems)
			.where(eq(workItems.objectId, objectId)),
	])
	const shown = (current ? 1 : 0) + (last ? 1 : 0)
	return { current, last, history_count: Math.max(0, (counted?.n ?? 0) - shown) }
}

// ── Detail ─────────────────────────────────────────────────────────────────

/** What a flow's own close list says, else the built-in list for the type. */
async function closedStatusesOf(
	db: Database,
	object: { id: string; type: string },
): Promise<string[]> {
	const loops = await db
		.select({ metadata: objects.metadata })
		.from(relationships)
		.innerJoin(objects, eq(objects.id, relationships.sourceId))
		.where(
			and(
				eq(relationships.type, 'in_loop'),
				eq(relationships.targetId, object.id),
				eq(objects.type, 'loop'),
			),
		)
	const statuses = new Set<string>()
	for (const loop of loops) {
		const own = (loop.metadata as { closed_statuses?: unknown } | null)?.closed_statuses
		const list =
			own && typeof own === 'object' && !Array.isArray(own)
				? (own as Record<string, unknown>)[object.type]
				: undefined
		if (Array.isArray(list)) {
			for (const s of list) if (typeof s === 'string') statuses.add(s)
		}
	}
	if (statuses.size === 0) {
		for (const s of TERMINAL_STATUSES_BY_TYPE[object.type] ?? []) statuses.add(s)
	}
	return [...statuses].sort()
}

export type WorkLookup =
	| { kind: 'work_item'; item: WorkItemRow }
	| { kind: 'object'; object: typeof objects.$inferSelect }

/** An id names either an attempt or an object. Null when it names neither. */
export async function findWorkTarget(db: Database, id: string): Promise<WorkLookup | null> {
	const [item] = await db.select().from(workItems).where(eq(workItems.id, id)).limit(1)
	if (item) return { kind: 'work_item', item }
	const [object] = await db.select().from(objects).where(eq(objects.id, id)).limit(1)
	return object ? { kind: 'object', object } : null
}

export async function getWorkDetail(db: Database, target: WorkLookup): Promise<WorkDetailResponse> {
	const objectId = target.kind === 'object' ? target.object.id : target.item.objectId
	const [object] = objectId
		? target.kind === 'object'
			? [target.object]
			: await db.select().from(objects).where(eq(objects.id, objectId)).limit(1)
		: []
	const summary = objectId
		? await getObjectWork(db, objectId)
		: { current: null, last: null, history_count: 0 }

	// The attempt the answers are built around: the one asked for, else the live one, else the
	// newest that ended.
	const focusId =
		target.kind === 'work_item' ? target.item.id : (summary.current ?? summary.last)?.id
	const [focus] = focusId
		? target.kind === 'work_item'
			? [target.item]
			: await db.select().from(workItems).where(eq(workItems.id, focusId)).limit(1)
		: []
	const [focusSession] = focus
		? await db
				.select({ id: sessions.id })
				.from(sessions)
				.where(eq(sessions.workItemId, focus.id))
				.orderBy(desc(sessions.createdAt))
				.limit(1)
		: []

	const closedStatuses = object ? await closedStatusesOf(db, object) : []
	const [step] = objectId
		? await db
				.select()
				.from(nextSteps)
				.where(and(eq(nextSteps.objectId, objectId), inArray(nextSteps.status, NEXT_STEP_LIVE)))
				.limit(1)
		: []

	// The last run is the newest attempt that ended; when the focus itself ended it is that one.
	const lastRunId =
		focus && ['done', 'failed', 'cancelled'].includes(focus.state) ? focus.id : summary.last?.id
	const [lastRun] = lastRunId
		? lastRunId === focus?.id
			? [focus]
			: await db.select().from(workItems).where(eq(workItems.id, lastRunId)).limit(1)
		: []
	const [lastRunSession] = lastRun
		? lastRun.id === focus?.id
			? [focusSession]
			: await db
					.select({ id: sessions.id })
					.from(sessions)
					.where(eq(sessions.workItemId, lastRun.id))
					.orderBy(desc(sessions.createdAt))
					.limit(1)
		: []

	const pendingCauses = focus?.pendingCauses
	const pending = Array.isArray(pendingCauses) ? pendingCauses.length : 0
	const live = focus ? (LIVE_WORK_STATES as readonly string[]).includes(focus.state) : false

	return {
		object_id: objectId ?? null,
		work_item_id: focus?.id ?? null,
		done: {
			done: object ? closedStatuses.includes(object.status) : focus ? !live : false,
			object_status: object?.status ?? null,
			closed_statuses: closedStatuses,
			attempt_state: (focus?.state as WorkState | undefined) ?? null,
		},
		who_has_it: {
			assignee_id: focus?.assigneeActorId ?? null,
			owner_id: object?.driver ?? null,
			session_id: live ? (focusSession?.id ?? null) : null,
		},
		waiting_for: {
			deferred_until: focus?.deferredUntil?.toISOString() ?? null,
			deferred_reason: focus?.deferredReason ?? null,
			blocked_on_actor_id: focus?.blockedOnActorId ?? null,
			blocked_on_object_id: focus?.blockedOnObjectId ?? null,
			blocked_on_work_item_id: focus?.blockedOnWorkItemId ?? null,
			blocked_reason: focus?.blockedReason ?? null,
			blocked_question: focus?.blockedQuestion ?? null,
			pending_starts: pending,
			next_step: step
				? {
						action: step.action,
						owner_id: step.ownerActorId,
						due_at: step.dueAt.toISOString(),
						status: step.status,
						blocked_on_object_id: step.blockedOnObjectId,
						blocked_on_actor_id: step.blockedOnActorId,
						blocked_reason: step.blockedReason,
					}
				: null,
		},
		last_run: lastRun
			? {
					work_item_id: lastRun.id,
					state: lastRun.state as WorkState,
					cause: lastRun.cause,
					session_id: lastRunSession?.id ?? null,
					closed_at: lastRun.closedAt?.toISOString() ?? null,
					outcome: lastRun.lastOutcome ?? null,
				}
			: null,
		current: summary.current,
		last: summary.last,
		history_count: summary.history_count,
	}
}

// ── Start calls ────────────────────────────────────────────────────────────

/**
 * What a start call tells its caller about the attempt it wrote: the attempt id and state, the
 * session it runs in (null when it started none), and the attempt it was queued behind. All
 * null when work items are off for the workspace or the session is exempt (a chat).
 */
export async function describeStartedWork(
	db: Database,
	input: { sessionId: string | null; workItemId: string | null; queuedBehind?: string | null },
): Promise<StartedWork> {
	if (!input.workItemId) {
		return {
			work_item_id: null,
			status: null,
			session_id: input.sessionId,
			coalesced_into: input.queuedBehind ?? null,
		}
	}
	const [item] = await db
		.select({ state: workItems.state, coalescedInto: workItems.coalescedInto })
		.from(workItems)
		.where(eq(workItems.id, input.workItemId))
		.limit(1)
	return {
		work_item_id: input.workItemId,
		status: (item?.state as WorkState | undefined) ?? null,
		session_id: input.sessionId,
		coalesced_into: input.queuedBehind ?? item?.coalescedInto ?? null,
	}
}
