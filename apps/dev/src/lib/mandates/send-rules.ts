import type { Database } from '@maskin/db'
import { actors, objects, workspaceMembers } from '@maskin/db/schema'
import type { MandateAudience } from '@maskin/shared'
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm'
import { type CheckGateOutcome, checkGateOutcome, checkRefusalMessage } from '../check/results'
import { logger } from '../logger'
import type { SendCheckSubject } from '../send-gate'
import { type AudienceFacts, deriveAudience } from './audience'
import { decideAction } from './decide'
import { detectFloor } from './floors'
import { resolveInitiator } from './initiator'
import { recordGateDecision } from './record'
import { loadMandateRows } from './rows'
import { SEND_KIND_LABELS, type SendMode, isSendKind } from './send-kinds'
import type { ActionDescription, GateDecision, GroupLevel, MandateRowInput } from './types'

/**
 * The mandate rules for one send, in the send gate's own words (send_now, needs_approval, denied).
 *
 * The send gate (lib/send-gate.ts) answers from the agent's send setting. This adds the rows and
 * the hard floors on top, with the one decision function every gate and the replay share
 * (decide.ts). It only ever tightens: a caller takes the stricter of its own answer and this one
 * (see strictestSendDecision). It is asked only for a send that would go out with no person's yes
 * on the exact text, because a person's yes on the exact text satisfies every floor and every row.
 *
 * A Check then do row is the owner's standing approval, so it is satisfied by the checker's result
 * for exactly the text being sent, never by the row alone. The caller passes the object, content
 * hash and author of the draft it is about to send; no result for that text, a stale one, a fail,
 * an unknown or a check by the author holds the send for a person.
 *
 * The audience is computed from records, never from what the agent says, and anything the records
 * cannot show is first contact (audience.ts).
 */

export type SendDecisionWord = 'send_now' | 'needs_approval' | 'denied'

const STRICTNESS: Record<SendDecisionWord, number> = { send_now: 0, needs_approval: 1, denied: 2 }

/** The stricter of two send answers. A row or a floor can only tighten what the setting said. */
export function strictestSendDecision(a: SendDecisionWord, b: SendDecisionWord): SendDecisionWord {
	return STRICTNESS[a] >= STRICTNESS[b] ? a : b
}

/** The gate outcome in the send gate's words. check holds like ask until the check result is read. */
export function sendWordFor(outcome: GateDecision['outcome']): SendDecisionWord {
	if (outcome === 'allow') return 'send_now'
	if (outcome === 'refuse') return 'denied'
	return 'needs_approval'
}

/** The level of the send setting, as the decision reads it. Deny never reaches here. */
export function levelForMode(mode: SendMode): GroupLevel {
	if (mode === 'always_allow') return 'full'
	if (mode === 'ask_first') return 'draft'
	return 'read'
}

export interface SendRuleInput {
	agentId: string
	/** The send kind the rows are keyed on (email, agent_email, slack_message, ...). */
	kind: string
	mode: SendMode
	audience: MandateAudience
	/** The subject and text of what goes out. Empty or missing counts as unknown, which is price. */
	text: string | null
	/** true when the call carries a saved draft object, the only path a hold can work on. */
	viaDraft: boolean
	offerOrInvoiceLinked?: boolean
}

/**
 * The pure part: the description the gate computes and the decision on it. No clock, database or
 * setting is read, so this and the replay of a recorded decision cannot disagree.
 */
export function evaluateSendRules(
	input: SendRuleInput,
	rows: readonly MandateRowInput[],
	initiator: ActionDescription['initiator'],
): { description: ActionDescription; decision: GateDecision } {
	const floor = detectFloor({
		write: true,
		kind: input.kind,
		audience: input.audience,
		isSend: true,
		text: input.text,
		offerOrInvoiceLinked: input.offerOrInvoiceLinked,
	})
	const description: ActionDescription = {
		agentId: input.agentId,
		kind: input.kind,
		write: true,
		audience: input.audience,
		initiator,
		ownWork: false,
		floor,
		viaDraft: input.viaDraft,
		approvalPath: true,
	}
	return { description, decision: decideAction(description, rows, levelForMode(input.mode)) }
}

const lower = (value: string) => value.trim().toLowerCase()

/**
 * What the records say about the people an email goes to. Internal when every address belongs to a
 * member of this workspace. Known when every address is on a live contact in the workspace. Nothing
 * here can show that the person wrote inbound in the same thread, so existing_thread is never
 * produced from an email address alone: a caller that knows the thread passes it itself.
 */
export async function emailAudienceFacts(
	db: Database,
	workspaceId: string,
	addresses: readonly string[],
): Promise<AudienceFacts> {
	const wanted = [...new Set(addresses.map(lower).filter(Boolean))]
	if (wanted.length === 0) return {}

	const members = await db
		.select({ email: actors.email })
		.from(workspaceMembers)
		.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				eq(actors.type, 'human'),
				inArray(sql`lower(${actors.email})`, wanted),
			),
		)
	const memberEmails = new Set(members.map((m) => lower(m.email ?? '')))
	if (wanted.every((a) => memberEmails.has(a))) return { internal: true }

	const contacts = await db
		.select({ email: sql<string | null>`lower(${objects.metadata}->>'email')` })
		.from(objects)
		.where(
			and(
				eq(objects.workspaceId, workspaceId),
				eq(objects.type, 'contact'),
				notInArray(objects.status, ['archived']),
				inArray(sql`lower(${objects.metadata}->>'email')`, wanted),
			),
		)
	const known = new Set(contacts.map((c) => c.email))
	if (wanted.every((a) => memberEmails.has(a) || known.has(a))) return { knownInCrm: true }
	return {}
}

export interface SendRuleCall {
	workspaceId: string
	agentId: string
	sessionId?: string | null
	kind: string
	mode: SendMode
	facts: AudienceFacts
	text: string | null
	viaDraft: boolean
	objectId?: string | null
	offerOrInvoiceLinked?: boolean
	/**
	 * The exact text this send would release, when the call carries a saved draft object. A Check
	 * then do row is only satisfied by a passing result for this object, hash and author, so a row
	 * set to Check can never release a text no checker read.
	 */
	check?: SendCheckSubject
}

export interface SendRuleResult {
	decision: SendDecisionWord
	gate: GateDecision | null
	/** What the agent is told: one fixed wording naming the cause and who can change it. */
	message: string
}

const HELD_FOR_RULES =
	'Held for a person: the mandate rules for this send could not be read just now, so nothing was sent. Try again shortly.'

/**
 * With no rows at all it answers send_now, a neutral answer for a caller that keeps the stricter of
 * its own answer and this one. Reads the rows now, decides, writes the record of the decision and returns the answer in the
 * send gate's words. A failure to read the rules or to write the record holds the send: a rule
 * that cannot be read is not skipped.
 */
export async function decideSendByRules(db: Database, call: SendRuleCall): Promise<SendRuleResult> {
	try {
		const rows = await loadMandateRows(db, call.workspaceId)
		// A workspace with no rows has not turned the rules on: the send setting alone decides, which
		// is today's behaviour. The hard floors apply from the first row on. (ASSUMED, the CTO can
		// overrule: floors on every always-allow send of every workspace would tighten sends by
		// surprise.)
		if (rows.length === 0) return { decision: 'send_now', gate: null, message: '' }
		const initiator = await resolveInitiator(db, call.sessionId)
		const { description, decision } = evaluateSendRules(
			{
				agentId: call.agentId,
				kind: call.kind,
				mode: call.mode,
				audience: deriveAudience(call.facts),
				text: call.text,
				viaDraft: call.viaDraft,
				offerOrInvoiceLinked: call.offerOrInvoiceLinked,
			},
			rows,
			initiator,
		)
		// A Check then do row replaces a person's tap with the checker's result, so the row alone
		// releases nothing: the gate reads the result for exactly this object, hash and author. No
		// result, a stale one, a fail, an unknown or a check by the author holds the send for a person,
		// which is the stricter answer either way.
		let checkHold: Exclude<CheckGateOutcome, { ok: true }>['reason'] | null = null
		let checked: { result: 'passed' } | null = null
		if (decision.outcome === 'check') {
			if (!call.check) checkHold = 'no_result'
			else {
				const outcome = await checkGateOutcome(db, {
					workspaceId: call.workspaceId,
					...call.check,
				})
				if (outcome.ok) checked = { result: 'passed' }
				else checkHold = outcome.reason
			}
		}
		const kindLabel = isSendKind(call.kind) ? SEND_KIND_LABELS[call.kind] : 'this kind of send'
		const recorded = await recordGateDecision(db, {
			workspaceId: call.workspaceId,
			agentId: call.agentId,
			sessionId: call.sessionId ?? null,
			description,
			decision,
			kindLabel,
			objectId: call.objectId ?? null,
			check: checked,
		})
		if (checkHold) {
			return {
				decision: 'needs_approval',
				gate: decision,
				message: checkRefusalMessage(checkHold),
			}
		}
		return {
			// A check that passed releases the send: in the send gate's words a Check row is
			// needs_approval only while its result is missing or does not hold.
			decision: decision.outcome === 'check' ? 'send_now' : sendWordFor(decision.outcome),
			gate: decision,
			message: recorded.wording.text,
		}
	} catch (err) {
		logger.error('Could not apply the mandate rules to a send, holding it', {
			workspaceId: call.workspaceId,
			agentId: call.agentId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return { decision: 'needs_approval', gate: null, message: HELD_FOR_RULES }
	}
}
