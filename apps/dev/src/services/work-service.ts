/**
 * work-service.ts — the work item record (bet Every attempt is a record, task 1).
 *
 * One record per agent start. Written inside the transaction that inserts the session row
 * (SessionManager.createSession), after the admission check, so a refused start leaves nothing
 * behind. Closed inside the transaction that writes the terminal session status
 * (settleSession). This task is shadow mode only: it records everything and blocks nothing, and
 * `enforce` behaves like `shadow` until the follow-up queue lands.
 *
 * Every function that runs on the start or settle path writes inside a savepoint and never
 * throws, so a bug here cannot stop a session from starting or strand one that has ended.
 * reconcileWorkItems() is the backstop for an item whose close was missed.
 *
 * Docs: docs/reference/work.md. Table: 0202_work_items.sql.
 */
import type { Database, Transaction } from '@maskin/db'
import { type WorkItemOutcome, sessions, workItemClaims, workItems } from '@maskin/db/schema'
import type { WorkStart } from '@maskin/shared'
import { and, eq, inArray, ne, sql } from 'drizzle-orm'
import { logger } from '../lib/logger'

// ── Mode ───────────────────────────────────────────────────────────────────

export const WORK_ITEMS_MODES = ['off', 'shadow', 'enforce'] as const
export type WorkItemsMode = (typeof WORK_ITEMS_MODES)[number]

/** `settings.work_items_mode`; absent or unknown reads as off. */
export function readWorkItemsMode(settings: unknown): WorkItemsMode {
	const raw = (settings as { work_items_mode?: unknown } | null | undefined)?.work_items_mode
	return raw === 'shadow' || raw === 'enforce' ? raw : 'off'
}

// ── Types ──────────────────────────────────────────────────────────────────

export const WORK_CAUSES = [
	'trigger_event',
	'trigger_cron',
	'trigger_reminder',
	'mention',
	'human_comment',
	'human_gate',
	'handoff',
	'manual',
	'notification_response',
	'sla_stale',
	'no_dispatch_path',
	'backfill',
] as const
export type WorkCause = (typeof WORK_CAUSES)[number]

/** The states in which an item still owns its claim. */
export const LIVE_WORK_STATES = ['queued', 'running', 'deferred', 'blocked'] as const

/** What startSession() knows about a start, passed down to createSession. */
export interface WorkItemParams {
	cause: WorkCause
	dedupKey: string
	triggerId?: string
	sourceEventId?: number
	sourceCommentEventId?: number
	parentSessionId?: string
}

export interface WorkEnqueueInput extends WorkItemParams {
	workspaceId: string
	assigneeActorId: string
	/** The object the start is for, when it has one. */
	objectId: string | null
	/** Every object the start claims (its own plus config.covers_object_ids), sorted. */
	claimObjectIds: string[]
	/** Set when admission parked the start at the daily budget. */
	heldUntil?: string
}

export interface WorkEnqueueResult {
	workItemId: string
	attempt: number
	/** The item's state as written: running, deferred (held at the daily budget) or coalesced. */
	state: string
	/** The live item this start shares a claim with, when it was written as coalesced. */
	coalescedInto: string | null
	/** Set when the start shares a claim with a live item: in shadow it still runs. */
	wouldCoalesceInto?: string
}

// ── Keys ───────────────────────────────────────────────────────────────────

/**
 * The claim keys of a start. `<agent>:<object>` is exactly the key of the lock in createSession,
 * so the shadow report lines up with the session.start_deduped log lines. No object: one claim on
 * the trigger. Neither: one claim on the dedup key, so a manual start never coalesces.
 */
export function claimKeysFor(input: {
	assigneeActorId: string
	claimObjectIds: string[]
	triggerId?: string
	dedupKey: string
}): string[] {
	if (input.claimObjectIds.length > 0) {
		return [...new Set(input.claimObjectIds)].sort().map((id) => `${input.assigneeActorId}:${id}`)
	}
	if (input.triggerId) return [`${input.assigneeActorId}:trigger:${input.triggerId}`]
	return [`${input.assigneeActorId}:${input.dedupKey}`]
}

// ── Enqueue ────────────────────────────────────────────────────────────────

/**
 * Writes the item for a start that is about to insert its session row, inside the caller's
 * transaction. Returns null when nothing was recorded (a failure is logged, never thrown).
 */
export async function recordWorkItemStart(
	tx: Transaction,
	mode: Exclude<WorkItemsMode, 'off'>,
	input: WorkEnqueueInput,
): Promise<WorkEnqueueResult | null> {
	try {
		return await tx.transaction((sp) =>
			enqueueInSavepoint(sp as unknown as Transaction, mode, input),
		)
	} catch (err) {
		logger.error('work.enqueue_failed', {
			workspaceId: input.workspaceId,
			actorId: input.assigneeActorId,
			objectId: input.objectId,
			dedupKey: input.dedupKey,
			error: String(err),
		})
		return null
	}
}

async function enqueueInSavepoint(
	tx: Transaction,
	mode: Exclude<WorkItemsMode, 'off'>,
	input: WorkEnqueueInput,
): Promise<WorkEnqueueResult> {
	const claimKeys = claimKeysFor(input)
	const held = input.heldUntil !== undefined

	const [created] = await tx
		.insert(workItems)
		.values({
			workspaceId: input.workspaceId,
			objectId: input.objectId,
			assigneeActorId: input.assigneeActorId,
			cause: input.cause,
			triggerId: input.triggerId ?? null,
			sourceEventId: input.sourceEventId ?? null,
			sourceCommentEventId: input.sourceCommentEventId ?? null,
			parentSessionId: input.parentSessionId ?? null,
			dedupKey: input.dedupKey,
			claimKey: claimKeys[0] ?? input.dedupKey,
			mode,
			state: held ? 'deferred' : 'running',
			deferredUntil: held ? new Date(input.heldUntil as string) : null,
			deferredReason: held ? 'daily_budget' : null,
		})
		.onConflictDoNothing({ target: [workItems.workspaceId, workItems.dedupKey] })
		.returning({ id: workItems.id })

	if (!created) {
		// The same start was recorded before: a replay. The item is reused and counts one more
		// attempt, so the new session still carries a work item id.
		const [existing] = await tx
			.update(workItems)
			.set({ attemptCount: sql`${workItems.attemptCount} + 1`, updatedAt: new Date() })
			.where(
				and(eq(workItems.workspaceId, input.workspaceId), eq(workItems.dedupKey, input.dedupKey)),
			)
			.returning({
				id: workItems.id,
				attemptCount: workItems.attemptCount,
				state: workItems.state,
				coalescedInto: workItems.coalescedInto,
			})
		if (!existing) throw new Error('work item dedup conflict but no row found')
		logger.info('work.dedup_replay', {
			workspaceId: input.workspaceId,
			workItemId: existing.id,
			dedupKey: input.dedupKey,
		})
		return {
			workItemId: existing.id,
			attempt: existing.attemptCount,
			state: existing.state,
			coalescedInto: existing.coalescedInto,
		}
	}

	const claimed = await tx
		.insert(workItemClaims)
		.values(
			claimKeys.map((claimKey) => ({
				workItemId: created.id,
				workspaceId: input.workspaceId,
				claimKey,
			})),
		)
		.onConflictDoNothing({ target: [workItemClaims.workspaceId, workItemClaims.claimKey] })
		.returning({ claimKey: workItemClaims.claimKey })

	if (claimed.length === claimKeys.length) {
		return {
			workItemId: created.id,
			attempt: 1,
			state: held ? 'deferred' : 'running',
			coalescedInto: null,
		}
	}

	// A live item already holds one of the claims. Shadow blocks nothing: the start still runs and
	// carries this item, but the item is written as coalesced and holds no claim, so the report can
	// count it and the holder keeps the claim.
	const [holder] = await tx
		.select({ workItemId: workItemClaims.workItemId })
		.from(workItemClaims)
		.where(
			and(
				eq(workItemClaims.workspaceId, input.workspaceId),
				inArray(workItemClaims.claimKey, claimKeys),
				ne(workItemClaims.workItemId, created.id),
			),
		)
		.limit(1)
	await tx.delete(workItemClaims).where(eq(workItemClaims.workItemId, created.id))
	await tx
		.update(workItems)
		.set({ state: 'coalesced', coalescedInto: holder?.workItemId ?? null, updatedAt: new Date() })
		.where(eq(workItems.id, created.id))
	logWouldCoalesce(input, holder?.workItemId ?? null, 'claim')
	return {
		workItemId: created.id,
		attempt: 1,
		state: 'coalesced',
		coalescedInto: holder?.workItemId ?? null,
		wouldCoalesceInto: holder?.workItemId ?? undefined,
	}
}

/** What a start call tells its caller about the record of that start. */
export type WorkStartInfo = WorkStart

/**
 * A start that the existing lock in createSession dropped: no session row is made, so the item is
 * a coalesced record with no session, pointing at the item of the live session. Returns the item
 * so the caller can say what its start was queued behind. Never throws.
 */
export async function recordDroppedStart(
	tx: Transaction,
	mode: Exclude<WorkItemsMode, 'off'>,
	input: WorkEnqueueInput,
	liveSessionId: string,
): Promise<{ workItemId: string; coalescedInto: string | null } | null> {
	try {
		return await tx.transaction(async (sp) => {
			const [live] = await sp
				.select({ workItemId: sessions.workItemId })
				.from(sessions)
				.where(eq(sessions.id, liveSessionId))
				.limit(1)
			const [inserted] = await sp
				.insert(workItems)
				.values({
					workspaceId: input.workspaceId,
					objectId: input.objectId,
					assigneeActorId: input.assigneeActorId,
					cause: input.cause,
					triggerId: input.triggerId ?? null,
					sourceEventId: input.sourceEventId ?? null,
					sourceCommentEventId: input.sourceCommentEventId ?? null,
					parentSessionId: input.parentSessionId ?? null,
					dedupKey: input.dedupKey,
					claimKey: claimKeysFor(input)[0] ?? input.dedupKey,
					mode,
					state: 'coalesced',
					coalescedInto: live?.workItemId ?? null,
					closedAt: new Date(),
				})
				.onConflictDoNothing({ target: [workItems.workspaceId, workItems.dedupKey] })
				.returning({ id: workItems.id, coalescedInto: workItems.coalescedInto })
			logWouldCoalesce(input, live?.workItemId ?? null, 'lock')
			if (inserted) return { workItemId: inserted.id, coalescedInto: inserted.coalescedInto }
			// The same start was recorded before: report that item.
			const [existing] = await sp
				.select({ id: workItems.id, coalescedInto: workItems.coalescedInto })
				.from(workItems)
				.where(
					and(eq(workItems.workspaceId, input.workspaceId), eq(workItems.dedupKey, input.dedupKey)),
				)
				.limit(1)
			return existing ? { workItemId: existing.id, coalescedInto: existing.coalescedInto } : null
		})
	} catch (err) {
		logger.error('work.enqueue_failed', {
			workspaceId: input.workspaceId,
			actorId: input.assigneeActorId,
			objectId: input.objectId,
			dropped: true,
			dedupKey: input.dedupKey,
			error: String(err),
		})
		return null
	}
}

function logWouldCoalesce(
	input: WorkEnqueueInput,
	intoWorkItemId: string | null,
	by: 'claim' | 'lock',
): void {
	logger.info('work.would_coalesce', {
		workspaceId: input.workspaceId,
		actorId: input.assigneeActorId,
		objectId: input.objectId,
		cause: input.cause,
		coalescedInto: intoWorkItemId,
		by,
		triggerId: input.triggerId ?? null,
		sourceCommentEventId: input.sourceCommentEventId ?? null,
	})
}

// ── Close ──────────────────────────────────────────────────────────────────

const LIVE_SESSION_STATUSES = ['pending', 'starting', 'queued', 'running']

export interface WorkItemClose {
	/** The final session status the settle wrote. */
	status: 'completed' | 'failed' | 'timeout' | 'user_stopped'
	reasonCode?: string | null
	humanMessage?: string | null
	summary?: string | null
}

/**
 * Closes the item of a session that has just reached a terminal status, inside the same
 * transaction. Call it only when the compare-and-set on the status won, and never for a pause
 * (a paused session may resume). An item that another live session still carries stays open.
 * Never throws.
 */
export async function closeWorkItemForSession(
	tx: Transaction,
	sessionId: string,
	workItemId: string,
	close: WorkItemClose,
): Promise<void> {
	try {
		await tx.transaction(async (sp) => {
			const [other] = await sp
				.select({ id: sessions.id })
				.from(sessions)
				.where(
					and(
						eq(sessions.workItemId, workItemId),
						ne(sessions.id, sessionId),
						inArray(sessions.status, LIVE_SESSION_STATUSES),
					),
				)
				.limit(1)
			if (other) return
			const outcome: WorkItemOutcome = {
				status: close.status,
				reason_code: close.reasonCode ?? null,
				human_message: close.humanMessage ?? null,
				summary: close.summary ?? null,
				reported_by: 'platform',
			}
			const now = new Date()
			await sp
				.update(workItems)
				.set({
					state: stateForStatus(close.status),
					lastOutcome: outcome,
					closedAt: now,
					updatedAt: now,
				})
				.where(and(eq(workItems.id, workItemId), inArray(workItems.state, [...LIVE_WORK_STATES])))
			await sp.delete(workItemClaims).where(eq(workItemClaims.workItemId, workItemId))
		})
	} catch (err) {
		logger.error('work.close_failed', { sessionId, workItemId, error: String(err) })
	}
}

function stateForStatus(status: WorkItemClose['status']): 'done' | 'failed' | 'cancelled' {
	if (status === 'completed') return 'done'
	if (status === 'user_stopped') return 'cancelled'
	return 'failed'
}

// ── Reconcile ──────────────────────────────────────────────────────────────

const RECONCILE_BATCH = 200

/**
 * Closes live items whose sessions are all terminal or gone: a hard-deleted session row, or a
 * settle whose hook was skipped, never reaches closeWorkItemForSession. Idempotent. Returns how
 * many items it closed.
 */
export async function reconcileWorkItems(db: Database, now: Date = new Date()): Promise<number> {
	const stuck = await db
		.select({ id: workItems.id })
		.from(workItems)
		.where(
			and(
				inArray(workItems.state, [...LIVE_WORK_STATES]),
				// Give a fresh item time to get its session: the session row is inserted in the
				// same transaction, so an old live item with no live session is genuinely stuck.
				sql`${workItems.updatedAt} < ${new Date(now.getTime() - 5 * 60_000).toISOString()}::timestamptz`,
				sql`NOT EXISTS (
					SELECT 1 FROM sessions s
					WHERE s.work_item_id = ${workItems.id}
					AND s.status IN ('pending', 'starting', 'queued', 'running', 'paused')
				)`,
			),
		)
		.limit(RECONCILE_BATCH)
	if (stuck.length === 0) return 0
	const ids = stuck.map((r) => r.id)
	await db.transaction(async (tx) => {
		await tx
			.update(workItems)
			.set({
				state: 'failed',
				closedAt: now,
				updatedAt: now,
				lastOutcome: {
					status: 'failed',
					reason_code: 'reconciled',
					human_message: null,
					summary: 'No live session was left for this item',
					reported_by: 'platform',
				},
			})
			.where(inArray(workItems.id, ids))
		await tx.delete(workItemClaims).where(inArray(workItemClaims.workItemId, ids))
	})
	logger.warn('work.reconciled', { count: ids.length })
	return ids.length
}
