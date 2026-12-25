import type { Database } from '@maskin/db'
import { events, actors, objects, workspaceMembers } from '@maskin/db/schema'
import type { CommentDecision } from '@maskin/shared'
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm'
import { postComment } from '../comments'
import { logger } from '../logger'
import { applyObjectUpdate } from '../object-update'
import {
	DECISION_FIELD,
	DECISION_STATUS,
	DECISION_TYPE,
	LEDGER_ASKED_SOURCES,
	OUTCOMES,
	OUTCOME_LABELS,
	outcomeOfLabel,
} from './fields'

/** One tick asks at most this many records, oldest review date first; the rest wait for the next tick. */
const BATCH_LIMIT = 200

export interface ReviewCounts {
	asked: number
	skipped: number
	failed: number
}

type DecisionRow = typeof objects.$inferSelect

const metaOf = (row: Pick<DecisionRow, 'metadata'>): Record<string, unknown> =>
	(row.metadata as Record<string, unknown> | null) ?? {}

/** The day, YYYY-MM-DD in UTC, that a record's review date is compared to. */
export function reviewDay(now: Date): string {
	return now.toISOString().slice(0, 10)
}

/**
 * Records whose review date has come and that nobody has asked yet. A protokol record is never in
 * the list: Protokol asks the person in its own app and sends the answer back as an update. A
 * record already asked (status review_due) or checked is not in it either, so each record is
 * asked once. A record with no decider, a decider outside the workspace or no agent to post the
 * ask stays decided and is left out here, so it cannot take a place in the batch.
 */
export async function findDueDecisions(db: Database, now: Date): Promise<DecisionRow[]> {
	return db
		.select()
		.from(objects)
		.where(
			and(
				eq(objects.type, DECISION_TYPE),
				eq(objects.status, DECISION_STATUS.decided),
				sql`left(${objects.metadata}->>${DECISION_FIELD.reviewDate}, 10) <= ${reviewDay(now)}`,
				inArray(sql`${objects.metadata}->>${DECISION_FIELD.source}`, [...LEDGER_ASKED_SOURCES]),
				// Only records that can be asked, so ones that cannot never fill the batch and block
				// newer ones: the decider is a member of the workspace, and the workspace has an
				// agent other than the decider to post the ask. Columns are written out qualified:
				// Drizzle column objects render unqualified inside a correlated subquery.
				sql`exists (
					select 1 from workspace_members dm
					where dm.workspace_id = objects.workspace_id
					and dm.actor_id::text = objects.metadata->>${DECISION_FIELD.decider}
				)`,
				sql`exists (
					select 1 from workspace_members am
					inner join actors aa on aa.id = am.actor_id
					where am.workspace_id = objects.workspace_id
					and aa.type = 'agent'
					and aa.id::text <> objects.metadata->>${DECISION_FIELD.decider}
				)`,
			),
		)
		.orderBy(sql`${objects.metadata}->>${DECISION_FIELD.reviewDate}`, asc(objects.createdAt))
		.limit(BATCH_LIMIT)
}

/**
 * The agent that posts the ask: the oldest agent in the workspace other than the decider. A card
 * authored by the person it is for would not reach their For You, and a record has no author of
 * its own to borrow.
 */
async function pickAsker(
	db: Database,
	workspaceId: string,
	deciderId: string,
): Promise<string | null> {
	const [agent] = await db
		.select({ id: actors.id })
		.from(workspaceMembers)
		.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				eq(actors.type, 'agent'),
				ne(actors.id, deciderId),
			),
		)
		.orderBy(asc(workspaceMembers.joinedAt))
		.limit(1)
	return agent?.id ?? null
}

/** The For You card a person answers with one tap. It says nothing about the decision itself: the record is the object it sits on. */
export function reviewCard(): { content: string; decision: CommentDecision } {
	return {
		content: 'The review date of this decision has come.',
		decision: {
			title: 'Did this decision work?',
			summary: 'Your answer is saved on the decision record and the record is marked checked.',
			options: OUTCOMES.map((outcome) => ({
				label: OUTCOME_LABELS[outcome],
				consequences: [`The outcome is saved as ${outcome}`, 'The record is marked checked'],
			})),
			keep_on_status_change: true,
		},
	}
}

/** What an agent that decided is told: it answers by updating the record itself. */
export function agentReviewNote(): string {
	return `The review date of this decision has come. Did it work? Update this record: set outcome to one of ${OUTCOMES.join(', ')} and status to ${DECISION_STATUS.checked}.`
}

async function askOne(db: Database, record: DecisionRow): Promise<'asked' | 'skipped'> {
	const deciderId = metaOf(record)[DECISION_FIELD.decider]
	if (typeof deciderId !== 'string') return 'skipped'
	const [decider] = await db
		.select({ id: actors.id, type: actors.type })
		.from(workspaceMembers)
		.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
		.where(and(eq(workspaceMembers.workspaceId, record.workspaceId), eq(actors.id, deciderId)))
		.limit(1)
	if (!decider) return 'skipped'
	const askerId = await pickAsker(db, record.workspaceId, decider.id)
	if (!askerId) return 'skipped'

	return db.transaction(async (tx) => {
		// The claim and the ask are one transaction: a record is never marked asked without its ask.
		const claimed = await applyObjectUpdate(tx, {
			id: record.id,
			actorId: askerId,
			actorType: 'agent',
			body: { status: DECISION_STATUS.reviewDue },
			onlyIfStatus: DECISION_STATUS.decided,
		})
		if (!claimed.row) return 'skipped' as const
		const isAgent = decider.type === 'agent'
		const card = reviewCard()
		await postComment(tx, {
			workspaceId: record.workspaceId,
			actorId: askerId,
			entityId: record.id,
			content: isAgent ? agentReviewNote() : card.content,
			mentions: [decider.id],
			...(isAgent ? {} : { decision: card.decision, decisionReviewId: record.id }),
			attention: 3,
		})
		return 'asked' as const
	})
}

/** The daily review: asks the decider of every record whose review date has come. Never throws. */
export async function runDecisionReview(
	db: Database,
	now: Date = new Date(),
): Promise<ReviewCounts> {
	const counts: ReviewCounts = { asked: 0, skipped: 0, failed: 0 }
	let due: DecisionRow[]
	try {
		due = await findDueDecisions(db, now)
	} catch (err) {
		logger.error('Decision review could not list due records', { error: String(err) })
		return { ...counts, failed: 1 }
	}
	for (const record of due) {
		try {
			counts[(await askOne(db, record)) === 'asked' ? 'asked' : 'skipped']++
		} catch (err) {
			counts.failed++
			logger.error('Decision review could not ask', { objectId: record.id, error: String(err) })
		}
	}
	return counts
}

/**
 * A person's tap (or typed label) on a review card: writes the outcome on the record and marks it
 * checked. Only the decider's reply to a card the server drew for this record counts, and only
 * while the record is waiting on the answer, so a second tap or a stranger's reply changes nothing.
 * Best-effort: never throws, so the caller fires it without awaiting.
 */
export async function maybeRecordReviewAnswer(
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
		const outcome = outcomeOfLabel(p.content)
		if (!outcome) return
		const [card] = await db
			.select({ id: events.id })
			.from(events)
			.where(
				and(
					eq(events.id, p.parentEventId),
					eq(events.workspaceId, p.workspaceId),
					eq(events.entityId, p.objectId),
					eq(events.action, 'commented'),
					sql`${events.data}->>'decision_review_id' = ${p.objectId}`,
				),
			)
			.limit(1)
		if (!card) return
		const [record] = await db
			.select({ metadata: objects.metadata })
			.from(objects)
			.where(
				and(
					eq(objects.id, p.objectId),
					eq(objects.workspaceId, p.workspaceId),
					eq(objects.type, DECISION_TYPE),
				),
			)
			.limit(1)
		if (!record || metaOf(record)[DECISION_FIELD.decider] !== p.actorId) return
		await db.transaction((tx) =>
			applyObjectUpdate(tx, {
				id: p.objectId,
				actorId: p.actorId,
				body: { status: DECISION_STATUS.checked, metadata: { [DECISION_FIELD.outcome]: outcome } },
				onlyIfStatus: DECISION_STATUS.reviewDue,
			}),
		)
	} catch (err) {
		logger.warn('Failed to record a decision review answer', {
			objectId: p.objectId,
			error: String(err),
		})
	}
}
