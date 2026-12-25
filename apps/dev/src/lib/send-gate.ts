import type { ProtectionId } from '@mandat/api'
import type { Database } from '@maskin/db'
import type { CapabilityGrantRung } from '@maskin/db/schema'
import { events } from '@maskin/db/schema'
import { PILOT_REFUSAL } from '@maskin/shared'
import { and, desc, eq, sql } from 'drizzle-orm'
import { type CheckGateOutcome, checkGateOutcome } from './check/results'
import { recordEventReturning } from './events/record-event'
import { type AgentAccess, resolveEffectiveLevel } from './integrations/agent-access'
import { resolveCallerChat } from './integrations/chat-lift'
import { logger } from './logger'
import { countAllowedCall, protectionsFor, recordProtectionStop } from './mandates/resolver'
import { SEND_KINDS } from './mandates/send-kinds'
import { AUTO_SENT_ACTION } from './object-delivery'
import { isSessionInPilot } from './session-flow'

/**
 * What a send tool does with a call, decided by the agent's level for that tool and nothing else:
 * the level of the action group the tool is in (LinkedIn posts, Slack messages) if a person set
 * one, else the agent's level on the integration (Read and No access never get this far in a
 * tool, the access gate refuses them first):
 *
 *   send_now        Full: the agent's call goes out as given, with no draft, card or wait
 *   needs_approval  Draft: nothing goes out until a person approved the exact text of a draft
 *                   (card, edit then approve, or a yes in the chat)
 *   denied          Read or No access: nothing goes out, whatever the agent says
 *
 * The level is read now on every call (see resolveEffectiveLevel), so a change applies to the very
 * next send. It is the effective level: lifted by an Allow for this chat (to Draft where the
 * provider has Draft, so a chat never opens a direct send) and capped at Draft when the session
 * runs under a flow in pilot. A caller with no database handle cannot be resolved and is treated
 * as Draft, so a missing handle never widens what sends.
 */
export type SendDecision = 'send_now' | 'needs_approval' | 'denied'

/** What a level means for a send. Pure, so the gate and its tests share one table. */
export function decisionForLevel(level: AgentAccess | null): SendDecision {
	if (level === 'read_write') return 'send_now'
	if (level === 'draft') return 'needs_approval'
	return 'denied'
}

/** Who is sending and through which integration. The integration is the one the send tool belongs to. */
export interface SendParams {
	workspaceId: string
	agentId: string
	integrationId: string
	/**
	 * The send tool being called, by the name the provider lists it (a LinkedIn verb such as
	 * publish_post is fine). It picks the action group whose level decides the send.
	 */
	tool: string
	/** The calling session, so a flow in pilot can hold the send. Absent for a person chatting. */
	sessionId?: string | null
	/**
	 * The chat the call comes from, so an Allow for just this chat counts. Left out, it is read
	 * from the session; pass null to say there is none.
	 */
	conversationId?: string | null
}

async function conversationOf(db: Database, params: SendParams): Promise<string | null> {
	if (params.conversationId !== undefined) return params.conversationId
	const chat = await resolveCallerChat(db, params.sessionId, {
		workspaceId: params.workspaceId,
		actorId: params.agentId,
	})
	return chat?.conversationId ?? null
}

/**
 * The text a caller wants released without a person's tap, so the gate can ask whether a
 * checker read exactly this text. `authorActorId` is the draft's creator, read from the
 * object by the caller and never taken from the agent.
 */
export interface SendCheckSubject {
	objectId: string
	contentHash: string
	authorActorId: string | null
}

export interface DecideSendParams extends SendParams {
	/**
	 * Set by a caller whose row says a check replaces the person's tap. A send that would go
	 * out (send_now) then also needs a passing check result for exactly this text: a fail, an
	 * unknown, a stale result or no result at all makes it needs_approval. Never loosens: a
	 * needs_approval or denied decision is returned as it is.
	 */
	check?: SendCheckSubject
}

export async function decideSend(
	db: Database | undefined,
	params: DecideSendParams,
): Promise<SendDecision> {
	return (await decideSendWithCause(db, params)).decision
}

/**
 * The decision, and when a missing check is why a send waits, which part of the check failed.
 * The level decides first (Read and No access refuse, Draft waits for a person, Full goes on). Only
 * a send that would go out is then asked for its check, so the check can only make it stricter.
 */
export async function decideSendWithCause(
	db: Database | undefined,
	params: DecideSendParams,
): Promise<{
	decision: SendDecision
	checkHold?: Exclude<CheckGateOutcome, { ok: true }>['reason']
}> {
	if (!db) return { decision: 'needs_approval' }
	const level = await resolveEffectiveLevel(
		db,
		params.workspaceId,
		params.integrationId,
		params.agentId,
		params.tool,
		{
			conversationId: await conversationOf(db, params),
			forSendSessionId: params.sessionId ?? null,
		},
	)
	let decision = decisionForLevel(level)
	// The ceilings of the one resolver: a stop, outside content, the agent that started the session,
	// the daily count. They only lower the answer. Check then do needs a check on the exact text, so
	// without one the send waits for a person.
	let forceCheck = false
	if (decision !== 'denied') {
		const rung: CapabilityGrantRung =
			decision === 'send_now' ? 'do' : decision === 'needs_approval' ? 'ask' : 'off'
		const { result } = await protectionsFor(db, {
			workspaceId: params.workspaceId,
			agentId: params.agentId,
			sessionId: params.sessionId,
			integrationId: params.integrationId,
			tool: params.tool,
			capability: `send:${params.tool}`,
			grantCapabilities: [...SEND_KINDS],
			tag: 'send',
			rung,
			door: 'send',
		})
		if (result.enforced.length > 0) {
			const to = result.rung
			const next: SendDecision =
				to === 'off' || to === 'read' ? 'denied' : to === 'ask' ? 'needs_approval' : decision
			if (to === 'check_then_do') forceCheck = decision === 'send_now'
			if (next !== decision || forceCheck) {
				await recordProtectionStop(db, {
					workspaceId: params.workspaceId,
					agentId: params.agentId,
					sessionId: params.sessionId,
					kind: `send:${params.tool}`,
					kindLabel: 'sends',
					outcome: next === 'denied' ? 'refuse' : 'ask',
					protection: result.enforced[0] as ProtectionId,
					door: 'send',
				})
			}
			decision = next
		}
	}
	if (decision !== 'send_now') return { decision }
	if (!params.check) {
		if (forceCheck) return { decision: 'needs_approval' }
		await countAllowedCall(db, {
			workspaceId: params.workspaceId,
			agentId: params.agentId,
			capability: `send:${params.tool}`,
			tag: 'send',
		})
		return { decision }
	}
	const outcome = await checkGateOutcome(db, { workspaceId: params.workspaceId, ...params.check })
	if (!outcome.ok) return { decision: 'needs_approval', checkHold: outcome.reason }
	await countAllowedCall(db, {
		workspaceId: params.workspaceId,
		agentId: params.agentId,
		capability: `send:${params.tool}`,
		tag: 'send',
	})
	return { decision }
}

/**
 * Whether pilot is why a send waits: the agent is on Full and the session runs under a flow in
 * pilot. Asked only by a caller that is about to refuse a send, to word the refusal (see
 * `withPilotReason`), so the agent is told the flow is the reason and not its own level. Never
 * throws: a failed lookup words the refusal the old way.
 */
export async function pilotIsReason(
	db: Database | undefined,
	params: SendParams,
): Promise<boolean> {
	if (!db || !params.sessionId) return false
	try {
		const level = await resolveEffectiveLevel(
			db,
			params.workspaceId,
			params.integrationId,
			params.agentId,
			params.tool,
			{ conversationId: await conversationOf(db, params) },
		)
		return (
			level === 'read_write' &&
			(await isSessionInPilot(db, {
				workspaceId: params.workspaceId,
				agentId: params.agentId,
				sessionId: params.sessionId,
			}))
		)
	} catch {
		return false
	}
}

/** Puts the pilot reason in front of a refusal when pilot is why the send waits. */
export function withPilotReason(message: string, pilot: boolean): string {
	return pilot ? `${PILOT_REFUSAL}. ${message}` : message
}

/**
 * The refusal for a send from an agent that is on Read or has no access. Same wording for every
 * provider. Normally the access check refuses first, so this is the fallback.
 */
export function deniedMessage(what: string): string {
	return `Sending ${what} needs Draft or Full access, and this agent only has Read. Nothing was sent. Do not retry or look for another way to send it; ask a person to change the agent's access if it should send.`
}

/**
 * Appended to a Draft refusal. Tells the agent the whole path in one go, including that a
 * person's yes in the chat counts the same as a tap on the card.
 */
export const ASK_FIRST_STEPS =
	'This agent has Draft access, so a person approves the exact text of each send first. Save the exact text as a task or object with the right metadata.kind, link it in the chat or put it on a decision card, and ask the person. They can edit the text on the card before approving, or just say yes in the chat (then call approve_draft_from_chat). Once it is approved, call this tool again with only object_id. Nothing was sent.'

/**
 * Logs on the draft that an agent sent it without approval, because its level is Full.
 * Call it where an object send is released with no approval to claim. One event per draft text
 * and agent: the kind, the content hash and the level that allowed it (always Full). A retry after a send
 * that failed in an unclear way finds the event already there and writes nothing, and two calls
 * at once cannot each write one (an advisory lock on the draft and text). Never throws: the
 * record is a log, and a failure to write it must not stop or change the send.
 *
 * The card reads it only once a `delivered` event for the same text follows (see
 * `withDeliveryState`), so a send that was released and then failed shows no "sent" line.
 */
export async function recordAutoSent(
	db: Database,
	params: {
		workspaceId: string
		agentId: string
		object: { id: string; type: string }
		kind: string
		contentHash: string
	},
): Promise<void> {
	const { workspaceId, agentId, object, kind, contentHash } = params
	try {
		await db.transaction(async (tx) => {
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtext(${`auto-sent:${object.id}:${contentHash}`}))`,
			)
			const [existing] = await tx
				.select({ id: events.id })
				.from(events)
				.where(
					and(
						eq(events.workspaceId, workspaceId),
						eq(events.entityId, object.id),
						eq(events.action, AUTO_SENT_ACTION),
						eq(events.actorId, agentId),
						sql`${events.data}->>'content_hash' = ${contentHash}`,
					),
				)
				.orderBy(desc(events.id))
				.limit(1)
			if (existing) return
			await recordEventReturning(tx, {
				workspaceId,
				actorId: agentId,
				action: AUTO_SENT_ACTION,
				entityType: object.type,
				entityId: object.id,
				data: {
					kind,
					content_hash: contentHash,
					level: 'full',
				},
			})
		})
	} catch (err) {
		logger.error('Could not record that a draft was sent without approval', {
			workspaceId,
			objectId: object.id,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}
