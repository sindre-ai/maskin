import type { Database, Transaction } from '@maskin/db'
import { events, messages } from '@maskin/db/schema'
import { and, asc, count, eq, sql } from 'drizzle-orm'
import { logger } from '../logger'
import {
	type ChorePickId,
	SIGNUP_CHORE_QUESTION_DELIVERY_KIND,
	chorePickIdForLabel,
} from '../onboarding/chore-picks'
import { capturePosthogEvent } from './posthog'

/** The delivery kind stamped on the hidden briefing that opens a sign-up chat. */
export const SIGNUP_ONBOARDING_DELIVERY_KIND = 'signup_onboarding'

export const ONBOARDING_SECOND_MESSAGE_EVENT = 'onboarding_second_message'
export const ONBOARDING_RESEARCH_ANSWERED_EVENT = 'onboarding_research_answered'

/** The three answers on the research summary, by the label the person taps. */
export const RESEARCH_ANSWER_BY_LABEL = {
	'looks right': 'looks_right',
	'needs correction': 'needs_correction',
	'wrong entirely': 'wrong',
} as const

export type OnboardingResearchAnswer =
	(typeof RESEARCH_ANSWER_BY_LABEL)[keyof typeof RESEARCH_ANSWER_BY_LABEL]

/**
 * Records onboarding_second_message once per sign-up: when the person's second message
 * lands in their sign-up chat. The chat is told by the delivery marker on its hidden
 * briefing; the briefing itself is not a message the person wrote and is not counted.
 * Ids only, never message text. Best-effort: never throws, so callers fire it without awaiting.
 */
export async function maybeTrackOnboardingSecondMessage(
	db: Database,
	p: { workspaceId: string; conversationId: string; actorId: string },
): Promise<void> {
	try {
		const [briefing] = await db
			.select({ id: messages.id })
			.from(messages)
			.where(
				and(
					eq(messages.conversationId, p.conversationId),
					sql`${messages.metadata}->'delivery'->>'kind' = ${SIGNUP_ONBOARDING_DELIVERY_KIND}`,
				),
			)
			.limit(1)
		if (!briefing) return

		const [written] = await db
			.select({ value: count() })
			.from(messages)
			.where(
				and(
					eq(messages.conversationId, p.conversationId),
					eq(messages.actorId, p.actorId),
					eq(messages.kind, 'message'),
					sql`${messages.metadata}->>'hidden_from_chat' IS DISTINCT FROM 'true'`,
				),
			)
		if (written?.value !== 2) return

		await capturePosthogEvent(ONBOARDING_SECOND_MESSAGE_EVENT, p.actorId, {
			workspace_id: p.workspaceId,
			conversation_id: p.conversationId,
		})
	} catch (err) {
		logger.warn('Failed to emit onboarding_second_message', {
			conversationId: p.conversationId,
			error: String(err),
		})
	}
}

/**
 * Records onboarding_research_answered when the person taps one of the three answers on
 * the research summary: a reply to a decision card whose text is one of that card's option
 * labels. The card is the one the Chief of Staff posts on the Researcher's first-pass brief,
 * so it is told by carrying all three answers as options, not by which object it sits on.
 * One property, answer. Never message text.
 * Best-effort: never throws, so callers fire it without awaiting.
 */
export async function maybeTrackOnboardingResearchAnswered(
	db: Database,
	p: {
		workspaceId: string
		actorId: string
		objectId: string
		parentEventId: number
		content: string
	},
): Promise<void> {
	try {
		const answer = (RESEARCH_ANSWER_BY_LABEL as Record<string, OnboardingResearchAnswer>)[
			p.content.trim().toLowerCase()
		]
		if (!answer) return

		const [card] = await db
			.select({ data: events.data })
			.from(events)
			.where(
				and(
					eq(events.id, p.parentEventId),
					eq(events.workspaceId, p.workspaceId),
					eq(events.entityId, p.objectId),
					eq(events.action, 'commented'),
				),
			)
			.limit(1)
		const options = (card?.data as { decision?: { options?: Array<{ label?: unknown }> } } | null)
			?.decision?.options
		const labels = (options ?? []).map((o) => `${o.label}`.trim().toLowerCase())
		const isResearchCard = Object.keys(RESEARCH_ANSWER_BY_LABEL).every((l) => labels.includes(l))
		if (!isResearchCard) return

		await capturePosthogEvent(ONBOARDING_RESEARCH_ANSWERED_EVENT, p.actorId, {
			workspace_id: p.workspaceId,
			answer,
		})
	} catch (err) {
		logger.warn('Failed to emit onboarding_research_answered', {
			objectId: p.objectId,
			error: String(err),
		})
	}
}

export const ONBOARDING_CHORE_PICKED_EVENT = 'onboarding_chore_picked'
export const ONBOARDING_JOB_STARTED_EVENT = 'onboarding_job_started'
export const ONBOARDING_FIRST_RESULT_EVENT = 'onboarding_first_result'

/**
 * The line every first-job draft ends with, written by the Chief of Staff's script
 * (default-workspace-agents.ts, "Their first job"). Its presence in the Chief of Staff's own
 * message is how the server knows the first draft has landed.
 */
export const FIRST_JOB_DRAFT_LINE = 'Nothing has been sent to anyone, this is only a draft.'

interface AnsweredChoreCard {
	/** The agent whose message holds the card. */
	cardActorId: string
	pickId: ChorePickId
	/** When the person tapped, as an ISO time. */
	answeredAt: string
	/** The person who tapped: the distinct id of every onboarding event. */
	personId: string
}

/**
 * The sign-up chat's "Which job should your first digital employee take?" card, once it has been answered by a tap, or null
 * (no such card in this chat, not answered yet, or answered with a label that is not a pick).
 */
async function readAnsweredChoreCard(
	db: Database | Transaction,
	conversationId: string,
): Promise<AnsweredChoreCard | null> {
	const [card] = await db
		.select({ actorId: messages.actorId, metadata: messages.metadata })
		.from(messages)
		.where(
			and(
				eq(messages.conversationId, conversationId),
				sql`${messages.metadata}->'delivery'->>'kind' = ${SIGNUP_CHORE_QUESTION_DELIVERY_KIND}`,
			),
		)
		.orderBy(asc(messages.id))
		.limit(1)
	if (!card) return null
	const answered = (
		card.metadata as {
			question_answered?: {
				at?: string
				by_actor_id?: string
				answers?: Array<{ selected?: string[] }>
			}
		} | null
	)?.question_answered
	const label = answered?.answers?.[0]?.selected?.[0]
	const pickId = label ? chorePickIdForLabel(label) : null
	if (!answered?.at || !answered.by_actor_id || !pickId) return null
	return {
		cardActorId: card.actorId,
		pickId,
		answeredAt: answered.at,
		personId: answered.by_actor_id,
	}
}

/**
 * Records onboarding_chore_picked when the person taps a pick on the sign-up chat's
 * "Which job should your first digital employee take?" card. One property, pick_id, one of the five fixed ids. Never text:
 * a typed reply is not a pick and sends nothing. Best-effort: never throws, so callers fire
 * it without awaiting.
 */
export async function maybeTrackOnboardingChorePicked(p: {
	workspaceId: string
	actorId: string
	cardMetadata: unknown
	answers: Array<{ selected: string[] }>
}): Promise<void> {
	try {
		const kind = (p.cardMetadata as { delivery?: { kind?: string } } | null)?.delivery?.kind
		if (kind !== SIGNUP_CHORE_QUESTION_DELIVERY_KIND) return
		const label = p.answers[0]?.selected[0]
		const pickId = label ? chorePickIdForLabel(label) : null
		if (!pickId) return
		await capturePosthogEvent(ONBOARDING_CHORE_PICKED_EVENT, p.actorId, {
			workspace_id: p.workspaceId,
			pick_id: pickId,
		})
	} catch (err) {
		logger.warn('Failed to emit onboarding_chore_picked', { error: String(err) })
	}
}

/**
 * Records onboarding_job_started once per sign-up: when the person, who has tapped a pick,
 * sends the first message after the tap (the one thing the Chief of Staff asked them to type
 * or paste, so the first job has what it needs). Only a tapped pick counts. Property: pick_id.
 * Best-effort: never throws, so callers fire it without awaiting.
 */
export async function maybeTrackOnboardingJobStarted(
	db: Database,
	p: { workspaceId: string; conversationId: string; actorId: string },
): Promise<void> {
	try {
		const card = await readAnsweredChoreCard(db, p.conversationId)
		if (!card || card.personId !== p.actorId) return

		const [written] = await db
			.select({ value: count() })
			.from(messages)
			.where(
				and(
					eq(messages.conversationId, p.conversationId),
					eq(messages.actorId, p.actorId),
					eq(messages.kind, 'message'),
					sql`${messages.metadata}->>'hidden_from_chat' IS DISTINCT FROM 'true'`,
					sql`${messages.createdAt} > ${card.answeredAt}::timestamptz`,
				),
			)
		if (written?.value !== 1) return

		await capturePosthogEvent(ONBOARDING_JOB_STARTED_EVENT, p.actorId, {
			workspace_id: p.workspaceId,
			pick_id: card.pickId,
		})
	} catch (err) {
		logger.warn('Failed to emit onboarding_job_started', {
			conversationId: p.conversationId,
			error: String(err),
		})
	}
}

/**
 * Records onboarding_first_result once per sign-up: when the Chief of Staff, whose card the
 * person tapped, posts its first draft in the chat (the message ends with FIRST_JOB_DRAFT_LINE).
 * Properties: pick_id and seconds_since_pick. Counts and ids only, never the draft.
 * Best-effort: never throws.
 */
export async function maybeTrackOnboardingFirstResult(
	db: Database | Transaction,
	p: {
		workspaceId: string
		conversationId: string
		authorId: string
		content: string
	},
): Promise<void> {
	if (!p.content.includes(FIRST_JOB_DRAFT_LINE)) return
	try {
		const card = await readAnsweredChoreCard(db, p.conversationId)
		if (!card || card.cardActorId !== p.authorId) return

		// The line can come back in later drafts: only the first one is the first result.
		const [drafts] = await db
			.select({ value: count() })
			.from(messages)
			.where(
				and(
					eq(messages.conversationId, p.conversationId),
					eq(messages.actorId, p.authorId),
					sql`position(${FIRST_JOB_DRAFT_LINE} in ${messages.content}) > 0`,
				),
			)
		if (drafts?.value !== 1) return

		await capturePosthogEvent(ONBOARDING_FIRST_RESULT_EVENT, card.personId, {
			workspace_id: p.workspaceId,
			pick_id: card.pickId,
			seconds_since_pick: Math.max(
				0,
				Math.round((Date.now() - new Date(card.answeredAt).getTime()) / 1000),
			),
		})
	} catch (err) {
		logger.warn('Failed to emit onboarding_first_result', {
			conversationId: p.conversationId,
			error: String(err),
		})
	}
}
