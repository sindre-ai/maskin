import { rungSentence } from '@mandat/api'
import type { Database } from '@maskin/db'
import { events, actors } from '@maskin/db/schema'
import type { AgentGrantAccess } from '@maskin/db/schema'
import type { CommentDecision } from '@maskin/shared'
import { and, eq, sql } from 'drizzle-orm'
import { postComment } from '../comments'
import { recordEvent } from '../events/record-event'
import { FLAGS, isFlagEnabledForWorkspace } from '../feature-flags'
import { logger } from '../logger'
import { anchorForSession, cardRecipient } from '../pilot-hold'

/**
 * The Access card (the access page design, For You cards). An agent that wants to use an
 * integration it may not use, in a session with no person chatting (a flow, a trigger), puts one
 * card on For You: Allow it, or Not now. The chat version of this ask stays where a person is
 * already talking to the agent.
 *
 * Allow it writes the agent's grant at the level asked, as the person who tapped, in the same
 * transaction as their answer. A card that Maskin did not post (access_card_posted) moves nothing.
 */

export const ACCESS_CARD_POSTED_ACTION = 'access_card_posted'
export const ACCESS_CARD_ANSWERED_ACTION = 'access_card_answered'
export const ALLOW_LABEL = 'Allow it'
export const NOT_NOW_LABEL = 'Not now'

/** What a level means as a rung, for the sentence the card shows. */
const RUNG_OF_ASK: Record<'read' | 'draft' | 'read_write', 'read' | 'ask' | 'do'> = {
	read: 'read',
	draft: 'ask',
	read_write: 'do',
}

export function buildAccessCard(input: {
	agentName: string
	thing: string
	level: 'read' | 'draft' | 'read_write'
	reason?: string | null
}): { content: string; decision: CommentDecision } {
	const sentence = rungSentence({
		agent: input.agentName,
		verb: `use ${input.thing}`,
		kindLabel: input.thing,
		rung: RUNG_OF_ASK[input.level],
	})
	const why = input.reason ? ` Why: ${input.reason}` : ''
	return {
		content: `${input.agentName} wants to use ${input.thing}.${why}\n\n${sentence}`,
		decision: {
			title: `Let ${input.agentName} use ${input.thing}?`,
			summary: `${input.agentName} asked for ${input.thing} and has no access to it yet.`,
			options: [
				{
					label: ALLOW_LABEL,
					recommended: true,
					consequences: [sentence, 'You can change this on the access page'],
				},
				{
					label: NOT_NOW_LABEL,
					consequences: ['Nothing changes', 'The agent carries on without it'],
				},
			],
			no_draft_needed: true,
		},
	}
}

/** The people who would see the card: owners and admins who have the access page. */
export async function accessCardPeople(db: Database, workspaceId: string): Promise<string[]> {
	const people = await cardRecipient(db, workspaceId, { driver: null })
	return people.filter((id) =>
		isFlagEnabledForWorkspace(workspaceId, FLAGS.ACCESS_PAGE, { actorId: id }),
	)
}

/**
 * Posts one Access card for a session with no chat. Returns false when it could not (no session
 * anchor, nobody to show it to), so the caller keeps its plain-text fallback. One card per agent
 * and integration at a time: asking again while the first card is open posts nothing new.
 */
export async function postAccessCard(
	db: Database,
	input: {
		workspaceId: string
		agentId: string
		sessionId: string
		integrationId: string
		thing: string
		level: 'read' | 'draft' | 'read_write'
		reason?: string | null
	},
): Promise<boolean> {
	try {
		const people = await accessCardPeople(db, input.workspaceId)
		if (people.length === 0) return false
		const anchor = await anchorForSession(db, {
			workspaceId: input.workspaceId,
			agentId: input.agentId,
			sessionId: input.sessionId,
			tool: `access to ${input.thing}`,
			args: {},
			anchor: {
				title: `Access to ${input.thing}`.slice(0, 120),
				content:
					'An agent asked for access it does not have. The card for it is in the comments. Once a person answers, the agent carries on with it or without it.',
			},
		})
		if (!anchor) return false
		const [agent] = await db
			.select({ name: actors.name })
			.from(actors)
			.where(eq(actors.id, input.agentId))
			.limit(1)
		const card = buildAccessCard({
			agentName: agent?.name ?? 'An agent',
			thing: input.thing,
			level: input.level,
			reason: input.reason,
		})
		await db.transaction(async (tx) => {
			const txDb = tx as unknown as Database
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtext(${`access-card:${input.agentId}:${input.integrationId}`}))`,
			)
			// An open card for the same ask is enough: no second one, no pile.
			const earlier = await txDb
				.select({ cardEventId: sql<string>`${events.data}->>'card_event_id'` })
				.from(events)
				.where(
					and(
						eq(events.workspaceId, input.workspaceId),
						eq(events.action, ACCESS_CARD_POSTED_ACTION),
						eq(events.entityId, anchor),
						sql`${events.data}->>'integration_id' = ${input.integrationId}`,
						sql`${events.data}->>'agent_id' = ${input.agentId}`,
					),
				)
			const answered = await txDb
				.select({ cardEventId: sql<string>`${events.data}->>'card_event_id'` })
				.from(events)
				.where(
					and(
						eq(events.workspaceId, input.workspaceId),
						eq(events.action, ACCESS_CARD_ANSWERED_ACTION),
						eq(events.entityId, anchor),
					),
				)
			const answeredIds = new Set(answered.map((row) => row.cardEventId))
			if (earlier.some((row) => !answeredIds.has(row.cardEventId))) return
			const posted = await postComment(txDb, {
				workspaceId: input.workspaceId,
				actorId: input.agentId,
				entityId: anchor,
				content: card.content,
				mentions: people,
				decision: card.decision,
				attention: 3,
				authorSessionId: input.sessionId,
			})
			await recordEvent(tx, {
				workspaceId: input.workspaceId,
				actorId: input.agentId,
				action: ACCESS_CARD_POSTED_ACTION,
				entityType: 'object',
				entityId: anchor,
				data: {
					card_event_id: String(posted.comment.id),
					integration_id: input.integrationId,
					agent_id: input.agentId,
					access: input.level,
				},
			})
		})
		return true
	} catch (err) {
		logger.warn('Could not post an access card', {
			workspaceId: input.workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return false
	}
}

export interface AccessCardTap {
	cardEventId: number
	entityId: string
	integrationId: string
	agentId: string
	access: AgentGrantAccess
	answer: 'allow' | 'not_now'
}

/** The answer a person's reply gives to an access card, if the reply is on one Maskin posted. */
export async function resolveAccessCardTap(
	db: Database,
	params: {
		workspaceId: string
		entityId: string
		parentEventId: number | undefined
		content: string
	},
): Promise<AccessCardTap | null> {
	if (params.parentEventId === undefined) return null
	const text = params.content.trim()
	const answer = text === ALLOW_LABEL ? 'allow' : text === NOT_NOW_LABEL ? 'not_now' : null
	if (!answer) return null
	const [card] = await db
		.select({ data: events.data })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, params.workspaceId),
				eq(events.action, ACCESS_CARD_POSTED_ACTION),
				eq(events.entityId, params.entityId),
				sql`${events.data}->>'card_event_id' = ${String(params.parentEventId)}`,
			),
		)
		.limit(1)
	const data = card?.data as
		| { integration_id?: string; agent_id?: string; access?: AgentGrantAccess }
		| null
		| undefined
	if (!data?.integration_id || !data.agent_id || !data.access) return null
	return {
		cardEventId: params.parentEventId,
		entityId: params.entityId,
		integrationId: data.integration_id,
		agentId: data.agent_id,
		access: data.access,
		answer,
	}
}

/** Records the answer, in the same transaction as the person's reply. */
export async function recordAccessCardAnswer(
	tx: Parameters<typeof recordEvent>[0],
	params: { workspaceId: string; personId: string; tap: AccessCardTap },
): Promise<void> {
	await recordEvent(tx, {
		workspaceId: params.workspaceId,
		actorId: params.personId,
		action: ACCESS_CARD_ANSWERED_ACTION,
		entityType: 'object',
		entityId: params.tap.entityId,
		data: {
			card_event_id: String(params.tap.cardEventId),
			integration_id: params.tap.integrationId,
			agent_id: params.tap.agentId,
			answer: params.tap.answer,
		},
	})
}
