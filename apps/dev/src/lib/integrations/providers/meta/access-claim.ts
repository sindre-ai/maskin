import type { Database } from '@maskin/db'
import { events } from '@maskin/db/schema'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { recordEvent } from '../../../events/record-event'

/**
 * One change per approval, the way gmail/send-claim.ts does it: the claim is taken before Meta is
 * called, so two parallel calls with the same approval cannot both reach Meta. The check in
 * access-change.ts alone cannot do this, because it only sees a change once it is recorded as
 * delivered, which happens after Meta answered.
 *
 * The state lives in `events` rows on the approval object (`data.approval_event_id` is the person's
 * `approved` event). The latest row for an approval is its state:
 *   claimed  a change started; blocks every other caller. It is also where a call that threw stays,
 *            because nobody knows whether Meta applied it. A person looks before it is used again.
 *   released Meta refused it or was never asked, so the same approval can be used again.
 * A confirmed change is recorded as `delivered` on the object (recordSendOutcome), which the
 * approval check refuses from then on.
 *
 * Callers of one approval are serialised with a transaction-scoped advisory lock, so the read of
 * the latest state and the insert of the claim cannot interleave.
 */
export const ACCESS_CLAIM_ACTION = 'meta_access_claim'
export const ACCESS_RELEASE_ACTION = 'meta_access_release'
const STATES = [ACCESS_CLAIM_ACTION, ACCESS_RELEASE_ACTION]

export interface AccessApprovalRef {
	workspaceId: string
	actorId: string
	/** The meta_access_change object and its type. */
	object: { id: string; type: string }
	/** The id of the person's `approved` event on it (events.id). */
	approvalEventId: number
}

const stateFilter = (ref: AccessApprovalRef) =>
	and(
		eq(events.workspaceId, ref.workspaceId),
		eq(events.entityId, ref.object.id),
		sql`${events.data}->>'approval_event_id' = ${String(ref.approvalEventId)}`,
		inArray(events.action, STATES),
	)

/** True when this caller now holds the approval. False when another call already has it. */
export async function claimAccessApproval(db: Database, ref: AccessApprovalRef): Promise<boolean> {
	return db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${`meta-access:${ref.object.id}:${ref.approvalEventId}`}))`,
		)
		const [latest] = await tx
			.select({ action: events.action })
			.from(events)
			.where(stateFilter(ref))
			.orderBy(desc(events.id))
			.limit(1)
		if (latest && latest.action !== ACCESS_RELEASE_ACTION) return false
		await recordEvent(tx, {
			workspaceId: ref.workspaceId,
			actorId: ref.actorId,
			action: ACCESS_CLAIM_ACTION,
			entityType: ref.object.type,
			entityId: ref.object.id,
			data: { provider: 'meta', approval_event_id: ref.approvalEventId },
		})
		return true
	})
}

/** Meta did not apply the change (or was never asked), so the approval can be used again. */
export async function releaseAccessApproval(db: Database, ref: AccessApprovalRef): Promise<void> {
	await recordEvent(db, {
		workspaceId: ref.workspaceId,
		actorId: ref.actorId,
		action: ACCESS_RELEASE_ACTION,
		entityType: ref.object.type,
		entityId: ref.object.id,
		data: { provider: 'meta', approval_event_id: ref.approvalEventId },
	})
}
