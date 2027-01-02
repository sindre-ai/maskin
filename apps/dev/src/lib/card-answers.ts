/**
 * card-answers.ts — keeps what a person answered on a decision card, and how it turned out.
 *
 * The record is `data.answer` on the person's reply (see cardAnswerSchema). The server writes it
 * when the reply is posted, never the client, so a tap and a typed reply look the same to an
 * agent reading the comments. A card that ends without a reply gets its record as a new row that
 * points at the card; its outcome is a new row that points at the answer. History is append-only,
 * so nothing here edits a row: lib/comment-amendments.ts folds the rows back into `data.answer` on
 * every read that returns comments.
 *
 * Bet "Fewer asks that learn from answers", task "Save each card answer, reason and outcome".
 */
import type { Database } from '@maskin/db'
import { events } from '@maskin/db/schema'
import {
	ANSWER_OUTCOMES,
	type AnswerOutcomeValue,
	type AnswerVia,
	type CardAnswer,
	OUTCOME_NOTE_MAX_LENGTH,
	parseCommentDecision,
} from '@maskin/shared'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { COMMENT_ANSWER_OUTCOME_ACTION, COMMENT_ANSWER_RECORDED_ACTION } from './comment-amendments'
import { recordEvent } from './events/record-event'

type CardRow = { id: number; actorId: string; data: unknown }

/** The decision card comment `cardEventId` on this object, or null when it is not one. */
async function findCard(
	db: Database,
	input: { workspaceId: string; entityId: string; cardEventId: number },
): Promise<CardRow | null> {
	const [row] = await db
		.select({ id: events.id, actorId: events.actorId, data: events.data })
		.from(events)
		.where(
			and(
				eq(events.id, input.cardEventId),
				eq(events.workspaceId, input.workspaceId),
				eq(events.entityId, input.entityId),
				eq(events.action, 'commented'),
				sql`${events.data}->'decision' IS NOT NULL`,
			),
		)
		.limit(1)
	return row ? { id: Number(row.id), actorId: row.actorId, data: row.data } : null
}

/**
 * The answer block for a reply a person is posting under a decision card, or null when the reply
 * answers nothing: an agent's reply, a reply under something that is not a card, or a second reply
 * after the card already has its answer. A reply whose text is one of the card's option labels is
 * a tap; anything else is typed, with no option.
 */
export async function buildAnswerForReply(
	db: Database,
	input: {
		workspaceId: string
		entityId: string
		actorType: string
		cardEventId: number | undefined
		content: string
		now?: Date
	},
): Promise<CardAnswer | null> {
	if (input.actorType === 'agent' || input.cardEventId === undefined) return null
	const card = await findCard(db, {
		workspaceId: input.workspaceId,
		entityId: input.entityId,
		cardEventId: input.cardEventId,
	})
	if (!card) return null
	const decision = parseCommentDecision((card.data as { decision?: unknown } | null)?.decision)
	if (!decision) return null

	// The first answer is the answer. Later replies are conversation.
	const [earlier] = await db
		.select({ id: events.id })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, input.workspaceId),
				eq(events.entityId, input.entityId),
				inArray(events.action, ['commented', COMMENT_ANSWER_RECORDED_ACTION]),
				sql`${events.data}->'answer'->>'card_event_id' = ${String(card.id)}`,
				sql`${events.data}->'answer'->>'via' IN ('tap', 'typed')`,
			),
		)
		.limit(1)
	if (earlier) return null

	const text = input.content.trim()
	const index = decision.options.findIndex((option) => option.label.trim() === text)
	const option = index >= 0 ? decision.options[index] : null
	return {
		card_event_id: card.id,
		via: option ? 'tap' : 'typed',
		option_label: option ? option.label : null,
		option_position: option ? index + 1 : null,
		answered_at: (input.now ?? new Date()).toISOString(),
	}
}

/** What an agent's comment says about how an answer turned out, from its metadata. */
export function readOutcome(
	metadata: unknown,
): { value: AnswerOutcomeValue; note?: string } | null {
	if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null
	const { outcome, outcome_note: note } = metadata as Record<string, unknown>
	if (typeof outcome !== 'string') return null
	if (!(ANSWER_OUTCOMES as readonly string[]).includes(outcome)) return null
	const trimmed = typeof note === 'string' ? note.trim().slice(0, OUTCOME_NOTE_MAX_LENGTH) : ''
	return { value: outcome as AnswerOutcomeValue, ...(trimmed ? { note: trimmed } : {}) }
}

/**
 * Records the outcome an asking agent reports for the answer it is about. Only the agent that wrote
 * the card counts, and only a comment in the card's thread. The outcome is a new row that points at
 * the answer (history is append-only); reads fold it into `data.answer.outcome`. Returns whether an
 * outcome was recorded. A card that has no answer yet takes nothing: there is no record to attach
 * it to.
 */
export async function recordOutcomeFromComment(
	db: Database,
	input: {
		workspaceId: string
		entityId: string
		authorId: string
		authorType: string
		/** The thread root the comment was stored under. */
		threadRootId: number | undefined
		commentEventId: number
		metadata: unknown
		now?: Date
	},
): Promise<boolean> {
	if (input.authorType !== 'agent' || input.threadRootId === undefined) return false
	const outcome = readOutcome(input.metadata)
	if (!outcome) return false
	const card = await findCard(db, {
		workspaceId: input.workspaceId,
		entityId: input.entityId,
		cardEventId: input.threadRootId,
	})
	if (!card || card.actorId !== input.authorId) return false

	// The answer is a reply that carries its record, or a record row that points at the comment (a
	// card ended by default or lapse, a backfilled reply).
	const [found] = await db
		.select({ id: events.id, action: events.action, data: events.data })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, input.workspaceId),
				eq(events.entityId, input.entityId),
				inArray(events.action, ['commented', COMMENT_ANSWER_RECORDED_ACTION]),
				sql`${events.data}->'answer'->>'card_event_id' = ${String(card.id)}`,
			),
		)
		.orderBy(desc(events.id))
		.limit(1)
	if (!found) return false
	const answerId =
		found.action === 'commented'
			? Number(found.id)
			: Number((found.data as { commentEventId?: unknown } | null)?.commentEventId)
	if (!Number.isFinite(answerId)) return false

	const recorded = {
		...outcome,
		comment_event_id: input.commentEventId,
		recorded_at: (input.now ?? new Date()).toISOString(),
	}
	await recordEvent(db, {
		workspaceId: input.workspaceId,
		actorId: input.authorId,
		action: COMMENT_ANSWER_OUTCOME_ACTION,
		entityType: 'object',
		entityId: input.entityId,
		data: { commentEventId: answerId, outcome: recorded },
	})
	return true
}

/**
 * Marks a card that ended with no reply: its default on silence was carried out, or it lapsed
 * unanswered. The record is a new row that points at the card, because there is no reply to carry
 * it; reads fold it into the card's `data.answer`. Does nothing when the card already has an answer
 * block or an end record.
 */
export async function recordCardEnd(
	db: Database,
	input: {
		cardEventId: number
		via: Extract<AnswerVia, 'default' | 'lapsed'>
		optionLabel?: string | null
		optionPosition?: number | null
		now?: Date
	},
): Promise<void> {
	const [card] = await db
		.select({
			workspaceId: events.workspaceId,
			entityId: events.entityId,
			actorId: events.actorId,
			data: events.data,
		})
		.from(events)
		.where(eq(events.id, input.cardEventId))
		.limit(1)
	if (!card || (card.data as { answer?: unknown } | null)?.answer) return
	const [ended] = await db
		.select({ id: events.id })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, card.workspaceId),
				eq(events.entityId, card.entityId),
				eq(events.action, COMMENT_ANSWER_RECORDED_ACTION),
				sql`${events.data}->>'commentEventId' = ${String(input.cardEventId)}`,
			),
		)
		.limit(1)
	if (ended) return
	const block: CardAnswer = {
		card_event_id: input.cardEventId,
		via: input.via,
		option_label: input.optionLabel ?? null,
		option_position: input.optionPosition ?? null,
		answered_at: (input.now ?? new Date()).toISOString(),
	}
	await recordEvent(db, {
		workspaceId: card.workspaceId,
		actorId: card.actorId,
		action: COMMENT_ANSWER_RECORDED_ACTION,
		entityType: 'object',
		entityId: card.entityId,
		data: { commentEventId: input.cardEventId, answer: block },
	})
}
