/**
 * decision-record.ts — one decision record for each decision card that gets an answer (bet
 * "Protokol decision record", task "Record each decision when a card is answered").
 *
 * A record is an object of type decision (extensions/decisions). Three things answer a card, and
 * each leaves exactly one record marked source card_answer:
 *   - tap: a person's reply that is the exact label of one of the card's options;
 *   - typed: a person's plain reply in the card's thread;
 *   - default: the card ran out and its default on silence was carried out
 *     (services/decision-default-wake.ts).
 * A card can also end with no offered option picked. Each of these leaves one record marked
 * source card_answer with a metadata.reason and the date it was asked (asked_at), and no chosen
 * option:
 *   - dismissed: a person hid the card without answering;
 *   - withdrawn: the asking agent, the Chief of Staff or a newer card from the same agent retired it;
 *   - lapsed: its deadline passed with no answer (see services/decision-default-wake.ts).
 * A typed reply is a record with no chosen option and answered_via typed. Answered in another place
 * (a chat, a comment elsewhere, or the person doing the thing themselves) is not recorded: the
 * server cannot tell that cheaply, and a guess would be worse than a gap.
 * The card is the key (metadata.card_id), so a second reply in the same thread, a retry or a second
 * server instance finds the record and writes nothing. A no-answer record is written once per card
 * and only while the card has no record at all; an answer is still recorded after a no-answer one.
 *
 * Agents write their own records through the objects API. Those are always marked agent_reported:
 * a record the agent wrote about itself is not an audit trail (see ensureAgentReportedSource).
 */
import type { Database, Transaction } from '@maskin/db'
import { events, actors, objects } from '@maskin/db/schema'
import { DECISION_TYPE, type DecisionSource } from '@maskin/ext-decisions/shared'
import {
	type CommentDecision,
	findDefaultOnSilenceOption,
	isPlainSendApproval,
	parseCommentDecision,
} from '@maskin/shared'
import { and, desc, eq, or, sql } from 'drizzle-orm'
import { capturePosthogEvent } from './analytics/posthog'
import { kindOf } from './ask-settlement'
import { recordEvent } from './events/record-event'
import { logger } from './logger'

export type AnsweredVia = 'tap' | 'typed' | 'default'
export type NoAnswerReason = 'dismissed' | 'withdrawn' | 'lapsed'

/** Longest answer text kept on a record. A typed reply can be long. */
const ANSWER_MAX = 500

/** A decision card (kind decision, posted by an agent) and what it offered. */
export interface DecisionCard {
	id: number
	actorId: string
	/** The object the card sat on. */
	objectId: string
	decision: CommentDecision
	/** When the card was posted. Set when the card is read back from its comment. */
	askedAt?: Date
}

/**
 * The card a person's reply answers: the newest decision card by an agent in the thread the reply
 * sits in (the root comment itself or a reply to it) that was posted before the reply. Null when
 * the thread holds none, only exception cards, which are not decisions, or a newest card that only
 * approves a prepared message: the gate records that send, so it writes no decision record, and an
 * older card in the thread is not answered in its place.
 */
export async function findAnsweredCard(
	db: Database,
	params: {
		workspaceId: string
		entityId: string
		threadRootEventId: number
		replyEventId: number
	},
): Promise<DecisionCard | null> {
	const rows = await db
		.select({ id: events.id, actorId: events.actorId, data: events.data })
		.from(events)
		.innerJoin(actors, and(eq(actors.id, events.actorId), eq(actors.type, 'agent')))
		.where(
			and(
				eq(events.workspaceId, params.workspaceId),
				eq(events.entityType, 'object'),
				eq(events.entityId, params.entityId),
				eq(events.action, 'commented'),
				sql`${events.data}->'decision' IS NOT NULL`,
				sql`${events.id} < ${params.replyEventId}`,
				or(
					eq(events.id, params.threadRootEventId),
					sql`${events.data}->>'parentEventId' = ${String(params.threadRootEventId)}`,
				),
			),
		)
		.orderBy(desc(events.id))
		.limit(1)
	const row = rows[0]
	if (!row) return null
	const decision = parseCommentDecision((row.data as { decision?: unknown } | null)?.decision)
	if (!decision || kindOf(decision) !== 'decision') return null
	if (isPlainSendApproval(decision)) return null
	return { id: Number(row.id), actorId: row.actorId, objectId: params.entityId, decision }
}

/**
 * A decision card by its comment id: a real decision (not an exception card, not a plain approval
 * of a prepared message) posted by an agent. Null otherwise.
 */
export async function loadDecisionCard(
	db: Database,
	params: { workspaceId: string; commentId: number },
): Promise<DecisionCard | null> {
	const [row] = await db
		.select({
			id: events.id,
			actorId: events.actorId,
			entityId: events.entityId,
			data: events.data,
			createdAt: events.createdAt,
		})
		.from(events)
		.innerJoin(actors, and(eq(actors.id, events.actorId), eq(actors.type, 'agent')))
		.where(
			and(
				eq(events.id, params.commentId),
				eq(events.workspaceId, params.workspaceId),
				eq(events.entityType, 'object'),
				eq(events.action, 'commented'),
				sql`${events.data}->'decision' IS NOT NULL`,
			),
		)
		.limit(1)
	if (!row) return null
	const decision = parseCommentDecision((row.data as { decision?: unknown } | null)?.decision)
	if (!decision || kindOf(decision) !== 'decision') return null
	if (isPlainSendApproval(decision)) return null
	return {
		id: Number(row.id),
		actorId: row.actorId,
		objectId: row.entityId,
		decision,
		askedAt: row.createdAt ?? undefined,
	}
}

/**
 * What the card offered and what came of it, as labels only: no summary, ask text or thread text.
 * chosen is empty for a typed reply. followed_recommendation is yes or no for a chosen option and
 * typed for a typed reply, and is left out when the card named no recommended option. Pass null
 * when the card ended with no answer at all: chosen is empty and followed_recommendation is left out.
 */
export function cardTrail(
	card: DecisionCard,
	chosen: string | null,
): {
	asked_by: string
	card_object_id: string
	options_offered: string
	recommended_option: string
	chosen_option: string
	followed_recommendation?: 'yes' | 'no' | 'typed'
} {
	const recommended = card.decision.options.find((option) => option.recommended)?.label ?? ''
	const followed =
		chosen === null
			? undefined
			: !chosen
				? ('typed' as const)
				: recommended
					? chosen === recommended
						? ('yes' as const)
						: ('no' as const)
					: undefined
	return {
		asked_by: card.actorId,
		card_object_id: card.objectId,
		options_offered: JSON.stringify(card.decision.options.map((option) => option.label)),
		recommended_option: recommended,
		chosen_option: chosen ?? '',
		...(followed ? { followed_recommendation: followed } : {}),
	}
}

/** Whether the reply is the exact label of one of the card's options (a tap) or typed text. */
export function answerOf(
	decision: Pick<CommentDecision, 'options'>,
	content: string,
): { via: 'tap' | 'typed'; text: string; chosen: string } {
	const text = content.trim()
	const tapped = decision.options.find((option) => option.label.trim() === text)
	return {
		via: tapped ? 'tap' : 'typed',
		text: text.slice(0, ANSWER_MAX),
		chosen: tapped ? tapped.label : '',
	}
}

export interface RecordCardDecisionParams {
	workspaceId: string
	card: DecisionCard
	/** How the card was answered. Null (with a reason) when it ended with no answer. */
	via: AnsweredVia | null
	/** Why no offered option was picked. Set only when via is null. */
	reason?: NoAnswerReason
	/** The option label tapped or the text typed. For a default, the default option's label. */
	answer: string
	/** The label of the option chosen. Empty for a typed reply. */
	chosen: string
	/** The person who answered, or the asking agent when the default was carried out. */
	deciderId: string
	deciderType: 'human' | 'agent'
}

const ALLOWED_BY: Record<AnsweredVia, string> = {
	tap: 'A person tapped an option on the card',
	typed: 'A person answered the card in their own words',
	default: 'The card ran out with no answer and its default was carried out',
}

const NO_ANSWER_ALLOWED_BY: Record<NoAnswerReason, string> = {
	dismissed: 'A person dismissed the card without answering',
	withdrawn: 'The card was withdrawn with no answer',
	lapsed: 'The card ran out with no answer',
}

/**
 * Writes the record for an answered card, once. Returns the new record's id, or null when the card
 * already has one. Never throws: a failed record is logged and the answer itself stands.
 */
export async function recordCardDecision(
	db: Database,
	params: RecordCardDecisionParams,
): Promise<string | null> {
	try {
		const created = await db.transaction(async (tx) => {
			// One writer per card at a time, so two answers or two instances cannot both insert.
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtext(${`decision-record:${params.workspaceId}:${params.card.id}`}))`,
			)
			const [existing] = await tx
				.select({ id: objects.id })
				.from(objects)
				.where(
					and(
						eq(objects.workspaceId, params.workspaceId),
						eq(objects.type, DECISION_TYPE),
						sql`${objects.metadata}->>'card_id' = ${String(params.card.id)}`,
						// A card with no answer gets one such record, and only while it has none at all. An
						// answer is recorded even if the card was dismissed or lapsed before.
						...(params.reason ? [] : [sql`${objects.metadata}->>'reason' IS NULL`]),
					),
				)
				.limit(1)
			if (existing) return null
			return await insertRecord(tx, params)
		})
		if (!created) return null
		await trackDecisionCreated({
			workspaceId: params.workspaceId,
			actorId: params.deciderId,
			source: 'card_answer',
			via: params.via ?? undefined,
			deciderType: params.deciderType,
		})
		return created
	} catch (err) {
		logger.warn('Decision record not written for an answered card', {
			workspaceId: params.workspaceId,
			cardId: params.card.id,
			error: String(err),
		})
		return null
	}
}

async function insertRecord(tx: Transaction, params: RecordCardDecisionParams): Promise<string> {
	const { card } = params
	const source: DecisionSource = 'card_answer'
	const noAnswer = params.via === null ? params.reason : undefined
	const [record] = await tx
		.insert(objects)
		.values({
			workspaceId: params.workspaceId,
			type: DECISION_TYPE,
			title: card.decision.title,
			status: 'decided',
			metadata: {
				source,
				...(params.via ? { answered_via: params.via } : {}),
				...(noAnswer
					? { reason: noAnswer, ...(card.askedAt ? { asked_at: card.askedAt.toISOString() } : {}) }
					: {}),
				card_id: String(card.id),
				what: `${card.decision.title}: ${params.answer}`.slice(0, ANSWER_MAX * 2),
				decider: params.deciderId,
				allowed_by: params.via
					? ALLOWED_BY[params.via]
					: NO_ANSWER_ALLOWED_BY[noAnswer ?? 'lapsed'],
				...cardTrail(card, noAnswer ? null : params.chosen),
			},
			driver: params.deciderId,
			createdBy: params.deciderId,
		})
		.returning({ id: objects.id })
	if (!record) throw new Error('Decision record insert returned no row')
	await recordEvent(tx, {
		workspaceId: params.workspaceId,
		actorId: params.deciderId,
		action: 'created',
		entityType: DECISION_TYPE,
		entityId: record.id,
		data: {
			source,
			card_id: String(card.id),
			...(params.via ? { answered_via: params.via } : {}),
			...(noAnswer ? { reason: noAnswer } : {}),
		},
	})
	return record.id
}

/**
 * Called after a person's reply is saved. Writes the record when the reply answers a decision
 * card. Does nothing for an agent's reply (an agent answers no card), a reply with no thread, or a
 * thread with no decision card.
 */
export async function recordDecisionForReply(
	db: Database,
	params: {
		workspaceId: string
		entityId: string
		threadRootEventId: number | undefined
		replyEventId: number
		content: string
		actorId: string
		actorType: 'human' | 'agent'
	},
): Promise<string | null> {
	if (params.actorType !== 'human' || params.threadRootEventId === undefined) return null
	const card = await findAnsweredCard(db, {
		workspaceId: params.workspaceId,
		entityId: params.entityId,
		threadRootEventId: params.threadRootEventId,
		replyEventId: params.replyEventId,
	})
	if (!card) return null
	const answer = answerOf(card.decision, params.content)
	return await recordCardDecision(db, {
		workspaceId: params.workspaceId,
		card,
		via: answer.via,
		answer: answer.text,
		chosen: answer.chosen,
		deciderId: params.actorId,
		deciderType: 'human',
	})
}

/** Called when a card's default on silence is carried out. The asking agent is the decider. */
export async function recordDecisionForDefault(
	db: Database,
	params: { workspaceId: string; card: DecisionCard },
): Promise<string | null> {
	const chosen = findDefaultOnSilenceOption(params.card.decision)
	if (!chosen) return null
	return await recordCardDecision(db, {
		workspaceId: params.workspaceId,
		card: params.card,
		via: 'default',
		answer: chosen.label,
		chosen: chosen.label,
		deciderId: params.card.actorId,
		deciderType: 'agent',
	})
}

/**
 * Writes the record for a card that ended with no offered option picked, once (see the header).
 * The decider is the person or agent who ended it; for a lapse, the asking agent. Does nothing when
 * the card has any record already, or is not a real decision card.
 */
export async function recordCardWithNoAnswer(
	db: Database,
	params: {
		workspaceId: string
		commentId: number
		reason: NoAnswerReason
		deciderId: string
		deciderType: 'human' | 'agent'
		/** The card, when the caller already has it. */
		card?: DecisionCard
	},
): Promise<string | null> {
	try {
		const card =
			params.card ??
			(await loadDecisionCard(db, { workspaceId: params.workspaceId, commentId: params.commentId }))
		if (!card) return null
		return await recordCardDecision(db, {
			workspaceId: params.workspaceId,
			card,
			via: null,
			reason: params.reason,
			answer: `no answer (${params.reason})`,
			chosen: '',
			deciderId: params.deciderId,
			deciderType: params.deciderType,
		})
	} catch (err) {
		logger.warn('Decision record not written for a card with no answer', {
			workspaceId: params.workspaceId,
			cardId: params.commentId,
			error: String(err),
		})
		return null
	}
}

/**
 * An agent that creates a decision record writes about its own call, so the record is always
 * marked agent_reported. It cannot claim card_answer or protokol, and it cannot pose as a person's
 * answer. Returns the metadata to save.
 */
export function ensureAgentReportedSource(
	metadata: Record<string, unknown> | undefined,
): Record<string, unknown> {
	return { ...(metadata ?? {}), source: 'agent_reported' satisfies DecisionSource }
}

/**
 * The record exists. Counts only: the ids, the source and who decided. Never the card text, the
 * option, the answer or any name.
 */
export async function trackDecisionCreated(p: {
	workspaceId: string
	actorId: string
	source: DecisionSource
	via?: AnsweredVia
	deciderType: 'human' | 'agent'
}): Promise<void> {
	try {
		await capturePosthogEvent('decision_created', p.actorId, {
			workspace_id: p.workspaceId,
			source: p.source,
			answered_via: p.via ?? null,
			decider_type: p.deciderType,
		})
	} catch (err) {
		logger.warn('Failed to emit decision_created', { error: String(err) })
	}
}
