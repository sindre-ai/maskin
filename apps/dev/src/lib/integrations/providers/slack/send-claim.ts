import type { Database } from '@maskin/db'
import { events } from '@maskin/db/schema'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { recordEvent } from '../../../events/record-event'

/**
 * One post per approval, the way gmail/send-claim.ts and resend/send-claim.ts do it. Slack
 * has no idempotency key on chat.postMessage, so the claim is taken before Slack is called:
 * two calls with the same approved draft cannot both post.
 *
 * The state lives in `events` rows on the draft itself (`data.claim_key` names the approval,
 * or the content for an agent on always allow). The latest row for a key is its state:
 *   slack_send_claim    → a post or edit started; blocks every other caller. It stays this way
 *                         once Slack answered, because the draft's `delivered` event then
 *                         refuses the draft anyway.
 *   slack_send_unknown  → Slack may or may not have done it (timeout, network, 5xx). Stays
 *                         locked until a person looks in the channel; editing the draft and
 *                         approving the new text starts a new claim.
 *   slack_send_released → Slack refused it, so nothing happened and the same approval can be
 *                         used again.
 *
 * Callers of one draft are serialised with a transaction-scoped advisory lock, so the read of
 * the latest state and the insert of the claim cannot interleave.
 */
export const SLACK_SEND_CLAIM = 'slack_send_claim'
export const SLACK_SEND_UNKNOWN = 'slack_send_unknown'
export const SLACK_SEND_RELEASED = 'slack_send_released'
const STATES = [SLACK_SEND_CLAIM, SLACK_SEND_UNKNOWN, SLACK_SEND_RELEASED] as const
export type SlackSendState = (typeof STATES)[number]

export interface SlackClaimRef {
	workspaceId: string
	actorId: string
	object: { id: string; type: string }
	/** The person's approval (events.id) when there is one, else the content hash of the draft. */
	key: string
}

/** The key a claim is taken under: one approval, or one piece of text when nobody approved it. */
export function slackClaimKey(params: {
	approval: { id: number } | null
	contentHash: string
}): string {
	return params.approval ? `approval:${params.approval.id}` : `direct:${params.contentHash}`
}

/** Slack may have done it, but we cannot tell: a timeout, a network failure or a 5xx. */
export class SlackOutcomeUnclearError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'SlackOutcomeUnclearError'
	}
}

const stateFilter = (ref: SlackClaimRef) =>
	and(
		eq(events.workspaceId, ref.workspaceId),
		eq(events.entityId, ref.object.id),
		sql`${events.data}->>'claim_key' = ${ref.key}`,
		inArray(events.action, [...STATES]),
	)

export async function claimSlackSend(db: Database, ref: SlackClaimRef): Promise<boolean> {
	return db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${`slack-send:${ref.object.id}:${ref.key}`}))`,
		)
		const [latest] = await tx
			.select({ action: events.action })
			.from(events)
			.where(stateFilter(ref))
			.orderBy(desc(events.id))
			.limit(1)
		if (latest && latest.action !== SLACK_SEND_RELEASED) return false
		await recordEvent(tx, {
			workspaceId: ref.workspaceId,
			actorId: ref.actorId,
			action: SLACK_SEND_CLAIM,
			entityType: ref.object.type,
			entityId: ref.object.id,
			data: { provider: 'slack', claim_key: ref.key },
		})
		return true
	})
}

/** The state a draft is in now, or null if it was never claimed. For a clear refusal message. */
export async function slackSendState(
	db: Database,
	ref: SlackClaimRef,
): Promise<SlackSendState | null> {
	const [latest] = await db
		.select({ action: events.action })
		.from(events)
		.where(stateFilter(ref))
		.orderBy(desc(events.id))
		.limit(1)
	return (latest?.action as SlackSendState | undefined) ?? null
}

/** Slack refused it ('released') or the outcome is unknown. A confirmed post is the `delivered` event. */
export async function settleSlackSend(
	db: Database,
	ref: SlackClaimRef,
	outcome: 'released' | 'unknown',
): Promise<void> {
	await recordEvent(db, {
		workspaceId: ref.workspaceId,
		actorId: ref.actorId,
		action: outcome === 'released' ? SLACK_SEND_RELEASED : SLACK_SEND_UNKNOWN,
		entityType: ref.object.type,
		entityId: ref.object.id,
		data: { provider: 'slack', claim_key: ref.key },
	})
}

/** What to tell the agent when the claim is not free. */
export function slackClaimRefusal(state: SlackSendState | null): string {
	return state === SLACK_SEND_UNKNOWN
		? 'An earlier attempt to use this draft may or may not have reached Slack. Do not send it again. A person has to check the channel; to post it anyway, edit the text and have it approved again.'
		: 'This draft is being used by another call right now. Do not send it again; wait and check the draft.'
}
