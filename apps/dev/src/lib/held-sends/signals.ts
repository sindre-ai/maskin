import type { Database, Transaction } from '@maskin/db'
import { events, heldSends } from '@maskin/db/schema'
import { and, eq, gt, sql } from 'drizzle-orm'
import { recordOverride } from '../mandates/corrections'
import { buildObjectPreview } from '../object-preview'
import { isWorkspaceHumanNonViewer } from '../workspace-auth'
import { type DropOutcome, dropRowForAction, dropRowForActionId } from './cancel'

/**
 * Signals that arrive after a send went out and drop the row it came from one tier (spec section
 * 5b.2): a bounce, a complaint and an edit after release. Each goes through the same one-per-action
 * drop a cancel and the not-gone tap use, so two signals on one action drop the row once.
 */

export type DeliverySignal = 'bounced' | 'complained'

/** A bounce or complaint reports on a mail sent days ago at most; older sends are not searched. */
export const DELIVERY_SIGNAL_LOOKBACK_DAYS = 30

export const EDITED_AFTER_RELEASE_CAUSE = 'edited after release'

/**
 * The held send a Resend email id belongs to. The sender records the id on the send event it writes
 * when the mail leaves, next to the held send id; a mail that did not go through a hold has no such
 * event, so it is not found and nothing drops.
 */
async function heldSendIdForResendEmail(
	db: Database,
	params: { workspaceId: string; emailId: string },
): Promise<string | null> {
	const [sent] = await db
		.select({ heldSendId: sql<string | null>`${events.data}->>'held_send_id'` })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, params.workspaceId),
				eq(events.entityType, 'integration'),
				eq(events.action, 'updated'),
				gt(events.createdAt, sql`now() - make_interval(days => ${DELIVERY_SIGNAL_LOOKBACK_DAYS})`),
				sql`${events.data}->>'provider' = 'resend'`,
				sql`${events.data}->>'resend_action' = 'sent'`,
				sql`${events.data}->>'email_id' = ${params.emailId}`,
				sql`${events.data}->>'held_send_id' IS NOT NULL`,
			),
		)
		.limit(1)
	return sent?.heldSendId ?? null
}

/**
 * A bounce or complaint Resend reported for one email. Drops the row of the held send that sent it,
 * once per action. An email that was not a held send, or an id this workspace never sent, drops
 * nothing.
 */
export async function dropRowForResendSignal(
	db: Database,
	params: { workspaceId: string; emailId: string; signal: DeliverySignal },
): Promise<DropOutcome | { result: 'not_found' }> {
	const actionId = await heldSendIdForResendEmail(db, params)
	if (!actionId) return { result: 'not_found' }
	return dropRowForActionId(db, {
		workspaceId: params.workspaceId,
		actionId,
		cause: params.signal,
	})
}

/**
 * An edit to a released send's text. Call it in the transaction of the update, with the object as
 * it read before and after. Only an edit that changes what would be sent counts (the text, the
 * recipients, the subject), and only against the held send that released the text as it read before
 * the edit, so a status change or a later edit of already-dropped text does nothing.
 */
export async function dropRowsForEditAfterRelease(
	tx: Transaction,
	params: {
		before: {
			id: string
			workspaceId: string
			content: string | null
			metadata: unknown
		}
		after: { content: string | null; metadata: unknown }
		/** Who made the edit. A person's edit is also stored as a correction on the decision record. */
		actorId?: string
	},
): Promise<void> {
	const was = buildObjectPreview(params.before)
	if (!was) return
	const now = buildObjectPreview(params.after)
	if (now && now.content_hash === was.content_hash) return
	const released = await tx
		.select()
		.from(heldSends)
		.where(
			and(
				eq(heldSends.workspaceId, params.before.workspaceId),
				eq(heldSends.objectId, params.before.id),
				eq(heldSends.status, 'released'),
				eq(heldSends.contentHash, was.content_hash),
			),
		)
	const byPerson = params.actorId
		? await isWorkspaceHumanNonViewer(
				tx as unknown as Database,
				params.actorId,
				params.before.workspaceId,
			)
		: false
	for (const held of released) {
		await dropRowForAction(tx, { heldSendId: held.id, cause: EDITED_AFTER_RELEASE_CAUSE })
		if (!byPerson || !params.actorId) continue
		const personId = params.actorId
		// In a savepoint, so a failed write of the memory cannot abort the edit that caused it.
		try {
			await tx.transaction(async (sp) => {
				await recordOverride(sp as unknown as Database, {
					workspaceId: held.workspaceId,
					personId,
					agentId: held.agentId,
					objectId: held.objectId,
					objectType: held.objectType,
					capability: held.kind,
					how: 'edited',
					reason: null,
				})
			})
		} catch {
			// The correction memory is best effort; the drop above already happened.
		}
	}
}
