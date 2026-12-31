import type { Transaction } from '@maskin/db'
import { objects, subscriptions } from '@maskin/db/schema'
import { TARGET_TYPE } from '@maskin/ext-targets/shared'
import {
	OBJECT_DIFF_FIELDS,
	TERMINAL_BET_STATUSES,
	computeChanges,
	loopStatusTurnsTriggersOff,
	type updateObjectSchema,
} from '@maskin/shared'
import { and, eq, ne } from 'drizzle-orm'
import type { z } from 'zod'
import { recordStatusMove } from './action-decision-record'
import { trackAgentOnboardingDone } from './analytics/agent-onboarding-events'
import { trackSupportItemResolved } from './analytics/support-events'
import {
	type EditCaller,
	guardEdit,
	isEditLocked,
	lockedTriggerIds,
	objectGuardPayload,
} from './edit-lock'
import { type ApiErrorResponse, createApiError } from './errors'
import { recordEvent } from './events/record-event'
import { dropRowsForEditAfterRelease } from './held-sends/signals'
import { logger } from './logger'
import { insertNotificationsWithEvents } from './notifications'
import {
	OutcomeCheckRequiredError,
	passedRoundStillValid,
	requiresOutcomeCheck,
} from './outcome-check'
import { touchedPayloadFields, voidPendingIfStale } from './pending-item-changes'
import { SuccessEventRefusedError, successEventRefusal } from './success-event'
import { withActualReadStamp } from './target-read-date'
import { switchTriggersEnabled } from './trigger-enabled-change'

type ObjectUpdate = z.infer<typeof updateObjectSchema>

/** The answer for a write the lock refused. */
export type LockRefusal = { status: 403 | 423; body: ApiErrorResponse }

export interface ApplyObjectUpdateInput {
	id: string
	actorId: string
	body: ObjectUpdate
	sessionId?: string
	/** The caller's actor type. Left unset by callers that act for a person (a card tap). */
	actorType?: string
	/** Apply only if the object is still in this status, checked under the row lock. */
	onlyIfStatus?: string
	/**
	 * The outcome check round that passed for this close. An agent's close of a job with an
	 * approved done-when list is refused without it (see lib/outcome-check.ts).
	 */
	outcomeCheckId?: string
	/** The change is a tap on a decision card: the card answer holds the record, so none is written here. */
	viaCard?: boolean
}

/**
 * The lock, checked on the row as read under the row lock (not on an earlier read, so an agent's
 * write racing a person's Lock cannot slip through). Only a call that says who made it is checked:
 * system writers and a person's card tap leave actorType unset and pass.
 */
async function checkLock(
	tx: Transaction,
	input: ApplyObjectUpdateInput,
	current: typeof objects.$inferSelect,
): Promise<
	| { lockRefusal: LockRefusal }
	| { lockRefusal: null; propose: boolean; lockChangedTo: boolean | null }
> {
	if (input.actorType === undefined)
		return { lockRefusal: null, propose: false, lockChangedTo: null }
	const caller: EditCaller = {
		actorId: input.actorId,
		actorType: input.actorType,
		workspaceId: current.workspaceId,
	}
	const guard = await guardEdit(tx, {
		kind: 'object',
		id: input.id,
		caller,
		operation: 'update',
		payload: objectGuardPayload(input.body as Record<string, unknown>),
		entity: {
			workspaceId: current.workspaceId,
			metadata: current.metadata,
			objectType: current.type,
		},
		deferProposal: true,
	})
	if (guard.refusal) return { lockRefusal: guard.refusal }

	// An agent that switches a flow on or off also switches every trigger listed in it. Refuse when
	// any of those triggers is locked, or an agent could pause an unlocked flow and so switch off a
	// locked trigger.
	if (
		input.actorType !== 'human' &&
		!guard.propose &&
		current.type === 'loop' &&
		input.body.status !== undefined &&
		loopStatusTurnsTriggersOff(current.status) !== loopStatusTurnsTriggersOff(input.body.status)
	) {
		const raw = (current.metadata as Record<string, unknown> | null)?.trigger_ids
		const ids = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : []
		if ((await lockedTriggerIds(tx, ids)).length > 0) {
			return {
				lockRefusal: {
					status: 423,
					body: createApiError(
						'LOCKED',
						'A trigger in this flow is locked, so an agent cannot switch the flow on or off. A person must make this change. Do not retry this call.',
						undefined,
						'Tell the person the flow has a locked trigger and what you wanted to change.',
					),
				},
			}
		}
	}
	return { lockRefusal: null, propose: guard.propose === true, lockChangedTo: guard.lockChangedTo }
}

export interface ApplyObjectUpdateResult {
	/** The updated row; unset when the object is gone or `onlyIfStatus` did not hold. */
	row?: typeof objects.$inferSelect
	/** Set when `onlyIfStatus` did not hold: the status the object is in now. */
	staleStatus?: string | null
	/** Set when `expected_updated_at` did not match: when the object last changed. Nothing was written. */
	staleUpdatedAt?: Date | null
	/** Set when the object is locked and the caller is an agent: the refusal to answer with. Nothing was written. */
	lockRefusal?: LockRefusal
	/**
	 * Set when an agent's edit of a locked object was let through the guard on purpose: nothing was
	 * written, and the caller stores the change as a pending change (proposeChange).
	 */
	propose?: boolean
	/** Set on a written row when this write turned the lock on (true) or off (false). */
	lockChangedTo?: boolean | null
}

/** Thrown when an append or replace cannot be applied. Nothing is written. Maps to a 400. */
export class BodyEditError extends Error {
	constructor(message: string) {
		super(`${message} Nothing was written.`)
		this.name = 'BodyEditError'
	}
}

/**
 * The new body for an update that sends append or replace, worked out from the body as stored
 * (the caller holds the row lock). Returns undefined when the update has neither. Throws
 * BodyEditError when it mixes them with content or with each other, or when the piece to replace
 * is missing or matches more than once without all.
 */
export function editBody(
	stored: string | null,
	edit: Pick<ObjectUpdate, 'content' | 'append' | 'replace'>,
): string | undefined {
	const { content, append, replace } = edit
	if (append === undefined && replace === undefined) return undefined
	if (content !== undefined) {
		throw new BodyEditError(
			'Send either content (the whole body) or one of append and replace, not both.',
		)
	}
	if (append !== undefined && replace !== undefined) {
		throw new BodyEditError('Send append or replace, not both, on one entry.')
	}
	const body = stored ?? ''
	if (append !== undefined) return body + append

	const { find, with: replacement, all } = replace as NonNullable<typeof replace>
	const pieces = body.split(find)
	const matches = pieces.length - 1
	if (matches === 0) {
		throw new BodyEditError('The text to replace was not found in the body.')
	}
	if (matches > 1 && !all) {
		throw new BodyEditError(
			`The text to replace was found ${matches} times. Add the words around it so it matches once, or set all to true to replace every match.`,
		)
	}
	return pieces.join(replacement)
}

/**
 * The write behind PATCH /objects/{id}: the update, its status_changed / updated event, the
 * bet-terminal notification fan-out and the loop trigger pause, all in the caller's
 * transaction so a fan-out failure cannot leave the object updated but watchers un-notified.
 * The route and a status change made from a For You card both go through here, so transition
 * side effects and triggers run the same either way. Workspace status validation stays with
 * the caller.
 */
export async function applyObjectUpdate(
	tx: Transaction,
	input: ApplyObjectUpdateInput,
): Promise<ApplyObjectUpdateResult> {
	const { id, actorId, body, sessionId } = input
	const {
		append: _append,
		replace: _replace,
		expected_updated_at: expectedUpdatedAt,
		...fields
	} = body
	const updateData: Omit<ObjectUpdate, 'append' | 'replace'> & { updatedAt: Date } = {
		...fields,
		updatedAt: new Date(),
	}

	// Re-read the row under FOR UPDATE *inside* the transaction rather than
	// trusting the pre-transaction `existing` fetch above. `existing` is only
	// safe to use for the 404/validation checks that already returned by this
	// point — using it here would be a stale read: two concurrent PATCHes that
	// both flip the same bet to a terminal status would both see the same
	// pre-transition `existing.status` and both fan out duplicate
	// notifications. The row lock makes the second PATCH block until the
	// first commits, then observe the now-terminal status and correctly skip
	// the fan-out.
	const [current] = await tx.select().from(objects).where(eq(objects.id, id)).for('update').limit(1)
	if (!current) return {}

	const lock = await checkLock(tx, input, current)
	if (lock.lockRefusal) return { lockRefusal: lock.lockRefusal }

	// The hold point: an agent closes a job with an approved done-when list only behind a passed
	// check. The route runs the check before this transaction; this refuses when it did not.
	if (
		input.actorType === 'agent' &&
		!lock.propose &&
		(await requiresOutcomeCheck(tx, current, body.status)) &&
		!(await passedRoundStillValid(tx, {
			objectId: id,
			toStatus: body.status as string,
			checkId: input.outcomeCheckId,
		}))
	) {
		throw new OutcomeCheckRequiredError()
	}

	// A status change made from an answer to a card: the card was written about one status, so
	// if the object has moved on since, leave it where it is.
	if (input.onlyIfStatus !== undefined && current.status !== input.onlyIfStatus) {
		return { staleStatus: current.status }
	}

	// The caller says which version it read: if the object changed since, write nothing. Compared
	// to the millisecond, the precision the timestamp is read back with.
	if (
		expectedUpdatedAt !== undefined &&
		current.updatedAt?.getTime() !== new Date(expectedUpdatedAt).getTime()
	) {
		return { staleUpdatedAt: current.updatedAt ?? null }
	}

	// A bet moves to active or live only with a success event that can be counted. Checked here, in
	// the write the route and a card tap share, so a person's move is held the same as an agent's.
	// The field is read as it will be after this write, so one call can fix it and move the bet.
	const refusal = successEventRefusal({
		type: current.type,
		fromStatus: current.status,
		toStatus: body.status,
		metadata: { ...(current.metadata as Record<string, unknown> | null), ...body.metadata },
	})
	if (refusal) throw new SuccessEventRefusedError(refusal)

	// An append or replace is applied to the body as stored under the lock, so two edits from
	// two sessions at the same moment both land, and the caller never sends the unchanged part.
	const editedContent = editBody(current.content, body)
	if (editedContent !== undefined) updateData.content = editedContent

	// A locked object and an agent: nothing is written. The request was checked above (stale
	// status, stale version, a body edit that fits), so the caller can store it as a pending change
	// a person approves, and an invalid request never becomes a card nobody can approve.
	if (lock.propose) return { propose: true }

	// Shallow-merge metadata against the locked row, not the pre-transaction
	// read: a writer that committed between that read and the lock would
	// otherwise have its keys overwritten with stale values. New fields are
	// added/overwritten, existing fields are preserved; with no stored
	// metadata the body metadata is written as is.
	// A target also gets its read date stamped here when the number is saved: this is the one
	// write both update_objects and the flow update tool reach.
	if (body.metadata && current.type === TARGET_TYPE) {
		updateData.metadata = withActualReadStamp(
			current.metadata as Record<string, unknown> | null,
			body.metadata as Record<string, unknown>,
			new Date(),
		) as typeof body.metadata
	} else if (body.metadata && current.metadata) {
		updateData.metadata = {
			...(current.metadata as typeof body.metadata),
			...body.metadata,
		}
	}

	const [row] = await tx.update(objects).set(updateData).where(eq(objects.id, id)).returning()
	if (!row) return {}

	// A write that makes a waiting pending change stale voids it in the same transaction: the lock
	// turned off, or a field the change touches edited. A pending change exists only for a locked
	// object, so an unlocked one costs no read. This runs for the For You status tap too. The write
	// an approval makes is not one: its change is already claimed, so nothing is left to void.
	if (isEditLocked(current.metadata) || lock.lockChangedTo === false) {
		await voidPendingIfStale(tx, {
			kind: 'object',
			id,
			objectType: current.type,
			actorId,
			writtenFields: touchedPayloadFields('object', 'update', body as Record<string, unknown>),
			lockTurnedOff: lock.lockChangedTo === false,
		})
	}

	// Derive action inside the transaction from the locked pre-update read so
	// the event record is accurate even under concurrent PATCHes.
	const action = current.status !== row.status ? 'status_changed' : 'updated'

	// Log a per-field diff instead of full pre/post snapshots. On a 100 KB-content
	// bet, a title-only edit now ships ~200 B of event payload instead of ~200 KB —
	// see bet/mcp-response-shape AC #4.
	const changes = computeChanges(
		current as unknown as Record<string, unknown>,
		row as unknown as Record<string, unknown>,
		OBJECT_DIFF_FIELDS,
	)
	await recordEvent(tx, {
		workspaceId: current.workspaceId,
		actorId,
		action,
		entityType: current.type,
		entityId: id,
		data: { changes },
		provenance: { sessionId, entityKind: 'object' },
	})

	// A bet's move, or a task's move to done or discarded, leaves a decision record in the same step.
	// It never fails the update: the write runs in its own savepoint and a failure is only logged.
	if (action === 'status_changed') {
		await recordStatusMove(tx, {
			workspaceId: current.workspaceId,
			actorId,
			actorType: input.actorType,
			sessionId,
			viaCard: input.viaCard,
			objectId: id,
			objectType: current.type,
			fromStatus: current.status,
			toStatus: row.status,
			at: row.updatedAt ?? new Date(),
		})
	}

	// A released send's text edited afterwards is one of the signals that drops its mandate row one
	// tier (spec section 5b.2). Only an edit that changes what would be sent matters.
	if (updateData.content !== undefined || body.metadata) {
		await dropRowsForEditAfterRelease(tx, { before: current, after: row })
	}

	if (action === 'status_changed' && current.type === 'task') {
		await trackSupportItemResolved(tx, {
			workspaceId: current.workspaceId,
			actorId,
			taskId: id,
			fromStatus: current.status,
			toStatus: row.status,
			resolvedAt: row.updatedAt ?? new Date(),
		})
		await trackAgentOnboardingDone(tx, {
			workspaceId: current.workspaceId,
			actorId,
			task: { id, metadata: row.metadata },
			fromStatus: current.status,
			toStatus: row.status,
		})
	}

	// Fan out a notification row to every subscriber when a bet reaches a
	// terminal state (succeeded/failed/paused — see TERMINAL_BET_STATUSES).
	// The status_changed event itself surfaces the entity in the unread feed
	// (see subscriptions.ts); the notification row drives the dedicated
	// terminal-signal UI and is the canonical record for "watcher was told
	// the bet ended". Author/manual/commenter/mentioned subscribers are all
	// included; the actor making the change is excluded (you don't notify
	// yourself about your own flip).
	//
	// Guard on current.status not already being terminal: prevents a re-PATCH
	// of an already-terminal bet from double-notifying subscribers.
	if (
		action === 'status_changed' &&
		current.type === 'bet' &&
		isTerminalBetStatus(row.status) &&
		!isTerminalBetStatus(current.status)
	) {
		await fanOutBetTerminalNotifications(tx, {
			workspaceId: current.workspaceId,
			actorId,
			bet: row,
		})
	}

	// A loop's status decides whether it runs: every trigger referenced in the
	// loop's metadata.trigger_ids stops firing while the loop is draft, paused
	// or archived, and resumes when the loop moves to a running status (pilot,
	// supervised or live). Moving between two off statuses (draft to paused,
	// or any status to archived from an off one) or two on statuses changes
	// nothing. This PATCH is the single choke
	// point for loop status writes — the frontend's pause/resume button and
	// the MCP update_loop tool both land here — so it's implemented once
	// rather than duplicated per caller.
	if (action === 'status_changed' && current.type === 'loop') {
		const wasOff = loopStatusTurnsTriggersOff(current.status)
		const isOff = loopStatusTurnsTriggersOff(row.status)
		if (wasOff !== isOff) {
			const meta = (row.metadata as Record<string, unknown> | null) ?? {}
			const rawTriggerIds = meta.trigger_ids
			const triggerIds = Array.isArray(rawTriggerIds)
				? rawTriggerIds.filter((v): v is string => typeof v === 'string')
				: []
			if (triggerIds.length > 0) {
				// Each trigger that really changes is stamped and gets its own event, all
				// sharing one batch id and the flow id so the pause reads as one action.
				await switchTriggersEnabled(tx, {
					workspaceId: current.workspaceId,
					triggerIds,
					enabled: !isOff,
					source: {
						actorId,
						actorType: input.actorType,
						sessionId,
						via: 'flow_status',
						flow: { id, status: row.status },
					},
				})
			}
		}
	}

	return { row, lockChangedTo: lock.lockChangedTo }
}

function isTerminalBetStatus(status: string): boolean {
	return (TERMINAL_BET_STATUSES as readonly string[]).includes(status)
}

function betTerminalNotificationContent(bet: typeof objects.$inferSelect): {
	type: 'good_news' | 'alert'
	title: string
} {
	switch (bet.status) {
		case 'succeeded':
			return { type: 'good_news', title: `Bet succeeded: ${bet.title}` }
		case 'paused':
			return { type: 'alert', title: `Bet paused: ${bet.title}` }
		default:
			return { type: 'alert', title: `Bet failed: ${bet.title}` }
	}
}

async function fanOutBetTerminalNotifications(
	tx: Transaction,
	args: { workspaceId: string; actorId: string; bet: typeof objects.$inferSelect },
): Promise<void> {
	const { workspaceId, actorId, bet } = args

	const subs = await tx
		.select({ actorId: subscriptions.actorId })
		.from(subscriptions)
		.where(
			and(
				eq(subscriptions.workspaceId, workspaceId),
				eq(subscriptions.entityType, 'object'),
				eq(subscriptions.entityId, bet.id),
				ne(subscriptions.actorId, actorId),
			),
		)

	if (subs.length === 0) {
		logger.info('Bet reached terminal state, no subscribers to notify', {
			betId: bet.id,
			status: bet.status,
		})
		return
	}

	const { type, title } = betTerminalNotificationContent(bet)

	const created = await insertNotificationsWithEvents(tx, {
		workspaceId,
		actorId,
		rows: subs.map((s) => ({
			workspaceId,
			type,
			title,
			content: null,
			sourceActorId: actorId,
			targetActorId: s.actorId,
			objectId: bet.id,
			status: 'pending' as const,
		})),
	})

	logger.info('Bet reached terminal state, notified subscribers', {
		betId: bet.id,
		status: bet.status,
		notified: created.length,
	})
}
