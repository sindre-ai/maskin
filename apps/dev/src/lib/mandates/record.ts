import type { Database } from '@maskin/db'
import { events, actors, sessions } from '@maskin/db/schema'
import {
	type CheckResult,
	type CorrectionHow,
	type CorrectionReason,
	type DoneLevel,
	GATE_DECISION_ACTION,
	GATE_FOLLOW_UP_ACTION,
	type GateFollowUpKind,
	type GateOutcome,
	type MandateInitiator,
	type MandateTier,
	type ShadowVerdict,
} from '@maskin/shared'
import { and, desc, eq, gte, sql } from 'drizzle-orm'
import { recordEventReturning } from '../events/record-event'
import { logger } from '../logger'
import { resolveInitiator } from './initiator'
import type { ActionDescription, DecisionCause, DecisionInputs, GateDecision } from './types'
import { type DecisionWording, wordDecision } from './wording'

/**
 * One record per gate decision. No new store: the record is an event in the events table, written
 * once and never changed. What happens later (the outcome, the checker's shadow verdict, a row
 * dropping) is appended as a follow-up that points back at the decision. A correction is a new
 * decision record that names the old one.
 *
 * The record never holds message text, only the description the gate computed (kind, audience,
 * floor, flags) and the structured cause, so it is safe to keep and to show. It also keeps the
 * inputs the gate used, so the Replay never guesses.
 */

export const GATE_RECORD_VERSION = 1

/** One repeat of a decision that already has a record today. */
export const GATE_REPEAT_ACTION = 'gate_repeat'

/** How many times a decision has happened: the 1 it was written with, plus each repeat row. */
export async function countGateRepeats(
	db: Database,
	p: { workspaceId: string; decisionEventId: number },
): Promise<number> {
	const [row] = await db
		.select({ n: sql<string>`count(*)` })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, p.workspaceId),
				eq(events.action, GATE_REPEAT_ACTION),
				sql`${events.data}->>'decisionEventId' = ${String(p.decisionEventId)}`,
			),
		)
	return 1 + Number(row?.n ?? 0)
}

/** Where the run came from: the delegation chain, from the spawned and produced_by records. */
export interface DecisionDelegation {
	sessionId: string | null
	spawnedBySessionId: string | null
	conversationId: string | null
	triggerId: string | null
}

export interface DecisionCheck {
	result: CheckResult
	/** The source tag of the check (law, standard, policy, experience, process, source fact). */
	sourceTag?: string
}

/** What is stored in events.data for a decision. */
export interface GateDecisionData {
	v: typeof GATE_RECORD_VERSION
	description: ActionDescription
	inputs: DecisionInputs
	outcome: GateOutcome
	cause: DecisionCause
	/** The words the agent was given, so the page shows the cause the same way. */
	wording: DecisionWording
	/** The mandate row and the rule that applied (the policy version). */
	policy: { rowId: string | null; rule: DecisionCause['source']; tier: MandateTier | null }
	agentId: string
	model: { provider: string | null; model: string | null }
	delegation: DecisionDelegation
	/** The object the action is about (the draft, the card), when it has one. */
	objectId: string | null
	check: DecisionCheck | null
	/** A rehearsed case: captured, nothing sent. */
	rehearsed: boolean
	/** The step before this one: the event that started the run, or the decision it follows. */
	causeEventId: number | null
	/** Set when this record corrects an older decision record. */
	corrects: number | null
	/**
	 * Set on a record that repeats are counted on: the same agent, tool and cause in one day land on
	 * this one record, and each repeat is a small row under it (GATE_REPEAT_ACTION), not a new
	 * decision record (spec section 3).
	 */
	dedupe_key?: string
}

export interface RecordGateDecisionParams {
	workspaceId: string
	/** The agent the action belongs to. */
	agentId: string
	/** The session that made the call. Null for a call outside a session. */
	sessionId: string | null
	/**
	 * What the gate computed. Its initiator is checked against the server's own records and replaced
	 * if it differs: the initiator is never what the agent says.
	 */
	description: ActionDescription
	decision: GateDecision
	/** The plain name of the kind of action ("LinkedIn message"), for the wording. */
	kindLabel?: string
	/** The object the action is about. The record is filed under it, so the Why page finds it. */
	objectId?: string | null
	check?: DecisionCheck | null
	rehearsed?: boolean
	/** Default: the event that created the session. */
	causeEventId?: number | null
	corrects?: number | null
	/**
	 * Set by a refusing path. The same key on the same day is the same record: its repeats are rows under it
	 * and nothing new is written.
	 */
	dedupeKey?: string
}

export interface RecordedDecision {
	eventId: number
	/** The same words the record holds. Hand these to the agent, so both name one cause. */
	wording: DecisionWording
	initiator: MandateInitiator
}

/** Where the record is filed: the object, else the session, else the agent. */
function filingEntity(p: {
	objectId: string | null
	sessionId: string | null
	agentId: string
}): { entityType: string; entityId: string } {
	if (p.objectId) return { entityType: 'object', entityId: p.objectId }
	if (p.sessionId) return { entityType: 'session', entityId: p.sessionId }
	return { entityType: 'actor', entityId: p.agentId }
}

async function loadSessionFacts(
	db: Database,
	sessionId: string | null,
): Promise<{
	delegation: DecisionDelegation
	model: string | null
	startedEventId: number | null
}> {
	const none = {
		delegation: { sessionId, spawnedBySessionId: null, conversationId: null, triggerId: null },
		model: null,
		startedEventId: null,
	}
	if (!sessionId) return none
	const [session] = await db
		.select({
			spawnedBySessionId: sessions.spawnedBySessionId,
			conversationId: sessions.conversationId,
			triggerId: sessions.triggerId,
			modelName: sessions.modelName,
		})
		.from(sessions)
		.where(eq(sessions.id, sessionId))
		.limit(1)
	if (!session) return none
	const [started] = await db
		.select({ id: events.id })
		.from(events)
		.where(
			and(
				eq(events.entityType, 'session'),
				eq(events.entityId, sessionId),
				eq(events.action, 'session_created'),
			),
		)
		.orderBy(desc(events.id))
		.limit(1)
	return {
		delegation: {
			sessionId,
			spawnedBySessionId: session.spawnedBySessionId,
			conversationId: session.conversationId,
			triggerId: session.triggerId,
		},
		model: session.modelName,
		startedEventId: started?.id ?? null,
	}
}

/**
 * Writes the record of one gate decision, and returns the wording to hand the agent. Throws when
 * the write fails: a decision without a record is a gap the caller must see, and the gate decides
 * what to do about it.
 */
export async function recordGateDecision(
	db: Database,
	p: RecordGateDecisionParams,
): Promise<RecordedDecision> {
	const key = p.dedupeKey
	if (!key) return insertGateDecision(db, p)
	return db.transaction(async (tx) => {
		const txDb = tx as unknown as Database
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`gate-record:${key}`}))`)
		const since = new Date(
			Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()),
		)
		const [existing] = await tx
			.select({ id: events.id, entityType: events.entityType, entityId: events.entityId })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, p.workspaceId),
					eq(events.action, GATE_DECISION_ACTION),
					eq(events.actorId, p.agentId),
					sql`${events.data}->>'dedupe_key' = ${key}`,
					gte(events.createdAt, since),
				),
			)
			.orderBy(desc(events.id))
			.limit(1)
		if (existing) {
			// History is append-only (migration 0207), so a repeat is its own row under the decision
			// and the decision keeps one record. Repeats of a decision are the 1 it was written with
			// plus these rows (countGateRepeats).
			await recordEventReturning(txDb, {
				workspaceId: p.workspaceId,
				actorId: p.agentId,
				action: GATE_REPEAT_ACTION,
				entityType: existing.entityType,
				entityId: existing.entityId,
				data: { decisionEventId: existing.id, dedupe_key: key },
			})
			return {
				eventId: existing.id,
				wording: wordDecision(p.decision, p.kindLabel),
				initiator: await resolveInitiator(txDb, p.sessionId),
			}
		}
		return insertGateDecision(txDb, p)
	})
}

async function insertGateDecision(
	db: Database,
	p: RecordGateDecisionParams,
): Promise<RecordedDecision> {
	const initiator = await resolveInitiator(db, p.sessionId)
	let { description, decision } = p
	if (description.initiator !== initiator) {
		// The gate must read the initiator with resolveInitiator. If it passed something else, the
		// record keeps the server's value, and says so in the log.
		logger.warn('gate decision initiator differs from the server records', {
			workspaceId: p.workspaceId,
			sessionId: p.sessionId,
			passed: description.initiator,
			recorded: initiator,
		})
		description = { ...description, initiator }
		decision = { ...decision, inputs: { ...decision.inputs, initiator } }
	}

	const facts = await loadSessionFacts(db, p.sessionId)
	const [agent] = await db
		.select({ llmProvider: actors.llmProvider })
		.from(actors)
		.where(eq(actors.id, p.agentId))
		.limit(1)

	const wording = wordDecision(decision, p.kindLabel)
	const cause = decision.cause
	const tier = 'tier' in cause ? cause.tier : null
	const objectId = p.objectId ?? null
	const data: GateDecisionData = {
		v: GATE_RECORD_VERSION,
		description,
		inputs: decision.inputs,
		outcome: decision.outcome,
		cause,
		wording,
		policy: { rowId: decision.inputs.rowId, rule: cause.source, tier },
		agentId: p.agentId,
		model: { provider: agent?.llmProvider ?? null, model: facts.model },
		delegation: facts.delegation,
		objectId,
		check: p.check ?? null,
		rehearsed: p.rehearsed ?? false,
		causeEventId: p.causeEventId !== undefined ? p.causeEventId : facts.startedEventId,
		corrects: p.corrects ?? null,
		...(p.dedupeKey ? { dedupe_key: p.dedupeKey } : {}),
	}
	const { entityType, entityId } = filingEntity({
		objectId,
		sessionId: p.sessionId,
		agentId: p.agentId,
	})
	const row = await recordEventReturning(db, {
		workspaceId: p.workspaceId,
		actorId: p.agentId,
		action: GATE_DECISION_ACTION,
		entityType,
		entityId,
		data,
	})
	return { eventId: row.id, wording, initiator }
}

/** What each kind of follow-up carries. */
export type GateFollowUpPayload =
	| {
			kind: 'outcome'
			/** reply, bounce, cancel, edit_after_release, meeting_booked, sent, complaint, ... */
			outcome: string
			done: DoneLevel
			/** The tool's own reference (the send id, the calendar event id), when it gave one. */
			reference?: string
	  }
	| { kind: 'shadow'; verdict: ShadowVerdict }
	| { kind: 'row_dropped'; rowId: string; from: MandateTier; to: MandateTier; cause: string }
	| { kind: 'row_restored'; rowId: string; tier: MandateTier }
	| {
			kind: 'overridden'
			/** The decision's outcome after the tap. Always overridden. */
			outcome: 'overridden'
			how: CorrectionHow
			/** The one reason given at the tap, or null when the tap carries none (an edit). */
			reason: CorrectionReason | null
			/** The agent whose action was overridden. */
			agentId: string
			/** The capability (row kind) and object type the action was about. */
			capability: string
			objectType: string
	  }

export interface GateFollowUpData {
	v: typeof GATE_RECORD_VERSION
	kind: GateFollowUpKind
	/** The decision this follow-up is about. */
	causeEventId: number
	payload: GateFollowUpPayload
}

/**
 * Appends a follow-up to a decision. It is filed under the same object (or session) as the
 * decision, so one read of the chain sees both. Returns null when the decision is not found, in
 * this workspace, as a decision record.
 */
export async function recordGateFollowUp(
	db: Database,
	p: {
		workspaceId: string
		/** Who is writing: the system actor, the checker, or the person who tapped. */
		actorId: string
		decisionEventId: number
		payload: GateFollowUpPayload
	},
): Promise<{ eventId: number } | null> {
	const [decision] = await db
		.select({ entityType: events.entityType, entityId: events.entityId })
		.from(events)
		.where(
			and(
				eq(events.id, p.decisionEventId),
				eq(events.workspaceId, p.workspaceId),
				eq(events.action, GATE_DECISION_ACTION),
			),
		)
		.limit(1)
	if (!decision) return null
	const data: GateFollowUpData = {
		v: GATE_RECORD_VERSION,
		kind: p.payload.kind,
		causeEventId: p.decisionEventId,
		payload: p.payload,
	}
	const row = await recordEventReturning(db, {
		workspaceId: p.workspaceId,
		actorId: p.actorId,
		action: GATE_FOLLOW_UP_ACTION,
		entityType: decision.entityType,
		entityId: decision.entityId,
		data,
	})
	return { eventId: row.id }
}
