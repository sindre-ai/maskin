import { rungSentence } from '@mandat/api'
import type { Database } from '@maskin/db'
import { events, actors, heldSends, objects } from '@maskin/db/schema'
import type { CommentDecision, MandateTier } from '@maskin/shared'
import { and, eq, sql } from 'drizzle-orm'
import { postComment } from '../comments'
import { recordEvent } from '../events/record-event'
import { FLAGS, isFlagEnabledForWorkspace } from '../feature-flags'
import { putBackRow } from '../held-sends/cancel'
import { logger } from '../logger'
import { kindLabel } from '../mandates/overview'
import { cardRecipient } from '../pilot-hold'
import { plainKind } from './cancel-card'
import type { RowRungChange } from './set-grant'

/**
 * The Digest card for a row that dropped (the access page design, For You cards). A cancel counts
 * as a correction and drops the row to Ask. The person who cancelled is offered one card to undo
 * that: Put it back, or Leave it. Put it back runs the put-back the app already has, which only
 * restores a row nobody edited since.
 *
 * A card Maskin did not post (put_back_card_posted) moves nothing, like every other access card.
 */

export const PUT_BACK_CARD_POSTED_ACTION = 'put_back_card_posted'
export const PUT_BACK_LABEL = 'Put it back'
export const LEAVE_IT_LABEL = 'Leave it'

export function buildPutBackCard(input: {
	agentName: string
	kind: string
	fromTier: MandateTier
}): { content: string; decision: CommentDecision } {
	const kind = plainKind(input.kind)
	const label = kindLabel(input.kind)
	const verb = `send ${kind}`
	const now = rungSentence({ agent: input.agentName, verb, kindLabel: label, rung: 'ask' })
	const back = rungSentence({
		agent: input.agentName,
		verb,
		kindLabel: label,
		rung: input.fromTier,
	})
	return {
		content: `You cancelled a ${kind} from ${input.agentName}, so it now waits for your yes each time.\n\n${now}`,
		decision: {
			title: `Put ${input.agentName} back?`,
			summary: `You cancelled a ${kind} from ${input.agentName}. That kind of send dropped to Ask.`,
			options: [
				{
					label: LEAVE_IT_LABEL,
					recommended: true,
					consequences: [now, 'Nothing else changes'],
				},
				{
					label: PUT_BACK_LABEL,
					destructive: true,
					consequences: [back, 'Only if nobody changed the rule since'],
				},
			],
			no_draft_needed: true,
		},
	}
}

/**
 * Posts the put-back card for one dropped send, once. Best-effort, like the cancel card: a card
 * that cannot be posted never undoes the cancel. Only people who have the access page get it.
 */
export async function ensurePutBackCard(db: Database, heldSendId: string): Promise<void> {
	try {
		await db.transaction(async (tx) => {
			const txDb = tx as unknown as Database
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtext(${`put-back-card:${heldSendId}`}))`,
			)
			const [held] = await txDb
				.select()
				.from(heldSends)
				.where(eq(heldSends.id, heldSendId))
				.limit(1)
			if (!held || !held.droppedAt || !held.droppedFromTier || held.putBackAt) return
			const [posted] = await txDb
				.select({ id: events.id })
				.from(events)
				.where(
					and(
						eq(events.workspaceId, held.workspaceId),
						eq(events.action, PUT_BACK_CARD_POSTED_ACTION),
						sql`${events.data}->>'held_send_id' = ${held.id}`,
					),
				)
				.limit(1)
			if (posted) return
			const [item] = await txDb
				.select({ driver: objects.driver })
				.from(objects)
				.where(and(eq(objects.id, held.objectId), eq(objects.workspaceId, held.workspaceId)))
				.limit(1)
			if (!item) return
			const [agent] = await txDb
				.select({ name: actors.name })
				.from(actors)
				.where(eq(actors.id, held.agentId))
				.limit(1)
			const people = (
				await cardRecipient(txDb, held.workspaceId, { driver: item.driver ?? null })
			).filter((id) =>
				isFlagEnabledForWorkspace(held.workspaceId, FLAGS.ACCESS_PAGE, { actorId: id }),
			)
			if (people.length === 0) return
			const card = buildPutBackCard({
				agentName: agent?.name ?? 'An agent',
				kind: held.kind,
				fromTier: held.droppedFromTier,
			})
			const comment = await postComment(txDb, {
				workspaceId: held.workspaceId,
				actorId: held.agentId,
				entityId: held.objectId,
				content: card.content,
				mentions: people,
				decision: card.decision,
				attention: 2,
			})
			await recordEvent(tx, {
				workspaceId: held.workspaceId,
				actorId: held.agentId,
				action: PUT_BACK_CARD_POSTED_ACTION,
				entityType: 'object',
				entityId: held.objectId,
				data: { held_send_id: held.id, card_event_id: String(comment.comment.id) },
			})
		})
	} catch (err) {
		logger.warn('Could not post the put-back card', {
			heldSendId,
			error: err instanceof Error ? err.name : 'unknown',
		})
	}
}

export interface PutBackCardTap {
	heldSendId: string
	answer: 'put_back' | 'leave'
}

export async function resolvePutBackCardTap(
	db: Database,
	params: {
		workspaceId: string
		entityId: string
		parentEventId: number | undefined
		content: string
	},
): Promise<PutBackCardTap | null> {
	if (params.parentEventId === undefined) return null
	const text = params.content.trim()
	const answer = text === PUT_BACK_LABEL ? 'put_back' : text === LEAVE_IT_LABEL ? 'leave' : null
	if (!answer) return null
	const [card] = await db
		.select({ data: events.data })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, params.workspaceId),
				eq(events.action, PUT_BACK_CARD_POSTED_ACTION),
				eq(events.entityId, params.entityId),
				sql`${events.data}->>'card_event_id' = ${String(params.parentEventId)}`,
			),
		)
		.limit(1)
	const heldSendId = (card?.data as { held_send_id?: string } | null | undefined)?.held_send_id
	return heldSendId ? { heldSendId, answer } : null
}

/** Leave it changes nothing. Put it back restores the row, or says plainly why it could not. */
export async function applyPutBackCardTap(
	db: Database,
	params: { workspaceId: string; personId: string; tap: PutBackCardTap },
): Promise<
	| { ok: true; change?: RowRungChange }
	| { ok: false; code: 'FORBIDDEN' | 'CONFLICT'; message: string }
> {
	if (params.tap.answer === 'leave') return { ok: true }
	const outcome = await putBackRow(db, {
		workspaceId: params.workspaceId,
		heldSendId: params.tap.heldSendId,
		actorId: params.personId,
	})
	if (outcome.ok) {
		return {
			ok: true,
			change: {
				agentId: outcome.agentId,
				capability: outcome.kind,
				oldRung: outcome.from,
				newRung: outcome.tier,
			},
		}
	}
	if (outcome.reason === 'not_allowed') {
		return {
			ok: false,
			code: 'FORBIDDEN',
			message: 'Only a person who owns or administers this workspace can put a rule back.',
		}
	}
	const why: Record<string, string> = {
		not_found: 'That send is gone, so there is nothing to put back.',
		nothing_to_restore: 'No rule was dropped for this send, so there is nothing to put back.',
		already_put_back: 'This rule was already put back.',
		row_changed: 'The rule was changed after it dropped, so it was left as it is.',
	}
	return { ok: false, code: 'CONFLICT', message: why[outcome.reason] ?? 'Nothing to put back.' }
}
