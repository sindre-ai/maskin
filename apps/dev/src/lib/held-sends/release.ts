import type { Database } from '@maskin/db'
import { heldSends, objects } from '@maskin/db/schema'
import type { HeldSendAskCause } from '@maskin/shared'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { ensureSentReceiptCard } from '../access-cards/sent-receipt-card'
import { trackAutoActionReleased } from '../analytics/auto-action-events'
import { recordEvent } from '../events/record-event'
import { logger } from '../logger'
import { readNamedRowTier } from '../mandates/named-row'
import { hasDelivered } from '../object-delivery'
import { buildObjectPreview } from '../object-preview'
import { decideSendWithCause } from '../send-gate'
import { type HeldSendRow, TOOL_CALL_KIND } from './hold'
import { recheckToolCall } from './tool-call'

/**
 * Release: what the sweep does with a send whose window has passed.
 *
 *  1. Claim due rows (held to claimed). One conditional update with SKIP LOCKED, so two servers
 *     never take the same row and a row a cancel is touching is left to the cancel.
 *  2. Re-check the rule on the claimed row (recheck). A changed text, a rule that moved up to Ask
 *     or went away, a level that changed, a hold flag or a pilot flow, a check that no longer
 *     holds: the send goes back to Ask and nothing leaves.
 *  3. Send through the sender registered for the kind. A kind with no sender goes back to Ask,
 *     so a hold can never turn into a send nothing knows how to make.
 *  4. Settle: released, asked or failed. A row the sweep claimed and never settled (the server
 *     died in between) goes back to Ask after a while and is never sent again by itself: the
 *     outcome is unknown, and sending twice is worse than asking.
 */

export type SendResult =
	| { outcome: 'sent' }
	/** Refused with nothing sent (not connected, address bounced at the door). Goes back to Ask. */
	| { outcome: 'refused'; reason: string }
	/** May or may not have gone. Not retried; a person looks. */
	| { outcome: 'unknown'; reason: string }

/** Sends one held send. Registered per kind by the integration that knows how. */
export type HeldSendSender = (db: Database, held: HeldSendRow) => Promise<SendResult>

/**
 * The integration and tool a held send goes out through, so the send gate can read the agent's
 * level for that tool at release. Registered with the sender by the integration that knows both.
 */
export type HeldSendTarget = (
	db: Database,
	held: HeldSendRow,
) => Promise<{ integrationId: string; tool: string } | null>

const senders = new Map<string, HeldSendSender>()
const targets = new Map<string, HeldSendTarget>()

export function registerHeldSendSender(
	kind: string,
	sender: HeldSendSender,
	target?: HeldSendTarget,
): void {
	senders.set(kind, sender)
	if (target) targets.set(kind, target)
	else targets.delete(kind)
}

export function unregisterHeldSendSender(kind: string): void {
	senders.delete(kind)
	targets.delete(kind)
}

/** Whether a sender is registered for the kind. A kind with none goes back to Ask when due. */
export function hasHeldSendSender(kind: string): boolean {
	return senders.has(kind)
}

/** Whether the target (integration and tool) is registered, so release can re-check the level. */
export function hasHeldSendTarget(kind: string): boolean {
	return targets.has(kind)
}

export const HELD_SEND_RELEASED_ACTION = 'send_released'
export const HELD_SEND_ASKED_ACTION = 'send_back_to_ask'

/** A claimed row older than this was left by a server that died; it goes back to Ask. */
export const CLAIM_STALE_MINUTES = 15

/** Rows one tick takes, so a backlog after a long outage clears over a few ticks. */
export const RELEASE_BATCH = 50

type Recheck = { ok: true } | { ok: false; cause: HeldSendAskCause }

/** The rule again, read now: nothing from the moment of the hold is trusted. */
export async function recheckHeldSend(db: Database, held: HeldSendRow): Promise<Recheck> {
	// A delayed tool call has no draft: its rule is the agent's level, pause and caps now.
	if (held.kind === TOOL_CALL_KIND) return recheckToolCall(db, held)
	const tier = held.mandateId
		? await readNamedRowTier(db, {
				workspaceId: held.workspaceId,
				agentId: held.agentId,
				rowId: held.mandateId,
			})
		: null
	if (!tier) return { ok: false, cause: 'rule_removed' }
	// The row as it reads now decides. Ask, or a row that is gone, means nothing leaves. A row that
	// dropped to Check then do since the hold now needs a check on this text.
	if (tier === 'ask') return { ok: false, cause: 'rule_changed' }

	const [object] = await db
		.select({ content: objects.content, metadata: objects.metadata })
		.from(objects)
		.where(and(eq(objects.id, held.objectId), eq(objects.workspaceId, held.workspaceId)))
		.limit(1)
	if (!object) return { ok: false, cause: 'draft_gone' }
	const preview = buildObjectPreview(object)
	if (!preview || preview.content_hash !== held.contentHash) {
		return { ok: false, cause: 'text_changed' }
	}
	if (await hasDelivered(db, held.workspaceId, held.objectId)) {
		return { ok: false, cause: 'already_sent' }
	}

	// The send gate, asked again: a changed level, a pilot flow, and for a Check then do row the
	// check on exactly this text. A decision other than send_now is Ask. A kind with no sender
	// goes back to Ask in the sweep, so it needs no level here. A sender with no target cannot be
	// judged, so it never sends (the stricter outcome).
	if (!senders.has(held.kind)) return { ok: true }
	const target = await targets.get(held.kind)?.(db, held)
	if (!target) return { ok: false, cause: 'setting_changed' }
	const decision = await decideSendWithCause(db, {
		workspaceId: held.workspaceId,
		agentId: held.agentId,
		integrationId: target.integrationId,
		tool: target.tool,
		sessionId: held.sessionId,
		...(tier === 'check_then_do'
			? {
					check: {
						objectId: held.objectId,
						contentHash: held.contentHash,
						authorActorId: held.authorActorId,
					},
				}
			: {}),
	})
	if (decision.decision !== 'send_now') {
		return { ok: false, cause: decision.checkHold ? 'check_missing' : 'setting_changed' }
	}
	return { ok: true }
}

async function settle(
	db: Database,
	held: HeldSendRow,
	to: { status: 'released' } | { status: 'asked'; cause: HeldSendAskCause } | { status: 'failed' },
	detail?: string,
): Promise<void> {
	const settled = await db
		.update(heldSends)
		.set({
			status: to.status,
			settledAt: sql`now()`,
			// A delayed call's arguments are financial data: gone as soon as the row settles.
			toolArgs: null,
			...(to.status === 'asked' ? { askCause: to.cause } : {}),
		})
		.where(and(eq(heldSends.id, held.id), eq(heldSends.status, 'claimed')))
		.returning({ id: heldSends.id })
	if (settled.length === 0) return
	await recordEvent(db, {
		workspaceId: held.workspaceId,
		actorId: held.agentId,
		action: to.status === 'released' ? HELD_SEND_RELEASED_ACTION : HELD_SEND_ASKED_ACTION,
		entityType: held.objectType,
		entityId: held.objectId,
		data: {
			held_send_id: held.id,
			kind: held.kind,
			content_hash: held.contentHash,
			status: to.status,
			...(to.status === 'asked' ? { cause: to.cause } : {}),
			...(detail ? { detail: detail.slice(0, 300) } : {}),
		},
	})
	// The bet's success event. A floor action never reaches a hold, so floor is always false; a row
	// that is gone cannot have released (the re-check asks first), so a release always has a rule id.
	if (to.status === 'released' && held.mandateId) {
		void trackAutoActionReleased({
			workspaceId: held.workspaceId,
			actorId: held.agentId,
			actionKind: held.kind,
			ruleId: held.mandateId,
			tier: held.tier,
			actionId: held.id,
			floor: false,
		})
		// The card that waited retires at the release time: the person gets the receipt, with Mark wrong.
		await ensureSentReceiptCard(db, held.id)
	}
}

export interface ReleaseCounts {
	released: number
	asked: number
	failed: number
	staleAsked: number
}

/** Takes the rows whose window has passed and releases or asks each. Never throws on one row. */
export async function releaseDueSends(
	db: Database,
	opts: { batch?: number } = {},
): Promise<ReleaseCounts> {
	const counts: ReleaseCounts = { released: 0, asked: 0, failed: 0, staleAsked: 0 }

	// A claim a dead server left behind: never sent again by itself.
	const stale = await db
		.update(heldSends)
		.set({
			status: 'asked',
			askCause: 'release_interrupted',
			settledAt: sql`now()`,
			toolArgs: null,
		})
		.where(
			and(
				eq(heldSends.status, 'claimed'),
				sql`${heldSends.claimedAt} < now() - make_interval(mins => ${CLAIM_STALE_MINUTES})`,
			),
		)
		.returning()
	counts.staleAsked = stale.length
	for (const held of stale) {
		await recordEvent(db, {
			workspaceId: held.workspaceId,
			actorId: held.agentId,
			action: HELD_SEND_ASKED_ACTION,
			entityType: held.objectType,
			entityId: held.objectId,
			data: {
				held_send_id: held.id,
				kind: held.kind,
				content_hash: held.contentHash,
				status: 'asked',
				cause: 'release_interrupted',
			},
		})
	}

	const batch = opts.batch ?? RELEASE_BATCH
	const due = await db
		.update(heldSends)
		.set({ status: 'claimed', claimedAt: sql`now()` })
		.where(
			inArray(
				heldSends.id,
				sql`(select id from held_sends where status = 'held' and release_at <= now() order by release_at limit ${batch} for update skip locked)`,
			),
		)
		.returning()

	for (const held of due) {
		try {
			const check = await recheckHeldSend(db, held)
			if (!check.ok) {
				await settle(db, held, { status: 'asked', cause: check.cause })
				counts.asked++
				continue
			}
			const sender = senders.get(held.kind)
			if (!sender) {
				await settle(db, held, { status: 'asked', cause: 'no_sender' })
				counts.asked++
				continue
			}
			const result = await sender(db, held)
			if (result.outcome === 'sent') {
				await settle(db, held, { status: 'released' })
				counts.released++
			} else if (result.outcome === 'refused') {
				await settle(db, held, { status: 'asked', cause: 'send_refused' }, result.reason)
				counts.asked++
			} else {
				await settle(db, held, { status: 'failed' }, result.reason)
				counts.failed++
			}
		} catch (err) {
			// The send may or may not have happened. Not retried: a person looks.
			logger.error('Releasing a held send failed', {
				heldSendId: held.id,
				error: err instanceof Error ? err.message : String(err),
			})
			await settle(
				db,
				held,
				{ status: 'failed' },
				err instanceof Error ? err.message : String(err),
			).catch(() => undefined)
			counts.failed++
		}
	}
	return counts
}
