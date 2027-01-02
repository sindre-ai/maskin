import type { Database } from '@maskin/db'
import { events } from '@maskin/db/schema'
import {
	CORRECTION_PROPOSAL_THRESHOLD,
	CORRECTION_SESSION_LINES_MAX,
	CORRECTION_WINDOW_DAYS,
	type CorrectionHow,
	type CorrectionReason,
	GATE_DECISION_ACTION,
	GATE_FOLLOW_UP_ACTION,
	LESSON_PROPOSAL_ACTION,
	type LessonDestination,
} from '@maskin/shared'
import { and, desc, eq, gte, sql } from 'drizzle-orm'
import { postComment } from '../comments'
import { recordEventReturning } from '../events/record-event'
import { logger } from '../logger'
import { recordGateFollowUp } from './record'

/**
 * Correction memory (spec section 7). A correction is not a new store: it is the decision record
 * of the action with an overridden follow-up on it, and the one reason the person gave at the tap.
 * Three corrections on one capability and object type inside 14 days (ASSUMED) make one proposal
 * card, and the agent reads the recent ones in the first lines of its next session.
 *
 * Nothing here holds message text: a reason is a code, a capability is a row kind, an object type
 * is the type name.
 */

/** The buttons of the proposal card. A person's tap is a reply whose text is exactly one label. */
export const LESSON_OPTION_LABELS: Record<LessonDestination, string> = {
	grant: 'Lower its grant',
	knowledge: 'Save as knowledge',
	skill: 'Add to its skill',
}

const CAPABILITY_NAME = /^[a-z0-9][a-z0-9_.:-]{0,63}$/i
const OBJECT_TYPE_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/i

const HOW_WORDS: Record<CorrectionHow, string> = {
	cancelled: 'cancelled',
	undone: 'undone after it went out',
	edited: 'edited after it went out',
	put_back: 'put back',
}

const REASON_WORDS: Record<CorrectionReason, string> = {
	wrong: 'wrong content',
	changed_mind: 'changed mind',
}

export interface RecordOverrideParams {
	workspaceId: string
	/** The person who tapped or edited. */
	personId: string
	/** The agent whose action was overridden. */
	agentId: string
	/** The object the action was about (the draft). The decision record is filed under it. */
	objectId: string
	objectType: string
	/** The capability, which is the row kind of the action. */
	capability: string
	how: CorrectionHow
	reason?: CorrectionReason | null
}

/**
 * The decision record of an action: the newest one the agent wrote about this object, preferring
 * the one for the same kind. Null when the action left no record (it predates records).
 */
export async function findDecisionEventId(
	db: Database,
	p: { workspaceId: string; agentId: string; objectId: string; capability: string },
): Promise<number | null> {
	const [row] = await db
		.select({ id: events.id })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, p.workspaceId),
				eq(events.action, GATE_DECISION_ACTION),
				eq(events.entityType, 'object'),
				eq(events.entityId, p.objectId),
				eq(events.actorId, p.agentId),
			),
		)
		.orderBy(sql`(${events.data}->'description'->>'kind' = ${p.capability}) desc`, desc(events.id))
		.limit(1)
	return row ? Number(row.id) : null
}

/**
 * Stores the person's override on the decision record, once per decision and way, and proposes a
 * lesson when this is the third correction. Returns the follow-up's event id, or null when there
 * is no decision record to hang it on or the same override is already stored.
 */
export async function recordOverride(
	db: Database,
	p: RecordOverrideParams,
): Promise<{ eventId: number } | null> {
	const decisionEventId = await findDecisionEventId(db, p)
	if (decisionEventId === null) return null

	const [already] = await db
		.select({ id: events.id })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, p.workspaceId),
				eq(events.action, GATE_FOLLOW_UP_ACTION),
				sql`${events.data}->>'kind' = 'overridden'`,
				sql`${events.data}->>'causeEventId' = ${String(decisionEventId)}`,
				sql`${events.data}->'payload'->>'how' = ${p.how}`,
			),
		)
		.limit(1)
	if (already) return null

	const stored = await recordGateFollowUp(db, {
		workspaceId: p.workspaceId,
		actorId: p.personId,
		decisionEventId,
		payload: {
			kind: 'overridden',
			outcome: 'overridden',
			how: p.how,
			reason: p.reason ?? null,
			agentId: p.agentId,
			capability: p.capability,
			objectType: p.objectType,
		},
	})
	if (!stored) return null
	// A put back says the system's drop was wrong, not the agent, so it never counts toward a lesson.
	if (p.how !== 'put_back') {
		await maybeProposeLesson(db, {
			workspaceId: p.workspaceId,
			personId: p.personId,
			agentId: p.agentId,
			capability: p.capability,
			objectType: p.objectType,
			objectId: p.objectId,
		})
	}
	return stored
}

/** recordOverride for a caller that must never fail because the memory could not be written. */
export async function recordOverrideSafely(db: Database, p: RecordOverrideParams): Promise<void> {
	try {
		await recordOverride(db, p)
	} catch (err) {
		logger.warn('Could not store a correction on the decision record', {
			workspaceId: p.workspaceId,
			agentId: p.agentId,
			how: p.how,
			error: err instanceof Error ? err.name : 'unknown',
		})
	}
}

interface CorrectionRow {
	eventId: number
	decisionEventId: number
	how: CorrectionHow
	reason: CorrectionReason | null
	capability: string
	objectType: string
	at: Date
}

interface OverriddenPayload {
	how: CorrectionHow
	reason: CorrectionReason | null
	capability: string
	objectType: string
}

function toCorrectionRow(row: {
	id: number | string
	createdAt: Date | null
	data: unknown
}): CorrectionRow | null {
	const data = row.data as { causeEventId?: number; payload?: Partial<OverriddenPayload> } | null
	const payload = data?.payload
	if (!payload?.how || !payload.capability || !payload.objectType) return null
	return {
		eventId: Number(row.id),
		decisionEventId: Number(data?.causeEventId ?? 0),
		how: payload.how,
		reason: payload.reason ?? null,
		capability: payload.capability,
		objectType: payload.objectType,
		at: row.createdAt ?? new Date(0),
	}
}

/** The corrections of one agent inside the window, newest first. A put back is not one. */
export async function loadCorrections(
	db: Database,
	p: { workspaceId: string; agentId: string; capability?: string; objectType?: string },
	limit = 100,
): Promise<CorrectionRow[]> {
	const rows = await db
		.select({ id: events.id, createdAt: events.createdAt, data: events.data })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, p.workspaceId),
				eq(events.action, GATE_FOLLOW_UP_ACTION),
				sql`${events.data}->>'kind' = 'overridden'`,
				sql`${events.data}->'payload'->>'agentId' = ${p.agentId}`,
				sql`${events.data}->'payload'->>'how' <> 'put_back'`,
				...(p.capability ? [sql`${events.data}->'payload'->>'capability' = ${p.capability}`] : []),
				...(p.objectType ? [sql`${events.data}->'payload'->>'objectType' = ${p.objectType}`] : []),
				gte(events.createdAt, sql`now() - make_interval(days => ${CORRECTION_WINDOW_DAYS})`),
			),
		)
		.orderBy(desc(events.id))
		.limit(limit)
	return rows.flatMap((r) => {
		const row = toCorrectionRow(r)
		return row ? [row] : []
	})
}

export interface LessonCause {
	agentId: string
	capability: string
	objectType: string
	/** The anchor: the object the newest correction was made on. The card is filed under it. */
	objectId: string
	/** The decision records the corrections sit on. The destinations store these as their cause. */
	decisionEventIds: number[]
	correctionEventIds: number[]
	hows: CorrectionHow[]
	reasons: CorrectionReason[]
}

/**
 * When this is the third correction on the capability and object type inside the window, and no
 * proposal for the same pair was made inside the window, writes one proposal and posts its card to
 * the person who made the correction. Serialised per agent, capability and object type, so two
 * taps at once make one card.
 */
export async function maybeProposeLesson(
	db: Database,
	p: {
		workspaceId: string
		personId: string
		agentId: string
		capability: string
		objectType: string
		objectId: string
	},
): Promise<{ proposalEventId: number; cardEventId: number } | null> {
	return db.transaction(async (tx) => {
		const txDb = tx as unknown as Database
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${`lesson:${p.agentId}:${p.capability}:${p.objectType}`}))`,
		)
		const corrections = await loadCorrections(txDb, p)
		if (corrections.length < CORRECTION_PROPOSAL_THRESHOLD) return null
		// Three distinct actions, not three taps on one.
		const decisionIds = [...new Set(corrections.map((c) => c.decisionEventId))]
		if (decisionIds.length < CORRECTION_PROPOSAL_THRESHOLD) return null

		const [open] = await tx
			.select({ id: events.id })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, p.workspaceId),
					eq(events.action, LESSON_PROPOSAL_ACTION),
					sql`${events.data}->>'agentId' = ${p.agentId}`,
					sql`${events.data}->>'capability' = ${p.capability}`,
					sql`${events.data}->>'objectType' = ${p.objectType}`,
					gte(events.createdAt, sql`now() - make_interval(days => ${CORRECTION_WINDOW_DAYS})`),
				),
			)
			.limit(1)
		if (open) return null

		const cause: LessonCause = {
			agentId: p.agentId,
			capability: p.capability,
			objectType: p.objectType,
			objectId: p.objectId,
			decisionEventIds: decisionIds,
			correctionEventIds: corrections.map((c) => c.eventId),
			hows: [...new Set(corrections.map((c) => c.how))],
			reasons: [...new Set(corrections.flatMap((c) => (c.reason ? [c.reason] : [])))],
		}
		const count = decisionIds.length
		const { comment } = await postComment(tx, {
			workspaceId: p.workspaceId,
			actorId: p.agentId,
			entityId: p.objectId,
			content: `A person corrected ${p.capability} on ${p.objectType} items ${count} times in ${CORRECTION_WINDOW_DAYS} days.`,
			mentions: [p.personId],
			attention: 3,
			decision: {
				title: 'Turn these corrections into a lesson?',
				summary: `You corrected this agent ${count} times on ${p.capability} for ${p.objectType} items in ${CORRECTION_WINDOW_DAYS} days. Pick where the lesson should live. Nothing changes until you tap.`,
				options: [
					{
						label: LESSON_OPTION_LABELS.skill,
						recommended: true,
						consequences: [
							'One line goes into the lessons skill of this agent',
							'The agent reads it at the start of its next session',
							'A wrong line shapes its later work until someone removes it',
						],
					},
					{
						label: LESSON_OPTION_LABELS.grant,
						consequences: [
							'The rung of this agent for this capability goes down one step',
							'It applies on the very next try',
							'The agent may stop doing work you wanted done on its own',
						],
					},
					{
						label: LESSON_OPTION_LABELS.knowledge,
						consequences: [
							'A draft knowledge page lists the corrections',
							'The agent behaves as before',
							'Someone must read the page and file it',
						],
					},
				],
			},
		})
		const proposal = await recordEventReturning(tx, {
			workspaceId: p.workspaceId,
			actorId: p.agentId,
			action: LESSON_PROPOSAL_ACTION,
			entityType: 'object',
			entityId: p.objectId,
			data: { v: 1, ...cause, cardEventId: Number(comment.id) },
		})
		return { proposalEventId: Number(proposal.id), cardEventId: Number(comment.id) }
	})
}

/**
 * The lines an agent reads first in a session: its recent corrections, grouped, at most five. Pure.
 * Matched by capability: when the agent has grants, only the capabilities it holds a grant for; an
 * agent with none sees all its own. Only codes, capability names and type names get through, so no
 * text a person wrote can reach the prompt.
 */
export function buildCorrectionLines(
	corrections: readonly Pick<
		CorrectionRow,
		'how' | 'reason' | 'capability' | 'objectType' | 'at'
	>[],
	grantedCapabilities: ReadonlySet<string>,
): string {
	const groups = new Map<
		string,
		{
			capability: string
			objectType: string
			how: CorrectionHow
			reason: CorrectionReason | null
			n: number
			at: number
		}
	>()
	for (const c of corrections) {
		if (!CAPABILITY_NAME.test(c.capability) || !OBJECT_TYPE_NAME.test(c.objectType)) continue
		if (grantedCapabilities.size > 0 && !grantedCapabilities.has(c.capability)) continue
		const key = [c.capability, c.objectType, c.how, c.reason ?? ''].join('|')
		const group = groups.get(key)
		if (group) {
			group.n += 1
			group.at = Math.max(group.at, c.at.getTime())
		} else {
			groups.set(key, {
				capability: c.capability,
				objectType: c.objectType,
				how: c.how,
				reason: c.reason,
				n: 1,
				at: c.at.getTime(),
			})
		}
	}
	const top = [...groups.values()]
		.sort((a, b) => b.at - a.at || b.n - a.n)
		.slice(0, CORRECTION_SESSION_LINES_MAX)
	if (top.length === 0) return ''
	const lines = top.map((g) => {
		const reason = g.reason ? `, ${REASON_WORDS[g.reason]}` : ''
		return `- ${g.capability} on ${g.objectType}: ${g.n} ${g.n === 1 ? 'time' : 'times'} ${HOW_WORDS[g.how]}${reason}`
	})
	return [
		'## Recent corrections by a person',
		'',
		...lines,
		'',
		`These are from the last ${CORRECTION_WINDOW_DAYS} days. Do not repeat them.`,
		'',
		'',
	].join('\n')
}

/**
 * The corrections block for one agent at session start. Best effort, like the grants block: a
 * failed read leaves it out and the session starts as it did before.
 */
export async function loadCorrectionsBlock(
	db: Database,
	p: { workspaceId: string; agentId: string; grantedCapabilities: ReadonlySet<string> },
): Promise<string> {
	try {
		const corrections = await loadCorrections(db, p)
		return buildCorrectionLines(corrections, p.grantedCapabilities)
	} catch (err) {
		logger.warn('Could not load the recent corrections', {
			workspaceId: p.workspaceId,
			agentId: p.agentId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return ''
	}
}
