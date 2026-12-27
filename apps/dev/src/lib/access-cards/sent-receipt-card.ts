import { rungSentence } from '@mandat/api'
import type { Database } from '@maskin/db'
import { events, actors, heldSends, objects } from '@maskin/db/schema'
import { type CommentDecision, heldSendStatusLine } from '@maskin/shared'
import { and, eq, sql } from 'drizzle-orm'
import { postComment } from '../comments'
import { recordEvent } from '../events/record-event'
import { FLAGS, isFlagEnabledForWorkspace } from '../feature-flags'
import { markNotGone } from '../held-sends/cancel'
import { timezoneOf } from '../held-sends/digest'
import { logger } from '../logger'
import { kindLabel } from '../mandates/overview'
import { cardRecipient } from '../pilot-hold'
import { HELD_SEND_CARD_POSTED_ACTION, plainKind } from './cancel-card'
import type { RowRungChange } from './set-grant'

/**
 * The sent receipt (the access page design, For You cards, "Card sent"). The cancel card retires at
 * the release time. When the send then goes out, the person gets one receipt on the same item:
 * "Sent 14:20" with Mark wrong. Mark wrong runs the Mark wrong the app already has, which drops the
 * row one tier and counts as a correction. There is no Cancel it on a receipt, the send is gone.
 *
 * Only a send that had a cancel card gets a receipt, so a person who never saw the waiting card is
 * not handed a receipt for it. The receipt event is recorded (held_send_receipt_posted) so a tap
 * counts only on a card Maskin posted.
 */

export const HELD_SEND_RECEIPT_POSTED_ACTION = 'held_send_receipt_posted'
export const MARK_WRONG_LABEL = 'Mark wrong'
export const LOOKS_RIGHT_LABEL = 'Looks right'

export function buildSentReceiptCard(input: {
	agentName: string
	kind: string
	itemLine: string
	tier: 'check_then_do' | 'do_and_tell'
	/** The held action's one sentence from the held-sends API, shown unchanged. */
	statusLine: string
}): { content: string; decision: CommentDecision } {
	const kind = plainKind(input.kind)
	const verb = `send ${kind}`
	const label = kindLabel(input.kind)
	const now = rungSentence({
		agent: input.agentName,
		verb,
		kindLabel: label,
		rung: input.tier,
	})
	const back = rungSentence({ agent: input.agentName, verb, kindLabel: label, rung: 'ask' })
	return {
		content: `${input.statusLine}. ${input.agentName} sent this ${kind}.\n\n${now}\n\nAbout: ${input.itemLine}`,
		decision: {
			title: `${input.agentName} sent a ${kind}`,
			summary: `${input.statusLine}. It went out as checked.`,
			options: [
				{
					label: LOOKS_RIGHT_LABEL,
					recommended: true,
					consequences: [now, 'Nothing else changes'],
				},
				{
					label: MARK_WRONG_LABEL,
					destructive: true,
					consequences: [back, 'It counts as a correction'],
				},
			],
			no_draft_needed: true,
		},
	}
}

/**
 * Posts the receipt for one sent action, once. Best-effort, like the cancel card: a receipt that
 * cannot be posted must never undo or delay the send, so every failure is logged and swallowed.
 */
export async function ensureSentReceiptCard(db: Database, heldSendId: string): Promise<void> {
	try {
		await db.transaction(async (tx) => {
			const txDb = tx as unknown as Database
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtext(${`sent-receipt-card:${heldSendId}`}))`,
			)
			const [held] = await txDb
				.select()
				.from(heldSends)
				.where(eq(heldSends.id, heldSendId))
				.limit(1)
			if (!held || held.status !== 'released') return
			const cardPostedFor = (action: string) =>
				txDb
					.select({ id: events.id })
					.from(events)
					.where(
						and(
							eq(events.workspaceId, held.workspaceId),
							eq(events.action, action),
							sql`${events.data}->>'held_send_id' = ${held.id}`,
						),
					)
					.limit(1)
			// A person who never saw the waiting card gets no receipt for it.
			const [waitingCard] = await cardPostedFor(HELD_SEND_CARD_POSTED_ACTION)
			if (!waitingCard) return
			const [receipt] = await cardPostedFor(HELD_SEND_RECEIPT_POSTED_ACTION)
			if (receipt) return

			const [item] = await txDb
				.select({ title: objects.title, driver: objects.driver })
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

			const card = buildSentReceiptCard({
				agentName: agent?.name ?? 'An agent',
				kind: held.kind,
				itemLine: item.title ?? 'this item',
				tier: held.tier,
				statusLine: heldSendStatusLine({
					status: held.status,
					releaseAt: held.releaseAt,
					settledAt: held.settledAt,
					timezone: await timezoneOf(txDb, people[0] as string),
				}),
			})
			const comment = await postComment(txDb, {
				workspaceId: held.workspaceId,
				actorId: held.agentId,
				entityId: held.objectId,
				content: card.content,
				mentions: people,
				decision: card.decision,
				attention: 2,
				authorSessionId: held.sessionId ?? undefined,
			})
			await recordEvent(tx, {
				workspaceId: held.workspaceId,
				actorId: held.agentId,
				action: HELD_SEND_RECEIPT_POSTED_ACTION,
				entityType: 'object',
				entityId: held.objectId,
				data: { held_send_id: held.id, card_event_id: String(comment.comment.id) },
			})
		})
	} catch (err) {
		logger.warn('Could not post the sent receipt for a held send', {
			heldSendId,
			error: err instanceof Error ? err.name : 'unknown',
		})
	}
}

export interface SentReceiptTap {
	heldSendId: string
	answer: 'mark_wrong' | 'looks_right'
}

/** The answer a person's reply gives to a sent receipt, if the reply is on one. */
export async function resolveSentReceiptTap(
	db: Database,
	params: {
		workspaceId: string
		entityId: string
		parentEventId: number | undefined
		content: string
	},
): Promise<SentReceiptTap | null> {
	if (params.parentEventId === undefined) return null
	const text = params.content.trim()
	const answer =
		text === MARK_WRONG_LABEL ? 'mark_wrong' : text === LOOKS_RIGHT_LABEL ? 'looks_right' : null
	if (!answer) return null
	const [card] = await db
		.select({ data: events.data })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, params.workspaceId),
				eq(events.action, HELD_SEND_RECEIPT_POSTED_ACTION),
				eq(events.entityId, params.entityId),
				sql`${events.data}->>'card_event_id' = ${String(params.parentEventId)}`,
			),
		)
		.limit(1)
	const heldSendId = (card?.data as { held_send_id?: string } | null | undefined)?.held_send_id
	return heldSendId ? { heldSendId, answer } : null
}

/** Looks right changes nothing. Mark wrong runs the app's own Mark wrong, or says plainly why not. */
export async function applySentReceiptTap(
	db: Database,
	params: { workspaceId: string; personId: string; tap: SentReceiptTap },
): Promise<
	| { ok: true; change?: RowRungChange }
	| { ok: false; code: 'FORBIDDEN' | 'CONFLICT'; message: string }
> {
	if (params.tap.answer === 'looks_right') return { ok: true }
	const outcome = await markNotGone(db, {
		workspaceId: params.workspaceId,
		heldSendId: params.tap.heldSendId,
		actorId: params.personId,
	})
	if (outcome.ok) {
		if (outcome.drop.result !== 'dropped') return { ok: true }
		const [held] = await db
			.select({ agentId: heldSends.agentId, kind: heldSends.kind })
			.from(heldSends)
			.where(eq(heldSends.id, params.tap.heldSendId))
			.limit(1)
		return {
			ok: true,
			change: {
				agentId: held?.agentId ?? null,
				capability: held?.kind ?? '',
				oldRung: outcome.drop.from,
				newRung: outcome.drop.to,
			},
		}
	}
	if (outcome.reason === 'not_allowed') {
		return {
			ok: false,
			code: 'FORBIDDEN',
			message: 'Only a person who can write may mark a send wrong.',
		}
	}
	return {
		ok: false,
		code: 'CONFLICT',
		message:
			outcome.reason === 'not_released'
				? 'This send has not gone out yet, so it cannot be marked wrong.'
				: 'That send is gone, so there is nothing to mark.',
	}
}
