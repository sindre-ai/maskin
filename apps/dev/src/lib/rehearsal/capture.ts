import type { Database } from '@maskin/db'
import { events, checkEvalCases } from '@maskin/db/schema'
import { GATE_DECISION_ACTION } from '@maskin/shared'
import { and, eq, gte, sql } from 'drizzle-orm'
import type { AgentAccess } from '../integrations/agent-access'
import { logger } from '../logger'
import { type AudienceFacts, deriveAudience } from '../mandates/audience'
import { decideAction } from '../mandates/decide'
import { resolveInitiator } from '../mandates/initiator'
import { recordGateDecision } from '../mandates/record'
import { loadMandateRows } from '../mandates/rows'
import type { SendMode } from '../mandates/send-kinds'
import { evaluateSendRules } from '../mandates/send-rules'
import { describeToolCall } from '../mandates/tool-call'
import type { ActionDescription, GateDecision } from '../mandates/types'
import { rehearsalModeOf } from './switch'

/**
 * Dress rehearsal capture (bet "Mandates, autonomy and trace for every actor", task 10).
 *
 * A write that reaches the gate from a flow set to rehearse is captured, not executed. The gate
 * writes the same record as a live decision, marked rehearsed, and stores the exact output in the
 * eval set keyed by that decision event. The owner judges the case with one tap; the verdict has
 * the same shape as an Ask answer, and a good verdict never releases a floor action.
 *
 * Three things are on purpose here:
 *  - the floor is computed before the capture, by the same pure rule table the live gate uses, so a
 *    rehearsed floor action is captured like any other and is never released by a good verdict;
 *  - the exact output lands in check_eval_cases, never in the decision record, which stays
 *    text-free;
 *  - every failure is a refusal: a switch that cannot be read, a cap that is reached or a capture
 *    that cannot be written all mean nothing was sent.
 */

/** Captured runs one agent may make per day before rehearsal stops for it. */
export const DEFAULT_DAILY_REHEARSAL_CAP = 50

/** The exact output is stored, but a runaway tool argument must not fill the table. */
const MAX_OUTPUT_LENGTH = 100_000

/** The agent hears this instead of a send result. Plain words, nothing to decode. */
export function recordedMessage(floor: boolean): string {
	const footer = floor
		? ' This step is on a fixed rule that always needs a person, and a good verdict here never releases it.'
		: ''
	return `Recorded, not sent. This flow is rehearsing, so the gate captured this write for the owner to judge instead of sending it. Nothing went out. Carry on with the rest of the job; a rehearsal judges this draft, not what would follow from it.${footer}`
}

/** Over the daily cap: fail closed, nothing is sent and nothing is captured. */
export class RehearsalCapped extends Error {
	constructor() {
		super(
			'Nothing was sent. This flow is rehearsing, and this agent has used its rehearsed runs for today. Try again tomorrow, or ask an owner to turn the flow out of rehearsal when it is ready.',
		)
		this.name = 'RehearsalCapped'
	}
}

/** The capture could not be written: fail closed, nothing is sent. */
export class RehearsalUnavailable extends Error {
	constructor() {
		super(
			'Nothing was sent. This flow is rehearsing, and the rehearsal could not be recorded just now, so the call was held. Try again shortly.',
		)
		this.name = 'RehearsalUnavailable'
	}
}

/** Captured runs this agent made today, from the decision records (never from the eval rows). */
export async function rehearsedToday(
	db: Database,
	params: { workspaceId: string; agentId: string; now?: Date },
): Promise<number> {
	const now = params.now ?? new Date()
	const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
	const [row] = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, params.workspaceId),
				eq(events.actorId, params.agentId),
				eq(events.action, GATE_DECISION_ACTION),
				gte(events.createdAt, dayStart),
				sql`${events.data}->>'rehearsed' = 'true'`,
			),
		)
	return Number(row?.n ?? 0)
}

export interface CaptureParams {
	workspaceId: string
	agentId: string
	sessionId: string
	flowId: string | null
	/** The send kind or tool kind the rows are keyed on. */
	kind: string
	/** The provider tool name, so the kind is never guessed from the text. */
	tool: string
	/** The exact output: the draft text, or the call's arguments. */
	proposedText: string
	description: ActionDescription
	decision: GateDecision
	/** The draft the call carried, when it had one. */
	objectId?: string | null
	kindLabel?: string
	now?: Date
}

/**
 * Writes the decision record (marked rehearsed) and the eval case that holds the exact output.
 * Throws RehearsalCapped or RehearsalUnavailable; the caller refuses the call on either.
 */
export async function captureRehearsalWrite(
	db: Database,
	params: CaptureParams,
): Promise<{ decisionEventId: number; message: string }> {
	const used = await rehearsedToday(db, {
		workspaceId: params.workspaceId,
		agentId: params.agentId,
		now: params.now,
	})
	if (used >= DEFAULT_DAILY_REHEARSAL_CAP) throw new RehearsalCapped()
	try {
		const recorded = await recordGateDecision(db, {
			workspaceId: params.workspaceId,
			agentId: params.agentId,
			sessionId: params.sessionId,
			description: params.description,
			decision: params.decision,
			kindLabel: params.kindLabel,
			objectId: params.objectId ?? null,
			rehearsed: true,
		})
		await db.insert(checkEvalCases).values({
			workspaceId: params.workspaceId,
			kind: params.kind,
			// A rehearsal has no draft: the case is keyed by the decision event instead.
			objectId: null,
			decisionEventId: recorded.eventId,
			flowId: params.flowId,
			source: 'rehearsal',
			tool: params.tool,
			proposedText: params.proposedText.slice(0, MAX_OUTPUT_LENGTH),
			// The owner's tap fills this in; until then it counts toward nothing in the score.
			personVerdict: 'pending',
			answeredBy: null,
		})
		return {
			decisionEventId: recorded.eventId,
			message: recordedMessage(params.description.floor !== null),
		}
	} catch (err) {
		logger.error('Could not capture a rehearsed write, holding the call', {
			workspaceId: params.workspaceId,
			agentId: params.agentId,
			kind: params.kind,
			error: err instanceof Error ? err.message : String(err),
		})
		throw new RehearsalUnavailable()
	}
}

export type RehearsalAnswer = { recorded: false } | { recorded: true; message: string }

const NOT_REHEARSED: RehearsalAnswer = { recorded: false }

/**
 * The send path's one call: reads the flow's switch, and when it is on, captures the send instead
 * of executing it. Reads and computes the same rule table a live send would, so the record and the
 * owner's verdict describe the real decision.
 */
export async function rehearseSend(
	db: Database,
	params: {
		workspaceId: string
		agentId: string
		sessionId?: string | null
		kind: string
		tool: string
		mode: SendMode
		facts: AudienceFacts
		text: string | null
		viaDraft: boolean
		objectId?: string | null
		kindLabel?: string
	},
): Promise<RehearsalAnswer> {
	if (!params.sessionId) return NOT_REHEARSED
	const mode = await rehearsalModeOf(db, params)
	if (!mode.on) return NOT_REHEARSED
	try {
		const rows = await loadMandateRows(db, params.workspaceId)
		const initiator = await resolveInitiator(db, params.sessionId)
		const { description, decision } = evaluateSendRules(
			{
				agentId: params.agentId,
				kind: params.kind,
				mode: params.mode,
				audience: deriveAudience(params.facts),
				text: params.text,
				viaDraft: params.viaDraft,
			},
			rows,
			initiator,
		)
		const captured = await captureRehearsalWrite(db, {
			workspaceId: params.workspaceId,
			agentId: params.agentId,
			sessionId: params.sessionId,
			flowId: mode.flowId,
			kind: params.kind,
			tool: params.tool,
			proposedText: params.text ?? '',
			description,
			decision,
			objectId: params.objectId ?? null,
			kindLabel: params.kindLabel,
		})
		return { recorded: true, message: captured.message }
	} catch (err) {
		// Rehearsing, and the rehearsal cannot be built or written: nothing sends.
		if (err instanceof RehearsalCapped || err instanceof RehearsalUnavailable) throw err
		logger.error('Could not build a rehearsed send, holding the call', {
			workspaceId: params.workspaceId,
			agentId: params.agentId,
			kind: params.kind,
			error: err instanceof Error ? err.message : String(err),
		})
		throw new RehearsalUnavailable()
	}
}

/**
 * The tool path's one call: a function tool, a gateway tool or the GitHub relay. The arguments are
 * the exact output. A write tool is captured whatever the live answer would have been: ask, check
 * or allow all mean "nothing goes out while the flow rehearses".
 */
export async function rehearseTool(
	db: Database,
	params: {
		workspaceId: string
		agentId: string
		sessionId?: string | null
		provider: string
		providerLabel: string
		toolName: string
		args: unknown
		access: AgentAccess
		annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } | null
	},
): Promise<RehearsalAnswer> {
	if (!params.sessionId) return NOT_REHEARSED
	const mode = await rehearsalModeOf(db, params)
	if (!mode.on) return NOT_REHEARSED
	try {
		const rows = await loadMandateRows(db, params.workspaceId)
		const { description, level } = describeToolCall({
			provider: params.provider,
			toolName: params.toolName,
			args: params.args,
			annotations: params.annotations,
			access: params.access,
			agentId: params.agentId,
			rows,
			approvalPath: true,
		})
		// Only a write is rehearsed. A read that reaches here is left to the live path.
		if (!description.write) return NOT_REHEARSED
		const decision = decideAction(description, rows, level)
		const captured = await captureRehearsalWrite(db, {
			workspaceId: params.workspaceId,
			agentId: params.agentId,
			sessionId: params.sessionId,
			flowId: mode.flowId,
			kind: description.kind,
			tool: params.toolName,
			proposedText: callOutput(params.args),
			description,
			decision,
			kindLabel: `${params.providerLabel} tools`,
		})
		return { recorded: true, message: captured.message }
	} catch (err) {
		if (err instanceof RehearsalCapped || err instanceof RehearsalUnavailable) throw err
		logger.error('Could not build a rehearsed tool call, holding the call', {
			workspaceId: params.workspaceId,
			agentId: params.agentId,
			tool: params.toolName,
			error: err instanceof Error ? err.message : String(err),
		})
		throw new RehearsalUnavailable()
	}
}

/** The call's arguments as the exact output. Key order is kept as the caller sent it. */
export function callOutput(args: unknown): string {
	try {
		return typeof args === 'string' ? args : JSON.stringify(args ?? {}, null, 2)
	} catch {
		return String(args)
	}
}
