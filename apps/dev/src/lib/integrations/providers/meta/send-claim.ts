import type { Database } from '@maskin/db'
import { events } from '@maskin/db/schema'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { recordEvent } from '../../../events/record-event'

/**
 * One reply per approval, the way slack/send-claim.ts, gmail/send-claim.ts and
 * resend/send-claim.ts do it. Messenger, Instagram and WhatsApp sends carry no idempotency key,
 * so the claim is taken before Meta is called: two calls with the same approved draft, or a retry
 * after a timeout, cannot both send.
 *
 * The state lives in `events` rows on the draft itself (`data.claim_key` names the approval, or
 * the content for an agent on always allow). The latest row for a key is its state:
 *   meta_send_claim    a send started; blocks every other caller. It stays this way once Meta
 *                      answered, because the draft's `delivered` event then refuses the draft.
 *   meta_send_unknown  Meta may or may not have done it (timeout, network, 5xx). Stays locked
 *                      until a person looks at the conversation; editing the draft and approving
 *                      the new text starts a new claim.
 *   meta_send_released Meta refused it, so nothing happened and the same approval can be used again.
 *
 * Callers of one draft are serialised with a transaction-scoped advisory lock, so the read of the
 * latest state and the insert of the claim cannot interleave.
 */
export const META_SEND_CLAIM = 'meta_send_claim'
export const META_SEND_UNKNOWN = 'meta_send_unknown'
export const META_SEND_RELEASED = 'meta_send_released'
const STATES = [META_SEND_CLAIM, META_SEND_UNKNOWN, META_SEND_RELEASED] as const
export type MetaSendState = (typeof STATES)[number]

export interface MetaClaimRef {
	workspaceId: string
	actorId: string
	object: { id: string; type: string }
	/** The person's approval (events.id) when there is one, else the content hash of the draft. */
	key: string
}

/** The key a claim is taken under: one approval, or one piece of text when nobody approved it. */
export function metaClaimKey(params: {
	approval: { id: number } | null
	contentHash: string
}): string {
	return params.approval ? `approval:${params.approval.id}` : `direct:${params.contentHash}`
}

const stateFilter = (ref: MetaClaimRef) =>
	and(
		eq(events.workspaceId, ref.workspaceId),
		eq(events.entityId, ref.object.id),
		sql`${events.data}->>'claim_key' = ${ref.key}`,
		inArray(events.action, [...STATES]),
	)

/** True when this call now owns the send; false when another call holds it or it is locked. */
export async function claimMetaSend(db: Database, ref: MetaClaimRef): Promise<boolean> {
	return db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${`meta-send:${ref.object.id}:${ref.key}`}))`,
		)
		const [latest] = await tx
			.select({ action: events.action })
			.from(events)
			.where(stateFilter(ref))
			.orderBy(desc(events.id))
			.limit(1)
		if (latest && latest.action !== META_SEND_RELEASED) return false
		await recordEvent(tx, {
			workspaceId: ref.workspaceId,
			actorId: ref.actorId,
			action: META_SEND_CLAIM,
			entityType: ref.object.type,
			entityId: ref.object.id,
			data: { provider: 'meta', claim_key: ref.key },
		})
		return true
	})
}

/** The state a draft is in now, or null if it was never claimed. For a clear refusal message. */
export async function metaSendState(
	db: Database,
	ref: MetaClaimRef,
): Promise<MetaSendState | null> {
	const [latest] = await db
		.select({ action: events.action })
		.from(events)
		.where(stateFilter(ref))
		.orderBy(desc(events.id))
		.limit(1)
	return (latest?.action as MetaSendState | undefined) ?? null
}

/** Meta refused it ('released') or the outcome is unknown. A confirmed send is the `delivered` event. */
export async function settleMetaSend(
	db: Database,
	ref: MetaClaimRef,
	outcome: 'released' | 'unknown',
): Promise<void> {
	await recordEvent(db, {
		workspaceId: ref.workspaceId,
		actorId: ref.actorId,
		action: outcome === 'released' ? META_SEND_RELEASED : META_SEND_UNKNOWN,
		entityType: ref.object.type,
		entityId: ref.object.id,
		data: { provider: 'meta', claim_key: ref.key },
	})
}

/** What to tell the agent when the claim is not free. */
export function metaClaimRefusal(state: MetaSendState | null): string {
	return state === META_SEND_UNKNOWN
		? 'An earlier attempt to use this draft may or may not have reached Meta. Do not send it again. A person has to check the conversation; to send it anyway, edit the text and have it approved again.'
		: 'This draft is being used by another call right now. Do not send it again; wait and check the draft.'
}
