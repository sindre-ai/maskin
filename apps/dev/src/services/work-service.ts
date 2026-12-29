/**
 * work-service.ts — the work item record (bet Every attempt is a record, task 1).
 *
 * One record per agent start. Written inside the transaction that inserts the session row
 * (SessionManager.createSession), after the admission check, so a refused start leaves nothing
 * behind. Closed inside the transaction that writes the terminal session status
 * (settleSession). Shadow mode records everything and blocks nothing. Enforce mode keeps a repeat
 * start on the live item (pending_causes) and runs it once, as a follow-up item, when the live
 * item closes.
 *
 * Every function that runs on the start or settle path writes inside a savepoint and never
 * throws, so a bug here cannot stop a session from starting or strand one that has ended.
 * reconcileWorkItems() is the backstop for an item whose close was missed.
 *
 * Docs: docs/reference/work.md. Table: 0207_work_items.sql.
 */
import type { Database, Transaction } from '@maskin/db'
import {
	type WorkItemOutcome,
	sessions,
	triggers,
	workItemClaims,
	workItems,
} from '@maskin/db/schema'
import { type SQL, and, desc, eq, inArray, ne, sql } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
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
	'continue',
] as const
export type WorkCause = (typeof WORK_CAUSES)[number]

/** blocked_reason of an item that waits for a person's answer (the judge said blocked). */
export const HUMAN_BLOCK_REASON = 'human'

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
	/**
	 * The failed item this start retries. When it can be reopened, the start runs on that item
	 * (same claim, one more attempt) instead of a new one. Set only with work_judge at enforce.
	 */
	retryOfWorkItemId?: string
	/**
	 * The item whose judge verdict was continue. The next attempt runs on that item (same claim,
	 * one more attempt, cause continue) instead of a new one. Set only with work_judge at enforce.
	 */
	continueOfWorkItemId?: string
	/** Who asked, kept so a follow-up can start the same way the kept start would have. */
	callerKind?: string
	/**
	 * Set on the start of a follow-up item: the item already exists (queued, holding its claims),
	 * so createSession links the new session to it instead of writing a record of its own.
	 */
	existingWorkItemId?: string
}

/**
 * One start that was kept on a live item instead of running at once. It stores what the start
 * said (the prompt, the trigger, the comment event) because that text is what is being saved.
 */
export interface PendingCause {
	cause: WorkCause
	at: string
	prompt: string
	trigger_id: string | null
	trigger_type: string | null
	trigger_source: string | null
	comment_event_id: number | null
	source_event_id: number | null
	caller_kind: string | null
	created_by: string | null
	covers_object_ids: string[]
}

/**
 * One prompt for the follow-up session out of the starts kept while the last run went on, in the
 * order they arrived. A single kept start is passed through as it was.
 */
export function mergeKeptPrompts(causes: PendingCause[]): string {
	const only = causes[0]
	if (causes.length === 1 && only) return only.prompt
	const parts = causes.map(
		(c, i) => `Kept start ${i + 1} of ${causes.length} (${c.cause}, ${c.at}):\n${c.prompt}`,
	)
	return [
		`${causes.length} starts for this work arrived while your last run was still going. Handle them together in this one run, in the order they arrived.`,
		...parts,
	].join('\n\n')
}

/** The most starts one item keeps; a start past this is logged and not stored. */
export const MAX_PENDING_CAUSES = 20
/** The most prompt text one kept start stores. */
export const MAX_PENDING_PROMPT_CHARS = 8000

export interface WorkEnqueueInput extends WorkItemParams {
	workspaceId: string
	assigneeActorId: string
	/** The object the start is for, when it has one. */
	objectId: string | null
	/** Every object the start claims (its own plus config.covers_object_ids), sorted. */
	claimObjectIds: string[]
	/** The starting trigger's dedup_scope ('trigger' or null); decides the shape of the claim key. */
	dedupScope?: string | null
	/** Set when admission parked the start at the daily budget. */
	heldUntil?: string
	/** What the start said, stored if it is kept (enforce). */
	actionPrompt?: string
	triggerType?: string
	triggerSource?: string
	createdBy?: string
}

export interface WorkEnqueueResult {
	workItemId: string
	attempt: number
	/** Set when the start shares a claim with a live item: in shadow it still runs. */
	wouldCoalesceInto?: string
	/** Set when the start was a person's reply that woke an item blocked on a person. */
	woken?: boolean
	/** Enforce: the start was kept on this live item and must not run a session of its own. */
	coalescedInto?: string
	/** Enforce: the same delivery was recorded before, so nothing new runs. */
	replay?: boolean
}

/** An enforce-mode start for a human assignee: a blocked record, no session. */
export class HumanAssigneeStartError extends HTTPException {
	constructor(public readonly workItemId: string | null) {
		super(409, { message: 'This work is assigned to a person, so no agent run was started.' })
		this.name = 'HumanAssigneeStartError'
	}
}

export function buildPendingCause(input: WorkEnqueueInput, now: Date = new Date()): PendingCause {
	const own = new Set(input.objectId ? [input.objectId] : [])
	return {
		cause: input.cause,
		at: now.toISOString(),
		prompt: (input.actionPrompt ?? '').slice(0, MAX_PENDING_PROMPT_CHARS),
		trigger_id: input.triggerId ?? null,
		trigger_type: input.triggerType ?? null,
		trigger_source: input.triggerSource ?? null,
		comment_event_id: input.sourceCommentEventId ?? null,
		source_event_id: input.sourceEventId ?? null,
		caller_kind: input.callerKind ?? null,
		created_by: input.createdBy ?? null,
		covers_object_ids: input.claimObjectIds.filter((id) => !own.has(id)),
	}
}

// ── Keys ───────────────────────────────────────────────────────────────────

/**
 * The claim keys of a start. `<agent>:<object>` is exactly the key of the lock in createSession,
 * so the shadow report lines up with the session.start_deduped log lines. When the trigger sets
 * dedup_scope = 'trigger' the key adds the trigger, `<agent>:<object>:<trigger>`, so two different
 * jobs for one agent on one object hold separate claims. No object: one claim on the trigger.
 * Neither: one claim on the dedup key, so a manual start never coalesces.
 */
export function claimKeysFor(input: {
	assigneeActorId: string
	claimObjectIds: string[]
	triggerId?: string
	dedupKey: string
	dedupScope?: string | null
}): string[] {
	if (input.claimObjectIds.length > 0) {
		const suffix = input.dedupScope === 'trigger' && input.triggerId ? `:${input.triggerId}` : ''
		return [...new Set(input.claimObjectIds)]
			.sort()
			.map((id) => `${input.assigneeActorId}:${id}${suffix}`)
	}
	if (input.triggerId) return [`${input.assigneeActorId}:trigger:${input.triggerId}`]
	return [`${input.assigneeActorId}:${input.dedupKey}`]
}

/** The dedup_scope of a trigger: 'trigger', or null for the default (one claim per agent and object). */
export async function readTriggerDedupScope(
	db: Pick<Database, 'select'>,
	triggerId: string | undefined,
): Promise<string | null> {
	if (!triggerId) return null
	const [row] = await db
		.select({ dedupScope: triggers.dedupScope })
		.from(triggers)
		.where(eq(triggers.id, triggerId))
		.limit(1)
	return row?.dedupScope === 'trigger' ? 'trigger' : null
}

/**
 * For the lock in createSession in enforce: a live session that another trigger started, where
 * that trigger is also on dedup_scope = 'trigger', is a different job and does not block this
 * start. Anything else (a mention, a manual run, a trigger on the default scope) still does.
 */
export function isOtherScopedTriggerSession(triggerId: string): SQL {
	return sql`(${sessions.triggerId} IS NOT NULL AND ${sessions.triggerId} <> ${triggerId}
		AND EXISTS (SELECT 1 FROM triggers t WHERE t.id = ${sessions.triggerId} AND t.dedup_scope = 'trigger'))`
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
	if (input.existingWorkItemId) return linkExistingItem(tx, input)

	const claimKeys = claimKeysFor(input)
	const held = input.heldUntil !== undefined

	if (input.retryOfWorkItemId) {
		const reopened = await reopenItem(tx, input, claimKeys, held, {
			itemId: input.retryOfWorkItemId,
			fromStates: ['failed'],
			cause: null,
			log: 'work.retry_reopened',
		})
		if (reopened) return reopened
	}

	if (input.continueOfWorkItemId) {
		const reopened = await reopenItem(tx, input, claimKeys, held, {
			itemId: input.continueOfWorkItemId,
			fromStates: ['done', 'failed'],
			cause: 'continue',
			log: 'work.continue_reopened',
		})
		if (reopened) return reopened
	}

	if (input.cause === 'human_comment') {
		const woken = await wakeHumanBlock(tx, input, claimKeys, held)
		if (woken) return woken
	}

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
		// The same start was recorded before: a replay. Shadow reuses the item and counts one more
		// attempt, so the new session still carries a work item id. Enforce runs nothing: the
		// delivery was handled (or kept) the first time.
		const [existing] = await tx
			.update(workItems)
			.set({ attemptCount: sql`${workItems.attemptCount} + 1`, updatedAt: new Date() })
			.where(
				and(eq(workItems.workspaceId, input.workspaceId), eq(workItems.dedupKey, input.dedupKey)),
			)
			.returning({ id: workItems.id, attemptCount: workItems.attemptCount })
		if (!existing) throw new Error('work item dedup conflict but no row found')
		logger.info('work.dedup_replay', {
			workspaceId: input.workspaceId,
			workItemId: existing.id,
			dedupKey: input.dedupKey,
			mode,
		})
		return {
			workItemId: existing.id,
			attempt: existing.attemptCount,
			...(mode === 'enforce' ? { replay: true } : {}),
		}
	}

	// Two rounds in enforce: the holder can close while this start looks at it, and then the
	// claim is free on the second try.
	let holderId: string | undefined
	for (let round = 0; round < (mode === 'enforce' ? 2 : 1); round++) {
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
			return { workItemId: created.id, attempt: 1 }
		}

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
		holderId = holder?.workItemId
		await tx.delete(workItemClaims).where(eq(workItemClaims.workItemId, created.id))

		if (mode === 'enforce' && holderId) {
			const kept = await appendPendingCause(
				tx,
				input.workspaceId,
				holderId,
				buildPendingCause(input),
			)
			if (kept) {
				const now = new Date()
				await tx
					.update(workItems)
					.set({ state: 'coalesced', coalescedInto: holderId, closedAt: now, updatedAt: now })
					.where(eq(workItems.id, created.id))
				logger.info('work.coalesced', {
					workspaceId: input.workspaceId,
					actorId: input.assigneeActorId,
					objectId: input.objectId,
					cause: input.cause,
					coalescedInto: holderId,
					by: 'claim',
				})
				return { workItemId: created.id, attempt: 1, coalescedInto: holderId }
			}
		}
	}

	// A live item already holds one of the claims. Shadow blocks nothing: the start still runs and
	// carries this item, but the item is written as coalesced and holds no claim, so the report can
	// count it and the holder keeps the claim. Enforce lands here only when the holder could not
	// keep the start; it runs, as a gate that cannot hold must not stop work.
	await tx
		.update(workItems)
		.set({ state: 'coalesced', coalescedInto: holderId ?? null, updatedAt: new Date() })
		.where(eq(workItems.id, created.id))
	logWouldCoalesce(input, holderId ?? null, 'claim')
	return {
		workItemId: created.id,
		attempt: 1,
		wouldCoalesceInto: holderId,
	}
}

/** A follow-up item already exists and holds its claims: the new session only links to it. */
async function linkExistingItem(
	tx: Transaction,
	input: WorkEnqueueInput,
): Promise<WorkEnqueueResult> {
	const [row] = await tx
		.select({ id: workItems.id, attemptCount: workItems.attemptCount })
		.from(workItems)
		.where(eq(workItems.id, input.existingWorkItemId as string))
		.limit(1)
	if (!row) throw new Error('follow-up work item not found')
	if (input.heldUntil !== undefined) {
		await tx
			.update(workItems)
			.set({
				state: 'deferred',
				deferredUntil: new Date(input.heldUntil),
				deferredReason: 'daily_budget',
				updatedAt: new Date(),
			})
			.where(eq(workItems.id, row.id))
	}
	return { workItemId: row.id, attempt: row.attemptCount }
}

/**
 * Keeps a start on a live item, in one statement: the item runs it once after the current run.
 * False when the item is no longer live (it closed in this instant), so the caller starts the work
 * itself. The row lock makes this and the close in settleSession take turns: whichever comes
 * second sees the other's write.
 */
async function appendPendingCause(
	tx: Transaction,
	workspaceId: string,
	holderId: string,
	cause: PendingCause,
): Promise<boolean> {
	const rows = await tx
		.update(workItems)
		.set({
			pendingCauses: sql`CASE WHEN jsonb_array_length(${workItems.pendingCauses}) < ${MAX_PENDING_CAUSES}
				THEN ${workItems.pendingCauses} || ${JSON.stringify([cause])}::jsonb
				ELSE ${workItems.pendingCauses} END`,
			updatedAt: new Date(),
		})
		.where(
			and(
				eq(workItems.workspaceId, workspaceId),
				eq(workItems.id, holderId),
				inArray(workItems.state, [...LIVE_WORK_STATES]),
			),
		)
		.returning({ id: workItems.id, pendingCauses: workItems.pendingCauses })
	const row = rows[0]
	if (row && Array.isArray(row.pendingCauses) && row.pendingCauses.length >= MAX_PENDING_CAUSES) {
		logger.warn('work.pending_cap', { workspaceId, workItemId: holderId })
	}
	return rows.length > 0
}

/**
 * A retry or a continue runs on the item the earlier attempt ran on: the item goes back to
 * running, takes its claims again and counts one more attempt. That is the only place such a
 * start is counted, so a retry that restores a snapshot (parentSessionId) is one attempt, not two.
 * Returns null when the item cannot be reopened (it is not in one of the allowed states, belongs to
 * another agent, or a live item now holds the claim); the start then records a new item as before.
 */
async function reopenItem(
	tx: Transaction,
	input: WorkEnqueueInput,
	claimKeys: string[],
	held: boolean,
	how: {
		itemId: string
		fromStates: string[]
		/** The cause the item carries from now on; null keeps the one it had. */
		cause: WorkCause | null
		log: string
	},
): Promise<WorkEnqueueResult | null> {
	const [item] = await tx
		.select({ id: workItems.id, attemptCount: workItems.attemptCount })
		.from(workItems)
		.where(
			and(
				eq(workItems.id, how.itemId),
				eq(workItems.workspaceId, input.workspaceId),
				eq(workItems.assigneeActorId, input.assigneeActorId),
				inArray(workItems.state, how.fromStates),
			),
		)
		.limit(1)
	if (!item) return null
	const claimed = await tx
		.insert(workItemClaims)
		.values(
			claimKeys.map((claimKey) => ({
				workItemId: item.id,
				workspaceId: input.workspaceId,
				claimKey,
			})),
		)
		.onConflictDoNothing({ target: [workItemClaims.workspaceId, workItemClaims.claimKey] })
		.returning({ claimKey: workItemClaims.claimKey })
	if (claimed.length !== claimKeys.length) {
		await tx.delete(workItemClaims).where(eq(workItemClaims.workItemId, item.id))
		return null
	}
	const [reopened] = await tx
		.update(workItems)
		.set({
			state: held ? 'deferred' : 'running',
			deferredUntil: held ? new Date(input.heldUntil as string) : null,
			deferredReason: held ? 'daily_budget' : null,
			attemptCount: sql`${workItems.attemptCount} + 1`,
			...(how.cause ? { cause: how.cause } : {}),
			closedAt: null,
			updatedAt: new Date(),
		})
		.where(and(eq(workItems.id, item.id), inArray(workItems.state, how.fromStates)))
		.returning({ attemptCount: workItems.attemptCount })
	if (!reopened) throw new Error('work item could not be reopened')
	logger.info(how.log, {
		workspaceId: input.workspaceId,
		workItemId: item.id,
		attempt: reopened.attemptCount,
	})
	return { workItemId: item.id, attempt: reopened.attemptCount }
}

/**
 * A person's reply wakes an item that is blocked on a person: the item goes back to running (or
 * deferred at the daily budget), counts one more attempt and the new session carries it, instead
 * of the reply being coalesced into the waiting item and lost. Only a start whose cause is
 * human_comment (the author is a person) does this, and only for the same agent. Returns null when
 * no such waiting item holds the claim; the start then goes on as before.
 */
async function wakeHumanBlock(
	tx: Transaction,
	input: WorkEnqueueInput,
	claimKeys: string[],
	held: boolean,
): Promise<WorkEnqueueResult | null> {
	const [waiting] = await tx
		.select({ id: workItems.id })
		.from(workItemClaims)
		.innerJoin(workItems, eq(workItems.id, workItemClaims.workItemId))
		.where(
			and(
				eq(workItemClaims.workspaceId, input.workspaceId),
				inArray(workItemClaims.claimKey, claimKeys),
				eq(workItems.state, 'blocked'),
				eq(workItems.blockedReason, HUMAN_BLOCK_REASON),
				eq(workItems.assigneeActorId, input.assigneeActorId),
			),
		)
		.limit(1)
	if (!waiting) return null
	const [woken] = await tx
		.update(workItems)
		.set({
			state: held ? 'deferred' : 'running',
			deferredUntil: held ? new Date(input.heldUntil as string) : null,
			deferredReason: held ? 'daily_budget' : null,
			attemptCount: sql`${workItems.attemptCount} + 1`,
			blockedReason: null,
			blockedQuestion: null,
			blockedOnActorId: null,
			blockedOnObjectId: null,
			sourceCommentEventId: input.sourceCommentEventId ?? null,
			closedAt: null,
			updatedAt: new Date(),
		})
		.where(and(eq(workItems.id, waiting.id), eq(workItems.state, 'blocked')))
		.returning({ attemptCount: workItems.attemptCount })
	// Another reply won the wake a moment ago: this start is then a plain second start.
	if (!woken) return null
	logger.info('work.woken', {
		workspaceId: input.workspaceId,
		workItemId: waiting.id,
		attempt: woken.attemptCount,
	})
	return { workItemId: waiting.id, attempt: woken.attemptCount, woken: true }
}

/**
 * A start that the existing lock in createSession dropped: no session row is made, so the item is
 * a coalesced record with no session, pointing at the item of the live session. Returns the new
 * record's id and what it points at, so the start call can report them. Never throws.
 */
export async function recordDroppedStart(
	tx: Transaction,
	mode: Exclude<WorkItemsMode, 'off'>,
	input: WorkEnqueueInput,
	liveSessionId: string,
): Promise<{ workItemId: string | null; coalescedInto: string | null }> {
	try {
		return await tx.transaction(async (sp) => {
			const [live] = await sp
				.select({ workItemId: sessions.workItemId })
				.from(sessions)
				.where(eq(sessions.id, liveSessionId))
				.limit(1)
			const [dropped] = await sp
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
				.returning({ id: workItems.id })
			logWouldCoalesce(input, live?.workItemId ?? null, 'lock')
			return { workItemId: dropped?.id ?? null, coalescedInto: live?.workItemId ?? null }
		})
	} catch (err) {
		logger.error('work.enqueue_failed', {
			workspaceId: input.workspaceId,
			actorId: input.assigneeActorId,
			objectId: input.objectId,
			dedupKey: input.dedupKey,
			dropped: true,
			error: String(err),
		})
		return { workItemId: null, coalescedInto: null }
	}
}

export interface CoalesceResult {
	/** False only when the live session ended in this instant: the caller starts the work itself. */
	coalesced: boolean
	workItemId: string | null
	coalescedInto: string | null
}

/**
 * Enforce: a start that the lock found a live session for is kept on that session's item, to run
 * once after it. The record of the kept start (state coalesced) is written first, so a second
 * delivery of the same event hits the dedup key and keeps nothing twice.
 */
export async function coalesceDroppedStart(
	tx: Transaction,
	input: WorkEnqueueInput,
	live: { id: string; workItemId: string | null },
): Promise<CoalesceResult> {
	try {
		return await tx.transaction(async (sp) => {
			const holderId = live.workItemId
			const [dropped] = await sp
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
					mode: 'enforce',
					state: 'coalesced',
					coalescedInto: holderId,
					closedAt: new Date(),
				})
				.onConflictDoNothing({ target: [workItems.workspaceId, workItems.dedupKey] })
				.returning({ id: workItems.id })
			if (!dropped) {
				// The same delivery was kept before: nothing more to keep.
				const [existing] = await sp
					.select({ id: workItems.id })
					.from(workItems)
					.where(
						and(
							eq(workItems.workspaceId, input.workspaceId),
							eq(workItems.dedupKey, input.dedupKey),
						),
					)
					.limit(1)
				logger.info('work.dedup_replay', {
					workspaceId: input.workspaceId,
					workItemId: existing?.id ?? null,
					dedupKey: input.dedupKey,
					mode: 'enforce',
				})
				return { coalesced: true, workItemId: existing?.id ?? null, coalescedInto: holderId }
			}
			// A session that began before the record was written has no item to keep the start on:
			// the lock still drops it, as it always did.
			if (!holderId) {
				logWouldCoalesce(input, null, 'lock')
				return { coalesced: true, workItemId: dropped.id, coalescedInto: null }
			}
			const kept = await appendPendingCause(
				sp as unknown as Transaction,
				input.workspaceId,
				holderId,
				buildPendingCause(input),
			)
			if (kept) {
				logger.info('work.coalesced', {
					workspaceId: input.workspaceId,
					actorId: input.assigneeActorId,
					objectId: input.objectId,
					cause: input.cause,
					coalescedInto: holderId,
					by: 'lock',
				})
				return { coalesced: true, workItemId: dropped.id, coalescedInto: holderId }
			}
			// The item is not live. If the session ended in this instant, the work starts normally.
			const [stillLive] = await sp
				.select({ id: sessions.id })
				.from(sessions)
				.where(and(eq(sessions.id, live.id), inArray(sessions.status, LIVE_SESSION_STATUSES)))
				.limit(1)
			if (stillLive) {
				logger.error('work.coalesce_lost', {
					workspaceId: input.workspaceId,
					workItemId: holderId,
					dedupKey: input.dedupKey,
				})
				return { coalesced: true, workItemId: dropped.id, coalescedInto: holderId }
			}
			await sp.delete(workItems).where(eq(workItems.id, dropped.id))
			return { coalesced: false, workItemId: null, coalescedInto: null }
		})
	} catch (err) {
		// Fail like the lock does: drop the start, as before this task.
		logger.error('work.enqueue_failed', {
			workspaceId: input.workspaceId,
			actorId: input.assigneeActorId,
			objectId: input.objectId,
			dedupKey: input.dedupKey,
			dropped: true,
			error: String(err),
		})
		return { coalesced: true, workItemId: null, coalescedInto: null }
	}
}

/**
 * Enforce: a start for a person is a blocked record and no session. It holds no claim, so a
 * second start is recorded again (its dedup key still stops a replay).
 */
export async function recordBlockedHumanStart(
	db: Database,
	input: WorkEnqueueInput,
): Promise<string | null> {
	try {
		const [row] = await db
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
				mode: 'enforce',
				state: 'blocked',
				blockedOnActorId: input.assigneeActorId,
				blockedReason: 'human_assignee',
				blockedQuestion: (input.actionPrompt ?? '').slice(0, 1000) || null,
			})
			.onConflictDoNothing({ target: [workItems.workspaceId, workItems.dedupKey] })
			.returning({ id: workItems.id })
		return row?.id ?? null
	} catch (err) {
		logger.error('work.enqueue_failed', {
			workspaceId: input.workspaceId,
			actorId: input.assigneeActorId,
			dedupKey: input.dedupKey,
			blocked: true,
			error: String(err),
		})
		return null
	}
}

/**
 * The session a kept or replayed start reports: the newest session of the item it was kept on, or
 * of that item's parent when the item is a follow-up still waiting to start. Null when there is
 * none, and the start then runs.
 */
export async function findSessionForWorkItem(
	tx: Transaction,
	workItemId: string,
): Promise<typeof sessions.$inferSelect | null> {
	const latestSession = async (itemId: string) => {
		const [row] = await tx
			.select()
			.from(sessions)
			.where(eq(sessions.workItemId, itemId))
			.orderBy(desc(sessions.createdAt))
			.limit(1)
		return row ?? null
	}
	const own = await latestSession(workItemId)
	if (own) return own
	const [item] = await tx
		.select({ parent: workItems.parentWorkItemId, coalescedInto: workItems.coalescedInto })
		.from(workItems)
		.where(eq(workItems.id, workItemId))
		.limit(1)
	if (!item) return null
	if (item.parent) return latestSession(item.parent)
	if (!item.coalescedInto) return null
	// A kept start has no session of its own. Report the run it was kept on, or the follow-up
	// that took it over once that run ended, so a redelivery of the same start never runs again.
	const [followUp] = await tx
		.select({ id: workItems.id })
		.from(workItems)
		.where(eq(workItems.parentWorkItemId, item.coalescedInto))
		.limit(1)
	const followUpSession = followUp ? await latestSession(followUp.id) : null
	return followUpSession ?? (await latestSession(item.coalescedInto))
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

interface ClosedItemRow {
	workspaceId: string
	objectId: string | null
	assigneeActorId: string
	claimKey: string
	mode: string
	attemptCount: number
	maxAttempts: number
	pendingCauses: unknown
}

/**
 * Closes the item of a session that has just reached a terminal status, inside the same
 * transaction. Call it only when the compare-and-set on the status won, and never for a pause
 * (a paused session may resume). An item that another live session still carries stays open.
 * When the item kept starts while it ran, the same transaction creates one follow-up item that
 * takes over the claims and carries them; its id comes back so the caller starts it after commit.
 * `closed` is true only when this call ended the item (false when another live session still
 * carries it, it was no longer live, or the close failed).
 * Never throws.
 */
export async function closeWorkItemForSession(
	tx: Transaction,
	sessionId: string,
	workItemId: string,
	close: WorkItemClose,
): Promise<{ closed: boolean; followUpId: string | null }> {
	try {
		return await tx.transaction(async (sp) => {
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
			if (other) return { closed: false, followUpId: null }
			return closeItemRow(sp as unknown as Transaction, workItemId, sessionId, {
				state: stateForStatus(close.status),
				outcome: {
					status: close.status,
					reason_code: close.reasonCode ?? null,
					human_message: close.humanMessage ?? null,
					summary: close.summary ?? null,
					reported_by: 'platform',
				},
			})
		})
	} catch (err) {
		logger.error('work.close_failed', { sessionId, workItemId, error: String(err) })
		return { closed: false, followUpId: null }
	}
}

/**
 * One statement ends the item and reads what it kept; claims go in the same transaction. The row
 * lock on the update is what makes a start arriving now either land in the kept list (it ran
 * first) or find the item closed (it ran second).
 */
async function closeItemRow(
	tx: Transaction,
	workItemId: string,
	sessionId: string | null,
	end: { state: 'done' | 'failed' | 'cancelled'; outcome: WorkItemOutcome },
): Promise<{ closed: boolean; followUpId: string | null }> {
	const now = new Date()
	const [closed] = await tx
		.update(workItems)
		.set({ state: end.state, lastOutcome: end.outcome, closedAt: now, updatedAt: now })
		.where(and(eq(workItems.id, workItemId), inArray(workItems.state, [...LIVE_WORK_STATES])))
		.returning({
			workspaceId: workItems.workspaceId,
			objectId: workItems.objectId,
			assigneeActorId: workItems.assigneeActorId,
			claimKey: workItems.claimKey,
			mode: workItems.mode,
			attemptCount: workItems.attemptCount,
			maxAttempts: workItems.maxAttempts,
			pendingCauses: workItems.pendingCauses,
		})
	const claims = await tx
		.select({ claimKey: workItemClaims.claimKey })
		.from(workItemClaims)
		.where(eq(workItemClaims.workItemId, workItemId))
	await tx.delete(workItemClaims).where(eq(workItemClaims.workItemId, workItemId))
	if (!closed) return { closed: false, followUpId: null }
	const causes = Array.isArray(closed.pendingCauses) ? (closed.pendingCauses as PendingCause[]) : []
	if (causes.length === 0) return { closed: true, followUpId: null }
	const followUpId = await createFollowUp(tx, workItemId, sessionId, closed, causes, claims)
	return { closed: true, followUpId }
}

async function createFollowUp(
	tx: Transaction,
	parentId: string,
	parentSessionId: string | null,
	parent: ClosedItemRow,
	causes: PendingCause[],
	claims: { claimKey: string }[],
): Promise<string | null> {
	const first = causes[0]
	if (!first) return null
	const base = {
		workspaceId: parent.workspaceId,
		objectId: parent.objectId,
		assigneeActorId: parent.assigneeActorId,
		cause: first.cause,
		triggerId: first.trigger_id,
		parentWorkItemId: parentId,
		parentSessionId,
		// One follow-up per item: the unique dedup key is what makes a second close a no-op.
		dedupKey: `followup:${parentId}`,
		claimKey: parent.claimKey,
		mode: parent.mode,
		attemptCount: parent.attemptCount + 1,
		maxAttempts: parent.maxAttempts,
		pendingCauses: causes,
	}
	if (parent.attemptCount >= parent.maxAttempts) {
		// A follow-up that keeps producing follow-ups stops here. The kept starts stay on the record.
		await tx
			.insert(workItems)
			.values({
				...base,
				state: 'failed',
				closedAt: new Date(),
				lastOutcome: {
					status: 'failed',
					reason_code: 'max_attempts',
					human_message: 'Repeat starts were kept but the follow-up limit was reached',
					summary: null,
					reported_by: 'platform',
				},
			})
			.onConflictDoNothing({ target: [workItems.workspaceId, workItems.dedupKey] })
		logger.warn('work.follow_up_capped', {
			workspaceId: parent.workspaceId,
			workItemId: parentId,
			kept: causes.length,
		})
		return null
	}
	const [followUp] = await tx
		.insert(workItems)
		.values({ ...base, state: 'queued' })
		.onConflictDoNothing({ target: [workItems.workspaceId, workItems.dedupKey] })
		.returning({ id: workItems.id })
	if (!followUp) return null
	const keys = claims.length > 0 ? claims.map((c) => c.claimKey) : [parent.claimKey]
	await tx
		.insert(workItemClaims)
		.values(
			keys.map((claimKey) => ({
				workItemId: followUp.id,
				workspaceId: parent.workspaceId,
				claimKey,
			})),
		)
		.onConflictDoNothing({ target: [workItemClaims.workspaceId, workItemClaims.claimKey] })
	logger.info('work.follow_up_created', {
		workspaceId: parent.workspaceId,
		parentWorkItemId: parentId,
		workItemId: followUp.id,
		kept: causes.length,
	})
	return followUp.id
}

function stateForStatus(status: WorkItemClose['status']): 'done' | 'failed' | 'cancelled' {
	if (status === 'completed') return 'done'
	if (status === 'user_stopped') return 'cancelled'
	return 'failed'
}

// ── Follow-up dispatch ─────────────────────────────────────────────────────

export interface FollowUpToStart {
	id: string
	workspaceId: string
	objectId: string | null
	assigneeActorId: string
	parentWorkItemId: string | null
	parentSessionId: string | null
	attemptCount: number
	causes: PendingCause[]
}

/**
 * Takes a waiting follow-up (queued, or deferred and due) in one statement and returns what it
 * carries, so two callers cannot both start it. Null when it is not waiting.
 */
export async function takeFollowUpForDispatch(
	db: Database,
	id: string,
	now: Date = new Date(),
): Promise<FollowUpToStart | null> {
	const [row] = await db
		.update(workItems)
		.set({
			state: 'running',
			startedAt: now,
			updatedAt: now,
			deferredUntil: null,
			deferredReason: null,
		})
		.where(
			and(
				eq(workItems.id, id),
				sql`${workItems.parentWorkItemId} IS NOT NULL`,
				sql`(${workItems.state} = 'queued' OR (${workItems.state} = 'deferred' AND ${workItems.deferredUntil} <= ${now.toISOString()}::timestamptz))`,
			),
		)
		.returning({
			id: workItems.id,
			workspaceId: workItems.workspaceId,
			objectId: workItems.objectId,
			assigneeActorId: workItems.assigneeActorId,
			parentWorkItemId: workItems.parentWorkItemId,
			parentSessionId: workItems.parentSessionId,
			attemptCount: workItems.attemptCount,
			pendingCauses: workItems.pendingCauses,
		})
	if (!row) return null
	return {
		id: row.id,
		workspaceId: row.workspaceId,
		objectId: row.objectId,
		assigneeActorId: row.assigneeActorId,
		parentWorkItemId: row.parentWorkItemId,
		parentSessionId: row.parentSessionId,
		attemptCount: row.attemptCount,
		causes: Array.isArray(row.pendingCauses) ? (row.pendingCauses as PendingCause[]) : [],
	}
}

/**
 * The follow-up has started its session: drop the first `taken` kept starts it carried. A start
 * kept after it was taken stays, and runs as the next follow-up.
 */
export async function finishFollowUpDispatch(
	db: Database,
	id: string,
	taken: number,
): Promise<void> {
	await db
		.update(workItems)
		.set({
			pendingCauses: sql`COALESCE((
				SELECT jsonb_agg(t.e ORDER BY t.i)
				FROM jsonb_array_elements(${workItems.pendingCauses}) WITH ORDINALITY AS t(e, i)
				WHERE t.i > ${taken}::int
			), '[]'::jsonb)`,
			updatedAt: new Date(),
		})
		.where(eq(workItems.id, id))
}

const DISPATCH_RETRY_MS = 2 * 60_000

/**
 * The follow-up could not start (the start was refused, or threw). It waits and tries again; at
 * the attempt cap it fails and its kept starts stay on the record. Never throws.
 */
export async function failFollowUpDispatch(
	db: Database,
	id: string,
	error: unknown,
	now: Date = new Date(),
): Promise<void> {
	try {
		await db.transaction(async (tx) => {
			const [row] = await tx
				.update(workItems)
				.set({
					attemptCount: sql`${workItems.attemptCount} + 1`,
					state: sql`CASE WHEN ${workItems.attemptCount} + 1 >= ${workItems.maxAttempts} THEN 'failed' ELSE 'deferred' END`,
					deferredUntil: new Date(now.getTime() + DISPATCH_RETRY_MS),
					deferredReason: 'dispatch_failed',
					closedAt: sql`CASE WHEN ${workItems.attemptCount} + 1 >= ${workItems.maxAttempts} THEN now() ELSE NULL END`,
					lastOutcome: sql`CASE WHEN ${workItems.attemptCount} + 1 >= ${workItems.maxAttempts}
						THEN ${JSON.stringify({
							status: 'failed',
							reason_code: 'dispatch_failed',
							human_message: 'The follow-up could not be started',
							summary: String(error).slice(0, 500),
							reported_by: 'platform',
						})}::jsonb ELSE ${workItems.lastOutcome} END`,
					updatedAt: now,
				})
				.where(and(eq(workItems.id, id), eq(workItems.state, 'running')))
				.returning({ state: workItems.state })
			if (row?.state === 'failed') {
				await tx.delete(workItemClaims).where(eq(workItemClaims.workItemId, id))
			}
		})
	} catch (err) {
		logger.error('work.follow_up_fail_write_failed', { workItemId: id, error: String(err) })
	}
}

/** Follow-ups that are waiting with no session: queued for a while, or deferred and due. */
export async function listFollowUpsToDispatch(
	db: Database,
	now: Date = new Date(),
	limit = 50,
): Promise<string[]> {
	const rows = await db
		.select({ id: workItems.id })
		.from(workItems)
		.where(
			and(
				sql`${workItems.parentWorkItemId} IS NOT NULL`,
				sql`(
					(${workItems.state} = 'queued' AND ${workItems.updatedAt} < ${new Date(now.getTime() - 15_000).toISOString()}::timestamptz)
					OR (${workItems.state} = 'deferred' AND ${workItems.deferredUntil} <= ${now.toISOString()}::timestamptz)
				)`,
				sql`NOT EXISTS (SELECT 1 FROM sessions s WHERE s.work_item_id = ${workItems.id})`,
			),
		)
		.orderBy(workItems.updatedAt)
		.limit(limit)
	return rows.map((r) => r.id)
}

// ── Backfill ───────────────────────────────────────────────────────────────

const BACKFILL_BATCH = 500
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * When the switch goes on, a session that is already live gets one record (cause backfill), so its
 * claim holds from the first minute. No history is backfilled. Safe to run twice: the dedup key is
 * the session id. Returns how many sessions it linked. Never throws.
 */
export async function backfillLiveSessions(
	db: Database,
	workspaceId: string,
	mode: Exclude<WorkItemsMode, 'off'>,
): Promise<number> {
	try {
		const live = await db
			.select({
				id: sessions.id,
				actorId: sessions.actorId,
				objectId: sessions.initiatedFromObjectId,
				config: sessions.config,
				triggerId: sessions.triggerId,
			})
			.from(sessions)
			.where(
				and(
					eq(sessions.workspaceId, workspaceId),
					sql`${sessions.workItemId} IS NULL`,
					sql`${sessions.conversationId} IS NULL`,
					inArray(sessions.status, LIVE_SESSION_STATUSES),
				),
			)
			.limit(BACKFILL_BATCH)
		let linked = 0
		for (const session of live) {
			const covers = (session.config as { covers_object_ids?: unknown } | null)?.covers_object_ids
			const claimObjectIds = [
				...new Set([
					...(session.objectId ? [session.objectId] : []),
					...(Array.isArray(covers)
						? covers.filter((v): v is string => typeof v === 'string' && UUID_RE.test(v))
						: []),
				]),
			].sort()
			const dedupKey = `backfill:${session.id}`
			const keys = claimKeysFor({
				assigneeActorId: session.actorId,
				claimObjectIds,
				triggerId: session.triggerId ?? undefined,
				dedupKey,
				dedupScope: await readTriggerDedupScope(db, session.triggerId ?? undefined),
			})
			await db.transaction(async (tx) => {
				const [item] = await tx
					.insert(workItems)
					.values({
						workspaceId,
						objectId: session.objectId,
						assigneeActorId: session.actorId,
						cause: 'backfill',
						triggerId: session.triggerId,
						dedupKey,
						claimKey: keys[0] ?? dedupKey,
						mode,
						state: 'running',
					})
					.onConflictDoNothing({ target: [workItems.workspaceId, workItems.dedupKey] })
					.returning({ id: workItems.id })
				if (!item) return
				await tx
					.insert(workItemClaims)
					.values(keys.map((claimKey) => ({ workItemId: item.id, workspaceId, claimKey })))
					.onConflictDoNothing({ target: [workItemClaims.workspaceId, workItemClaims.claimKey] })
				await tx
					.update(sessions)
					.set({ workItemId: item.id, attempt: 1 })
					.where(and(eq(sessions.id, session.id), sql`${sessions.workItemId} IS NULL`))
				linked += 1
			})
		}
		logger.info('work.backfilled', { workspaceId, mode, linked })
		return linked
	} catch (err) {
		logger.error('work.backfill_failed', { workspaceId, error: String(err) })
		return 0
	}
}

// ── Reconcile ──────────────────────────────────────────────────────────────

const RECONCILE_BATCH = 200

/**
 * Closes live items whose sessions are all terminal or gone: a hard-deleted session row, or a
 * settle whose hook was skipped, never reaches closeWorkItemForSession. Idempotent. An item that
 * kept starts hands them to a follow-up, as a normal close does. A follow-up that is waiting to
 * start and a blocked item (a person holds it) are left alone. A follow-up it creates is started
 * by the dispatch pass (listFollowUpsToDispatch). Returns how many items it closed.
 */
export async function reconcileWorkItems(db: Database, now: Date = new Date()): Promise<number> {
	const stuck = await db
		.select({ id: workItems.id })
		.from(workItems)
		.where(
			and(
				inArray(workItems.state, [...LIVE_WORK_STATES]),
				// A spending-budget block (services/work-budget.ts), a block on a person's answer
				// (services/work-continue.ts) and a start for a person (human_assignee) have no session
				// by design: they wait for a person, so they are not stuck items.
				sql`COALESCE(${workItems.blockedReason}, '') NOT IN ('budget', ${HUMAN_BLOCK_REASON}, 'human_assignee')`,
				// Give a fresh item time to get its session: the session row is inserted in the
				// same transaction, so an old live item with no live session is genuinely stuck.
				sql`${workItems.updatedAt} < ${new Date(now.getTime() - 5 * 60_000).toISOString()}::timestamptz`,
				sql`NOT (${workItems.parentWorkItemId} IS NOT NULL AND ${workItems.state} IN ('queued', 'deferred')
					AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.work_item_id = ${workItems.id}))`,
				sql`NOT EXISTS (
					SELECT 1 FROM sessions s
					WHERE s.work_item_id = ${workItems.id}
					AND s.status IN ('pending', 'starting', 'queued', 'running', 'paused')
				)`,
			),
		)
		.limit(RECONCILE_BATCH)
	if (stuck.length === 0) return 0
	let followUps = 0
	for (const { id } of stuck) {
		const result = await db.transaction((tx) =>
			closeItemRow(tx, id, null, {
				state: 'failed',
				outcome: {
					status: 'failed',
					reason_code: 'reconciled',
					human_message: null,
					summary: 'No live session was left for this item',
					reported_by: 'platform',
				},
			}),
		)
		if (result.followUpId) followUps += 1
	}
	logger.warn('work.reconciled', { count: stuck.length, followUps })
	return stuck.length
}
