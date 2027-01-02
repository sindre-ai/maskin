import { rungSentence } from '@mandat/api'
import type { Database } from '@maskin/db'
import { events, actors, heldSends, mandates, objects } from '@maskin/db/schema'
import { type CommentDecision, heldSendStatusLine } from '@maskin/shared'
import { and, eq, sql } from 'drizzle-orm'
import { postComment } from '../comments'
import { recordEvent, recordEventReturning } from '../events/record-event'
import { FLAGS, isFlagEnabledForWorkspace } from '../feature-flags'
import { cancelHeldSend } from '../held-sends/cancel'
import { timezoneOf } from '../held-sends/digest'
import type { HeldSendRow } from '../held-sends/hold'
import { logger } from '../logger'
import { kindLabel } from '../mandates/overview'
import { cardRecipient } from '../pilot-hold'
import { isWorkspaceHumanNonViewer } from '../workspace-auth'
import { ensurePutBackCard } from './put-back-card'
import type { RowRungChange } from './set-grant'

/**
 * The Cancel card (the access page design, For You cards). When a send is allowed and held for its
 * window, the person gets one card on the item with two buttons: Cancel it, or Send now. The card
 * leaves For You when the window ends. Cancel runs the cancel the app already has, which drops the
 * row to Ask and counts as a correction, so Put it back stays one tap away on the page and the
 * digest. Send now ends the window early; the sweep that releases sends then sends it.
 *
 * The card event is recorded (held_send_card_posted) so a tap counts only on a card Maskin posted:
 * a decision card an agent writes by hand with the same words does nothing.
 */

export const HELD_SEND_CARD_POSTED_ACTION = 'held_send_card_posted'
export const HELD_SEND_SEND_NOW_ACTION = 'send_now_tapped'
export const CANCEL_LABEL = 'Cancel it'
export const SEND_NOW_LABEL = 'Send now'

/** "email" for "email", "slack message" for "slack_message". */
export function plainKind(kind: string): string {
	return kind.replace(/_/g, ' ')
}

export function buildCancelCard(input: {
	agentName: string
	kind: string
	windowMinutes: number
	/** ISO time the window ends, so the card retires itself then. */
	releaseAt: string
	itemLine: string
	/** The tier of the hold, so the sentence says what the row really is: Check then do or Do and tell. */
	tier: 'check_then_do' | 'do_and_tell'
	/** The held action's one sentence from the held-sends API, shown unchanged. */
	statusLine: string
}): { content: string; decision: CommentDecision } {
	const kind = plainKind(input.kind)
	const minutes = input.windowMinutes
	const goes = `${input.agentName} sends this ${kind} in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
	const sentence = rungSentence({
		agent: input.agentName,
		verb: `send ${kind}`,
		kindLabel: kindLabel(input.kind),
		rung: input.tier,
	})
	return {
		content: `${input.statusLine}. ${goes}. It passed its check. Cancel it before then, or send it now.\n\n${sentence}\n\nAbout: ${input.itemLine}`,
		decision: {
			title: 'Cancel this send?',
			summary: `${input.statusLine}. It passed its check.`,
			options: [
				{
					label: CANCEL_LABEL,
					recommended: true,
					consequences: ['Nothing goes out', 'This kind of send drops to Ask. You can put it back'],
				},
				{
					label: SEND_NOW_LABEL,
					destructive: true,
					consequences: ['It goes out now, exactly as checked', 'Nothing more to wait for'],
				},
			],
			expires_at: input.releaseAt,
			no_draft_needed: true,
		},
	}
}

/**
 * Posts the card for one held send, once. Best-effort: a card that cannot be posted must never
 * undo or delay the hold, so every failure is logged and swallowed. Only people who have the
 * access page get it.
 */
export async function ensureCancelCard(db: Database, held: HeldSendRow): Promise<void> {
	try {
		await db.transaction(async (tx) => {
			const txDb = tx as unknown as Database
			// Two calls for one hold must not each post a card.
			await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`cancel-card:${held.id}`}))`)
			const [posted] = await txDb
				.select({ id: events.id })
				.from(events)
				.where(
					and(
						eq(events.workspaceId, held.workspaceId),
						eq(events.action, HELD_SEND_CARD_POSTED_ACTION),
						sql`${events.data}->>'held_send_id' = ${held.id}`,
					),
				)
				.limit(1)
			if (posted) return
			// Still waiting? A hold that already settled needs no card.
			if (held.status !== 'held') return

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

			const statusLine = heldSendStatusLine({
				status: held.status,
				releaseAt: held.releaseAt,
				settledAt: held.settledAt,
				timezone: await timezoneOf(txDb, people[0] as string),
			})
			const card = buildCancelCard({
				agentName: agent?.name ?? 'An agent',
				kind: held.kind,
				windowMinutes: Math.max(1, Math.round(held.windowSeconds / 60)),
				releaseAt: held.releaseAt.toISOString(),
				itemLine: item.title ?? 'this item',
				tier: held.tier,
				statusLine,
			})
			const comment = await postComment(txDb, {
				workspaceId: held.workspaceId,
				actorId: held.agentId,
				entityId: held.objectId,
				content: card.content,
				mentions: people,
				decision: card.decision,
				attention: 3,
				authorSessionId: held.sessionId ?? undefined,
			})
			await recordEvent(tx, {
				workspaceId: held.workspaceId,
				actorId: held.agentId,
				action: HELD_SEND_CARD_POSTED_ACTION,
				entityType: 'object',
				entityId: held.objectId,
				data: { held_send_id: held.id, card_event_id: String(comment.comment.id) },
			})
		})
	} catch (err) {
		logger.warn('Could not post the cancel card for a held send', {
			workspaceId: held.workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
	}
}

export interface CancelCardTap {
	cardEventId: number
	heldSendId: string
	answer: 'cancel' | 'send_now'
}

/** The answer a person's reply gives to a cancel card, if the reply is on one. */
export async function resolveCancelCardTap(
	db: Database,
	params: {
		workspaceId: string
		entityId: string
		parentEventId: number | undefined
		content: string
	},
): Promise<CancelCardTap | null> {
	if (params.parentEventId === undefined) return null
	const text = params.content.trim()
	const answer = text === CANCEL_LABEL ? 'cancel' : text === SEND_NOW_LABEL ? 'send_now' : null
	if (!answer) return null
	const [card] = await db
		.select({ data: events.data })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, params.workspaceId),
				eq(events.action, HELD_SEND_CARD_POSTED_ACTION),
				eq(events.entityId, params.entityId),
				sql`${events.data}->>'card_event_id' = ${String(params.parentEventId)}`,
			),
		)
		.limit(1)
	const heldSendId = (card?.data as { held_send_id?: string } | null | undefined)?.held_send_id
	if (!heldSendId) return null
	return { cardEventId: params.parentEventId, heldSendId, answer }
}

export type CancelCardOutcome =
	| { ok: true; change?: RowRungChange }
	| { ok: false; code: 'FORBIDDEN' | 'CONFLICT'; message: string }

/**
 * Applies the tap: Cancel runs the app's own cancel, Send now ends the window now. A send that
 * already went, or was already cancelled, answers with a plain line and the card stays as it was.
 */
export async function applyCancelCardTap(
	db: Database,
	params: { workspaceId: string; personId: string; tap: CancelCardTap },
): Promise<CancelCardOutcome> {
	const { tap } = params
	if (tap.answer === 'cancel') {
		const outcome = await cancelHeldSend(db, {
			workspaceId: params.workspaceId,
			heldSendId: tap.heldSendId,
			actorId: params.personId,
		})
		if (outcome.ok) {
			// A cancel counts as a correction and drops the row to Ask: offer Put it back.
			if (outcome.drop.result !== 'dropped') return { ok: true }
			await ensurePutBackCard(db, outcome.held.id)
			const [row] = outcome.held.mandateId
				? await db
						.select({ agentId: mandates.agentId })
						.from(mandates)
						.where(eq(mandates.id, outcome.held.mandateId))
						.limit(1)
				: []
			return {
				ok: true,
				change: {
					agentId: row?.agentId ?? null,
					capability: outcome.held.kind,
					oldRung: outcome.drop.from,
					newRung: outcome.drop.to,
				},
			}
		}
		if (outcome.reason === 'not_allowed') {
			return { ok: false, code: 'FORBIDDEN', message: 'Only a person who can write may cancel.' }
		}
		return {
			ok: false,
			code: 'CONFLICT',
			message:
				outcome.reason === 'already_cancelled'
					? 'This send was already cancelled.'
					: 'This send already went, so it can no longer be cancelled.',
		}
	}
	if (!(await isWorkspaceHumanNonViewer(db, params.personId, params.workspaceId))) {
		return { ok: false, code: 'FORBIDDEN', message: 'Only a person who can write may send now.' }
	}
	// The same claim the sweep uses: only a send still waiting is moved up, so a send that was
	// cancelled or already claimed is left alone.
	const [moved] = await db
		.update(heldSends)
		.set({ releaseAt: sql`now()` })
		.where(
			and(
				eq(heldSends.id, tap.heldSendId),
				eq(heldSends.workspaceId, params.workspaceId),
				eq(heldSends.status, 'held'),
			),
		)
		.returning({ id: heldSends.id, objectId: heldSends.objectId, kind: heldSends.kind })
	if (!moved) {
		return {
			ok: false,
			code: 'CONFLICT',
			message: 'This send already went or was cancelled, so it cannot be sent now.',
		}
	}
	await recordEventReturning(db, {
		workspaceId: params.workspaceId,
		actorId: params.personId,
		action: HELD_SEND_SEND_NOW_ACTION,
		entityType: 'object',
		entityId: moved.objectId,
		data: { held_send_id: moved.id, kind: moved.kind },
	})
	return { ok: true }
}
