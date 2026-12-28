import type { Database, Transaction } from '@maskin/db'
import { checkEvalCases, checkResults, heldSends, mandates, objects } from '@maskin/db/schema'
import type { HeldSendCancelReason } from '@maskin/shared'
import { and, desc, eq, sql } from 'drizzle-orm'
import { trackAutoActionCancelled } from '../analytics/auto-action-events'
import { recordEvent } from '../events/record-event'
import { recordOverrideSafely } from '../mandates/corrections'
import { isWorkspaceMoved } from '../mandates/moved-marker'
import { lowerNamedRowTraced, restoreNamedRow } from '../mandates/named-row'
import { isWorkspaceHumanAdminOrOwner, isWorkspaceHumanNonViewer } from '../workspace-auth'
import type { HeldSendRow } from './hold'

/**
 * Cancel, the drop of a row, and Put back (spec section 5b.2).
 *
 * A cancel and a release claim the same status column. Release moves held to claimed, cancel moves
 * held to cancelled, each as one conditional update, so whichever commits first wins and the other
 * finds the row no longer held. A cancel is therefore allowed until the sweep has claimed the row,
 * even a moment after the release time.
 *
 * The drop of the mandate row is part of the cancel's transaction, so a release cannot slip in
 * between. The drop happens once per action id: dropped_at is set by the first drop, and a later
 * bounce, complaint or tap on the same action finds it set and drops nothing more.
 */

export const HELD_SEND_CANCELLED_ACTION = 'send_cancelled'
export const MANDATE_DROPPED_ACTION = 'mandate_dropped'
export const MANDATE_PUT_BACK_ACTION = 'mandate_put_back'

export type CancelOutcome =
	| { ok: true; held: HeldSendRow; drop: DropOutcome; evalCase: boolean }
	| { ok: false; reason: 'not_found' | 'not_allowed' | 'already_released' | 'already_cancelled' }

export type DropOutcome =
	| { result: 'dropped'; from: string; to: string }
	| { result: 'already_dropped' }
	| { result: 'nothing_to_drop' }

/**
 * Drops the mandate row of one action one tier, once. Needs the action's row (a held send) and a
 * transaction so the drop commits with whatever caused it. Safe to call again for the same action:
 * the second call changes nothing.
 */
export async function dropRowForAction(
	tx: Transaction,
	params: { heldSendId: string; cause: string },
): Promise<DropOutcome> {
	// The claim on the drop: only the call that sets dropped_at goes on to lower the row.
	const [claimed] = await tx
		.update(heldSends)
		.set({ droppedAt: sql`now()`, droppedCause: params.cause })
		.where(and(eq(heldSends.id, params.heldSendId), sql`${heldSends.droppedAt} IS NULL`))
		.returning()
	if (!claimed) return { result: 'already_dropped' }
	if (!claimed.mandateId) return { result: 'nothing_to_drop' }
	const trace = await lowerNamedRowTraced(tx, {
		workspaceId: claimed.workspaceId,
		rowId: claimed.mandateId,
		cause: params.cause,
	})
	if (trace.result === 'unchanged') return { result: 'nothing_to_drop' }
	await tx
		.update(heldSends)
		.set({
			droppedFromTier: trace.from,
			droppedToTier: trace.to,
			droppedPrevSource: trace.previousSource,
			droppedPrevSetBy: trace.previousSetBy,
		})
		.where(eq(heldSends.id, claimed.id))
	await recordEvent(tx, {
		workspaceId: claimed.workspaceId,
		actorId: claimed.agentId,
		action: MANDATE_DROPPED_ACTION,
		entityType: claimed.objectType,
		entityId: claimed.objectId,
		data: {
			held_send_id: claimed.id,
			mandate_id: claimed.mandateId,
			from: trace.from,
			to: trace.to,
			cause: params.cause,
		},
	})
	return { result: 'dropped', from: trace.from, to: trace.to }
}

/**
 * For a signal that arrives after release (a bounce, a complaint, an edit after release, his tap
 * that it should not have gone): drops the row of that action, once. A cancel that already dropped
 * it leaves the later signal with nothing to do.
 */
export async function dropRowForActionId(
	db: Database,
	params: { workspaceId: string; actionId: string; cause: string },
): Promise<DropOutcome | { result: 'not_found' }> {
	return db.transaction(async (tx) => {
		const [held] = await tx
			.select({ id: heldSends.id })
			.from(heldSends)
			.where(and(eq(heldSends.id, params.actionId), eq(heldSends.workspaceId, params.workspaceId)))
			.limit(1)
		if (!held) return { result: 'not_found' as const }
		return dropRowForAction(tx, { heldSendId: held.id, cause: params.cause })
	})
}

/**
 * The cancel becomes a case in the eval set: a false pass if the checker had passed this text, with
 * the person's reason (wrong content or changed mind, spec section 5b.2). Any cancel adds a case;
 * the reason is stored so a count of wrong cancels can leave the changed minds out. One case per
 * draft, so a draft that already has one keeps it.
 */
async function addCancelCase(
	tx: Transaction,
	held: HeldSendRow,
	reason: HeldSendCancelReason | null,
	actorId: string,
): Promise<boolean> {
	const [object] = await tx
		.select({ content: objects.content })
		.from(objects)
		.where(and(eq(objects.id, held.objectId), eq(objects.workspaceId, held.workspaceId)))
		.limit(1)
	// What a checker said about this exact text, if one read it. Never a shadow run: judged_at stays
	// empty so the daily cap does not count it.
	const [result] = await tx
		.select({ verdict: checkResults.verdict, checks: checkResults.checks })
		.from(checkResults)
		.where(
			and(
				eq(checkResults.workspaceId, held.workspaceId),
				eq(checkResults.objectId, held.objectId),
				eq(checkResults.contentHash, held.contentHash),
			),
		)
		.orderBy(desc(checkResults.createdAt))
		.limit(1)
	const inserted = await tx
		.insert(checkEvalCases)
		.values({
			workspaceId: held.workspaceId,
			kind: held.kind,
			objectId: held.objectId,
			source: 'cancel',
			proposedText: object?.content ?? null,
			finalText: null,
			personVerdict: 'rejected',
			answeredBy: actorId,
			cancelReason: reason,
			...(result
				? { checkerVerdict: result.verdict, checks: result.checks }
				: { checkerVerdict: 'unknown', unknownReason: 'no_check_result' }),
		})
		.onConflictDoNothing()
		.returning({ id: checkEvalCases.id })
	return inserted.length > 0
}

/**
 * Cancels a held send. Any human member who can write may cancel; an agent cannot, so an agent
 * never cancels (or fails to cancel) its own send. The reason is one optional tap.
 */
export async function cancelHeldSend(
	db: Database,
	params: {
		workspaceId: string
		heldSendId: string
		actorId: string
		reason?: HeldSendCancelReason | null
	},
): Promise<CancelOutcome> {
	if (!(await isWorkspaceHumanNonViewer(db, params.actorId, params.workspaceId))) {
		return { ok: false, reason: 'not_allowed' }
	}
	const reason = params.reason ?? null
	const outcome = await db.transaction(async (tx) => {
		const [held] = await tx
			.update(heldSends)
			.set({
				status: 'cancelled',
				cancelledAt: sql`now()`,
				cancelledBy: params.actorId,
				cancelReason: reason,
				settledAt: sql`now()`,
			})
			.where(
				and(
					eq(heldSends.id, params.heldSendId),
					eq(heldSends.workspaceId, params.workspaceId),
					eq(heldSends.status, 'held'),
				),
			)
			.returning()
		if (!held) {
			const [current] = await tx
				.select({ status: heldSends.status })
				.from(heldSends)
				.where(
					and(eq(heldSends.id, params.heldSendId), eq(heldSends.workspaceId, params.workspaceId)),
				)
				.limit(1)
			if (!current) return { ok: false as const, reason: 'not_found' as const }
			return {
				ok: false as const,
				reason:
					current.status === 'cancelled'
						? ('already_cancelled' as const)
						: ('already_released' as const),
			}
		}
		// Any cancel counts, even a changed mind: he asked for one cancel. Put back is the valve.
		const drop = await dropRowForAction(tx, {
			heldSendId: held.id,
			cause: `cancelled${reason ? ` (${reason === 'wrong' ? 'wrong content' : 'changed mind'})` : ''}`,
		})
		const evalCase = await addCancelCase(tx, held, reason, params.actorId)
		await recordEvent(tx, {
			workspaceId: held.workspaceId,
			actorId: params.actorId,
			action: HELD_SEND_CANCELLED_ACTION,
			entityType: held.objectType,
			entityId: held.objectId,
			data: {
				held_send_id: held.id,
				kind: held.kind,
				content_hash: held.contentHash,
				reason,
				drop: drop.result,
			},
		})
		return { ok: true as const, held, drop, evalCase }
	})
	// After the commit, so an event is only sent for a cancel that stuck. Best-effort.
	if (outcome.ok) {
		await recordOverrideSafely(db, {
			workspaceId: outcome.held.workspaceId,
			personId: params.actorId,
			agentId: outcome.held.agentId,
			objectId: outcome.held.objectId,
			objectType: outcome.held.objectType,
			capability: outcome.held.kind,
			how: 'cancelled',
			reason,
		})
		void trackAutoActionCancelled({
			workspaceId: outcome.held.workspaceId,
			actorId: outcome.held.agentId,
			actionKind: outcome.held.kind,
			ruleId: outcome.held.mandateId ?? 'none',
			tier: outcome.held.tier,
			actionId: outcome.held.id,
			reason,
		})
	}
	return outcome
}

export type NotGoneOutcome =
	| { ok: true; drop: DropOutcome }
	| { ok: false; reason: 'not_found' | 'not_allowed' | 'not_released' }

/**
 * A person's tap that a released send should not have gone. Drops the row of that action one tier,
 * once per action id, through the same function a bounce or a complaint will use. Only for a send
 * that was released: before that, Cancel is the tap. Human members who can write only.
 */
export async function markNotGone(
	db: Database,
	params: {
		workspaceId: string
		heldSendId: string
		actorId: string
		reason?: HeldSendCancelReason | null
	},
): Promise<NotGoneOutcome> {
	if (!(await isWorkspaceHumanNonViewer(db, params.actorId, params.workspaceId))) {
		return { ok: false, reason: 'not_allowed' }
	}
	const result = await db.transaction(async (tx) => {
		const [held] = await tx
			.select()
			.from(heldSends)
			.where(
				and(eq(heldSends.id, params.heldSendId), eq(heldSends.workspaceId, params.workspaceId)),
			)
			.limit(1)
		if (!held) return { ok: false as const, reason: 'not_found' as const }
		if (held.status !== 'released') return { ok: false as const, reason: 'not_released' as const }
		const drop = await dropRowForAction(tx, {
			heldSendId: held.id,
			cause: 'tapped: should not have gone',
		})
		return { ok: true as const, drop, held }
	})
	if (!result.ok) return result
	// The person's reason stays on the decision record of the action, whether or not the row dropped.
	await recordOverrideSafely(db, {
		workspaceId: params.workspaceId,
		personId: params.actorId,
		agentId: result.held.agentId,
		objectId: result.held.objectId,
		objectType: result.held.objectType,
		capability: result.held.kind,
		how: 'undone',
		reason: params.reason ?? null,
	})
	return { ok: true, drop: result.drop }
}

export type PutBackOutcome =
	| { ok: true; tier: string; agentId: string | null; kind: string; from: string }
	| {
			ok: false
			reason:
				| 'not_found'
				| 'not_allowed'
				| 'nothing_to_restore'
				| 'already_put_back'
				| 'row_changed'
	  }

/**
 * Put back: restores the tier a drop took from a row. It raises a row, which the system never
 * does by itself, so it is a person's tap: only a human owner or admin. It restores only when the
 * row still reads what the drop left it at; if a person edited the row since, nothing is
 * overwritten. Logged on the draft's history, once per action.
 */
export async function putBackRow(
	db: Database,
	params: { workspaceId: string; heldSendId: string; actorId: string },
): Promise<PutBackOutcome> {
	if (!(await isWorkspaceHumanAdminOrOwner(db, params.actorId, params.workspaceId))) {
		return { ok: false, reason: 'not_allowed' }
	}
	const result = await db.transaction(async (tx) => {
		// Serialised per action, so two taps cannot both restore.
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${`put-back:${params.heldSendId}`}))`,
		)
		const [held] = await tx
			.select()
			.from(heldSends)
			.where(
				and(eq(heldSends.id, params.heldSendId), eq(heldSends.workspaceId, params.workspaceId)),
			)
			.limit(1)
		if (!held) return { ok: false as const, reason: 'not_found' as const }
		if (held.putBackAt) return { ok: false as const, reason: 'already_put_back' as const }
		if (!held.mandateId || !held.droppedFromTier || !held.droppedToTier) {
			return { ok: false as const, reason: 'nothing_to_restore' as const }
		}
		// The agent the row belongs to. After the move there is no row to read it from.
		let rowAgentId: string | null = held.agentId
		if (await isWorkspaceMoved(tx, held.workspaceId)) {
			// After the move the named row is a grant (or the grants a row became).
			const restored = await restoreNamedRow(tx, {
				workspaceId: held.workspaceId,
				rowId: held.mandateId,
				fromTier: held.droppedFromTier,
				toTier: held.droppedToTier,
				previousSource: held.droppedPrevSource,
				actorId: params.actorId,
			})
			if (!restored) return { ok: false as const, reason: 'row_changed' as const }
		} else {
			const [row] = await tx.select().from(mandates).where(eq(mandates.id, held.mandateId)).limit(1)
			if (!row || row.tier !== held.droppedToTier) {
				return { ok: false as const, reason: 'row_changed' as const }
			}
			rowAgentId = row.agentId
			await tx
				.update(mandates)
				.set({
					tier: held.droppedFromTier,
					source: held.droppedPrevSource ?? 'person',
					setBy: params.actorId,
					cause: null,
					setAt: new Date(),
				})
				.where(eq(mandates.id, row.id))
		}
		await tx
			.update(heldSends)
			.set({ putBackAt: sql`now()`, putBackBy: params.actorId })
			.where(eq(heldSends.id, held.id))
		await recordEvent(tx, {
			workspaceId: held.workspaceId,
			actorId: params.actorId,
			action: MANDATE_PUT_BACK_ACTION,
			entityType: held.objectType,
			entityId: held.objectId,
			data: {
				held_send_id: held.id,
				mandate_id: held.mandateId,
				from: held.droppedToTier,
				to: held.droppedFromTier,
			},
		})
		return {
			ok: true as const,
			tier: held.droppedFromTier,
			held,
			agentId: rowAgentId,
			from: held.droppedToTier,
		}
	})
	if (!result.ok) return result
	// A put back overrides the system's drop. It is kept on the record but never counts as a
	// correction of the agent.
	await recordOverrideSafely(db, {
		workspaceId: params.workspaceId,
		personId: params.actorId,
		agentId: result.held.agentId,
		objectId: result.held.objectId,
		objectType: result.held.objectType,
		capability: result.held.kind,
		how: 'put_back',
		reason: null,
	})
	return {
		ok: true,
		tier: result.tier,
		agentId: result.agentId,
		kind: result.held.kind,
		from: result.from,
	}
}
