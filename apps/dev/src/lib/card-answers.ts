/**
 * card-answers.ts — keeps what a person answered on a decision card, and how it turned out.
 *
 * The record is `data.answer` on the person's reply (see cardAnswerSchema). The server writes it
 * when the reply is posted, never the client, so a tap and a typed reply look the same to an
 * agent reading the comments. Cards that end without a reply carry the record on the card itself.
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
import { and, desc, eq, sql } from 'drizzle-orm'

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
				eq(events.action, 'commented'),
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
 * Copies the outcome an asking agent reports onto the answer it is about. Only the agent that wrote
 * the card counts, and only a comment in the card's thread. Returns whether an answer was updated.
 * A card that has no answer yet takes nothing: there is no record to attach it to.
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

	const [answer] = await db
		.select({ id: events.id })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, input.workspaceId),
				eq(events.entityId, input.entityId),
				eq(events.action, 'commented'),
				sql`${events.data}->'answer'->>'card_event_id' = ${String(card.id)}`,
			),
		)
		.orderBy(desc(events.id))
		.limit(1)
	if (!answer) return false

	const recorded = {
		...outcome,
		comment_event_id: input.commentEventId,
		recorded_at: (input.now ?? new Date()).toISOString(),
	}
	await db
		.update(events)
		.set({
			data: sql`jsonb_set(${events.data}, '{answer,outcome}', ${JSON.stringify(recorded)}::jsonb, true)`,
		})
		.where(eq(events.id, answer.id))
	return true
}

/**
 * Marks a card that ended with no reply: its default on silence was carried out, or it lapsed
 * unanswered. The record sits on the card itself because there is no reply to carry it. Does
 * nothing when the card already has an answer block.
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
	const block: CardAnswer = {
		card_event_id: input.cardEventId,
		via: input.via,
		option_label: input.optionLabel ?? null,
		option_position: input.optionPosition ?? null,
		answered_at: (input.now ?? new Date()).toISOString(),
	}
	await db
		.update(events)
		.set({
			data: sql`CASE WHEN ${events.data}->'answer' IS NULL
				THEN ${events.data} || jsonb_build_object('answer', ${JSON.stringify(block)}::jsonb)
				ELSE ${events.data} END`,
		})
		.where(eq(events.id, input.cardEventId))
}
