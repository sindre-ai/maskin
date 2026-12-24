import { z } from 'zod'
import { ANSWER_REASONS } from './comment-decision'

/**
 * The record the server keeps when a decision card is answered, ended or carried out. It sits on
 * the person's reply (data.answer), so anyone who can read the comment can read the answer.
 *
 * - tap: the person pressed an option. The reply text is the option's label.
 * - typed: the person wrote their own reply, no option. The text stays on the reply.
 * - default: the deadline passed and the card's default on silence was carried out. Written on the card.
 * - lapsed: the deadline passed with no answer. Written on the card.
 *
 * Only the server writes it. A request body cannot carry one.
 */
export const ANSWER_VIA = ['tap', 'typed', 'default', 'lapsed'] as const
export type AnswerVia = (typeof ANSWER_VIA)[number]

/** How an answer turned out, told by the agent that asked. */
export const ANSWER_OUTCOMES = ['worked', 'did_not_work', 'unknown'] as const
export type AnswerOutcomeValue = (typeof ANSWER_OUTCOMES)[number]

export const OUTCOME_NOTE_MAX_LENGTH = 300

export const cardAnswerSchema = z.object({
	/** The card comment this answers. */
	card_event_id: z.number().int().positive(),
	via: z.enum(ANSWER_VIA),
	/** The option chosen (or carried out by default). Null for a typed reply or a lapse. */
	option_label: z.string().nullable(),
	/** Place of the option on the card, counting from 1. Null when there is no option. */
	option_position: z.number().int().positive().nullable(),
	answered_at: z.string().datetime({ offset: true }),
	/** The one-tap reason for a Skip or Hold. */
	reason: z.enum(ANSWER_REASONS).optional(),
	outcome: z
		.object({
			value: z.enum(ANSWER_OUTCOMES),
			note: z.string().max(OUTCOME_NOTE_MAX_LENGTH).optional(),
			/** The asking agent's follow-up comment that reported it. */
			comment_event_id: z.number().int().positive(),
			recorded_at: z.string().datetime({ offset: true }),
		})
		.optional(),
	/** Set when the record was rebuilt from an old reply by the backfill script. */
	backfilled: z.boolean().optional(),
})
export type CardAnswer = z.infer<typeof cardAnswerSchema>

/** Reads data.answer off an event. Null when absent or malformed. */
export function parseCardAnswer(raw: unknown): CardAnswer | null {
	const parsed = cardAnswerSchema.safeParse(raw)
	return parsed.success ? parsed.data : null
}
