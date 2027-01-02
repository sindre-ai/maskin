import { createHash } from 'node:crypto'
import { rungSentence, rungStandingLine } from '@mandat/api'
import type { Database } from '@maskin/db'
import {
	events,
	actors,
	forYouWithdrawals,
	objects,
	sessions,
	workspaceMembers,
} from '@maskin/db/schema'
import { type CommentDecision, PILOT_REFUSAL } from '@maskin/shared'
import { and, asc, desc, eq, gt, inArray, ne, sql } from 'drizzle-orm'
import { capturePosthogEvent } from './analytics/posthog'
import { postComment } from './comments'
import { recordEventReturning } from './events/record-event'
import { FLAGS, isFlagEnabledForWorkspace } from './feature-flags'
import { frontendBaseUrl } from './file-urls'
import { logger } from './logger'
import { argsForCard } from './mandates/tool-call'
import { PILOT_FLOW_STATUSES, flowsOfSession } from './session-flow'

/**
 * Pilot holds the steps that leave the company or cannot be undone (the list is in
 * packages/shared/src/pilot-hold.ts). A session under a flow in pilot that calls one is refused,
 * a card goes to a person, and after they approve that exact call the agent repeats it and it
 * goes through once.
 *
 * Three events carry the whole state, so there is no new table:
 *   flow_gate_refused   the agent was refused. Holds the card it got (once per call, see below).
 *   flow_call_answered  a person's answer on that card (written by the reply, routes/events.ts).
 *   flow_approval_used  the approval was spent by the repeated call.
 * They carry the tool name and a hash of the arguments, never the arguments.
 *
 * Limit, said plainly: this is a tool-level guardrail, not a sandbox. An agent that drops the
 * session header or calls an outside service from the container shell is not stopped here.
 */

export const FLOW_GATE_REFUSED_ACTION = 'flow_gate_refused'
export const FLOW_CALL_ANSWERED_ACTION = 'flow_call_answered'
export const FLOW_APPROVAL_USED_ACTION = 'flow_approval_used'

/** How long a card and a person's yes stay good. The agent is woken by the reply. */
export const FLOW_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000

export const APPROVE_LABEL = 'Approve'
export const REJECT_LABEL = 'Reject'
/** Approve this call and move the row up to Do, in one tap. Not offered on a floor. */
export const AUTOMATE_LABEL = 'Make it automatic'

/** pilot: the flow is in pilot. rule: a mandate rule asks, in a flow or outside one. */
export type HoldStep = 'pilot' | 'rule'

export type PilotHoldResult = { held: false } | { held: true; message: string }

export interface PilotHoldInput {
	workspaceId: string
	agentId: string
	/** From X-Maskin-Session-Id. A call with none (a person chatting with the agent) is not held. */
	sessionId?: string | null
	/**
	 * The call came from a harness outside Maskin: an agent's own key with no session. There is no
	 * session to link a card to, so the card goes on one task kept for that agent, and the agent is
	 * not woken: the harness repeats the call itself once a person has answered.
	 */
	outside?: boolean
	/** The tool as the agent calls it. */
	tool: string
	args: unknown
	/**
	 * What the card needs to offer Make it automatic: the integration whose grant the tap moves and
	 * the plain name of the thing. Left out where raising the grant would change nothing (a flow in
	 * pilot) or is not allowed (a floor).
	 */
	access?: HoldAccess
	/**
	 * What Maskin checked before asking, as short lines for the card (for a Dinero booking:
	 * the voucher and its checks). Shown above the call's arguments. Not part of the call's hash.
	 */
	checkLines?: readonly string[]
}

export interface HoldAccess {
	integrationId: string
	/** The thing as a person calls it: "Email". */
	thing: string
	/** The agent's rung for this thing now. Make it automatic is offered from Ask only. */
	rung: 'ask'
	/** Set when a hard floor made the call ask. A floor is never lifted by a setting. */
	floorId: string | null
}

function stable(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stable)
	if (value && typeof value === 'object') {
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>)
				.filter(([, v]) => v !== undefined)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([k, v]) => [k, stable(v)]),
		)
	}
	return value
}

/** The same tool with the same arguments hashes the same, whatever the key order. */
export function callHash(tool: string, args: unknown): string {
	return createHash('sha256')
		.update(`${tool}\n${JSON.stringify(stable(args ?? {}))}`)
		.digest('hex')
}

/** The first words of every refusal: the pilot line, or the rule line outside a flow. */
const leadOf = (step: HoldStep): string =>
	step === 'rule' ? 'A rule in this workspace asks a person first' : PILOT_REFUSAL

/** Where a card waiting for this call is, when it is not on the object the call was held on. */
export interface WaitingCardPlace {
	title: string
	url: string | null
}

export function waitingMessage(
	step: HoldStep = 'pilot',
	outside = false,
	elsewhere?: WaitingCardPlace,
): string {
	const where = elsewhere
		? ` The card is on ${elsewhere.url ? `[${elsewhere.title}](${elsewhere.url})` : `"${elsewhere.title}"`}, not on this item.`
		: ''
	if (outside) {
		return `${leadOf(step)}. A card is waiting for a person to approve this exact call.${where} Nothing was done. You are not woken: once a person has answered, repeat the same call and it goes through once.`
	}
	return `${leadOf(step)}. A card is waiting for a person to approve this exact call.${where} Nothing was done. End your turn: you are woken after they answer, then repeat the same call and it goes through once.`
}

export function rejectedMessage(step: HoldStep = 'pilot'): string {
	return `${leadOf(step)}, and a person rejected this exact call. Nothing was done. Do not retry it or look for another way to do it.`
}

function cannotCheckMessage(step: HoldStep = 'pilot'): string {
	return `${leadOf(step)}. This call could not be checked just now, so it was held. Nothing was done. Try again shortly.`
}

function gateCardOptions(automate?: {
	sentence: string
}): CommentDecision['options'] {
	const options: CommentDecision['options'] = [
		{
			label: APPROVE_LABEL,
			destructive: true,
			consequences: ['The agent repeats the call once', 'It goes out exactly as asked'],
		},
		{
			// Neither button is recommended: the first card must not steer a person towards stopping
			// the work, or towards sending.
			label: REJECT_LABEL,
			consequences: ['Nothing goes out', 'The agent is told it was rejected'],
		},
	]
	if (automate) {
		options.push({
			label: AUTOMATE_LABEL,
			destructive: true,
			consequences: [automate.sentence, 'This call goes through once, as asked'],
		})
	}
	return options
}

/** Builds the card. Plain words, one clause per line, nothing a person has to decode. */
export function buildGateCard(input: {
	agentName: string
	flowTitle: string
	tool: string
	/** Link to the flow the card is posted on. Without one the line names the flow in words. */
	flowUrl?: string | null
	/** The call's arguments as short lines (argsForCard), so a person can judge the call itself. */
	argLines?: readonly string[]
	/** What was checked before the card was raised, as short lines. Shown above the call. */
	checkLines?: readonly string[]
	/** pilot: the flow is in pilot. rule: a rule asks, in or outside a flow. Default pilot. */
	step?: 'pilot' | 'rule'
	/** For a rule card: the row the card can move. Absent or on a floor, no automatic option. */
	access?: HoldAccess
}): { content: string; decision: CommentDecision } {
	const step = input.tool.replace(/_/g, ' ')
	const flow = input.flowUrl ? `[${input.flowTitle}](${input.flowUrl})` : input.flowTitle
	const checks =
		input.checkLines && input.checkLines.length > 0
			? `\n\nWhat was checked first:\n${input.checkLines.map((line) => `- ${line}`).join('\n')}`
			: ''
	const call =
		checks +
		(input.argLines && input.argLines.length > 0
			? `\n\nThe call:\n${input.argLines.map((line) => `- ${line}`).join('\n')}`
			: '')
	if (input.step === 'rule') {
		const access = input.access
		const floorLine = access?.floorId ? 'No setting lifts this.' : null
		const standing = access
			? rungStandingLine({ thing: access.thing, agent: input.agentName, rung: access.rung })
			: null
		const automate =
			access && !access.floorId
				? {
						sentence: rungSentence({
							agent: input.agentName,
							// The grant covers the whole integration, so the sentence names it, not one tool.
							verb: `use ${access.thing}`,
							kindLabel: access.thing,
							rung: 'do',
						}),
					}
				: undefined
		return {
			content: `Held for a person: ${step}. ${standing ?? 'A rule in this workspace asks before this step.'}${floorLine ? ` ${floorLine}` : ''} After a person answers, repeat the same call.${call}\n\nAbout: ${flow}`,
			decision: {
				title: 'Allow this step?',
				summary: `${input.agentName} wants to run "${step}". ${standing ?? 'A rule in this workspace asks a person first.'}`,
				options: gateCardOptions(automate),
				no_draft_needed: true,
			},
		}
	}
	return {
		content: `${PILOT_REFUSAL}. Held: ${step}. After a person answers, repeat the same call.${call}\n\nNew flows ask before anything leaves the company. Move the flow to live to stop asking. Flow: ${flow}`,
		decision: {
			title: 'Allow this step in pilot?',
			summary: `${input.agentName} wants to run "${step}" in ${input.flowTitle}. The flow is in pilot, so it waits for a person.`,
			options: gateCardOptions(),
			// The card names the step in its summary and lists the call's arguments in its text.
			no_draft_needed: true,
		},
	}
}

/** The flow's page, or null when no base URL is set (production without FRONTEND_URL). Never throws: a missing link must not hold a call as unchecked. */
function flowUrl(workspaceId: string, flowId: string): string | null {
	try {
		return `${frontendBaseUrl()}/${workspaceId}/objects/${flowId}`
	} catch {
		return null
	}
}

/** Title and link of the object a waiting card is on. Never throws: the message just goes without it. */
async function placeOfCard(
	db: Database,
	workspaceId: string,
	objectId: string,
): Promise<WaitingCardPlace | undefined> {
	try {
		const [row] = await db
			.select({ title: objects.title })
			.from(objects)
			.where(and(eq(objects.workspaceId, workspaceId), eq(objects.id, objectId)))
			.limit(1)
		if (!row) return undefined
		return { title: row.title ?? 'another item', url: flowUrl(workspaceId, objectId) }
	} catch (err) {
		logger.warn('Could not look up where the waiting card is', { error: String(err) })
		return undefined
	}
}

async function capture(
	event: string,
	input: PilotHoldInput,
	props: Record<string, string | number | boolean>,
): Promise<void> {
	try {
		// Names, counts and categories only. Never the arguments, never the hash.
		await capturePosthogEvent(event, input.agentId, {
			workspace_id: input.workspaceId,
			agent_id: input.agentId,
			tool: input.tool,
			...props,
		})
	} catch (err) {
		logger.warn('Could not capture a pilot hold event', { event, error: String(err) })
	}
}

/** The oldest unspent approval of exactly this call, spent now. Null when there is none. */
async function spendApproval(
	db: Database,
	input: PilotHoldInput,
	hash: string,
	flowId: string,
): Promise<boolean> {
	const since = new Date(Date.now() - FLOW_APPROVAL_TTL_MS)
	const approvals = await db
		.select({ id: events.id })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, input.workspaceId),
				eq(events.action, FLOW_CALL_ANSWERED_ACTION),
				gt(events.createdAt, since),
				sql`${events.data}->>'answer' = 'approve'`,
				sql`${events.data}->>'hash' = ${hash}`,
				sql`${events.data}->>'requested_by' = ${input.agentId}`,
			),
		)
		.orderBy(asc(events.id))
		.limit(20)
	for (const approval of approvals) {
		const spent = await db.transaction(async (tx) => {
			// Two calls at once cannot both spend one approval.
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtext(${`flow-approval:${approval.id}`}))`,
			)
			const [used] = await tx
				.select({ id: events.id })
				.from(events)
				.where(
					and(
						eq(events.workspaceId, input.workspaceId),
						eq(events.action, FLOW_APPROVAL_USED_ACTION),
						sql`${events.data}->>'answered_event_id' = ${String(approval.id)}`,
					),
				)
				.limit(1)
			if (used) return false
			await recordEventReturning(tx, {
				workspaceId: input.workspaceId,
				actorId: input.agentId,
				action: FLOW_APPROVAL_USED_ACTION,
				entityType: 'object',
				entityId: flowId,
				data: { tool: input.tool, hash, answered_event_id: String(approval.id) },
			})
			return true
		})
		if (spent) return true
	}
	return false
}

type CardState = 'none' | 'waiting' | 'rejected'

/**
 * What became of the latest card for this exact call: waiting, rejected, or none to speak of.
 * `entityId` is the object the card is on, set when there is a card to speak of.
 */
async function cardState(
	db: Database,
	input: PilotHoldInput,
	hash: string,
): Promise<{ state: CardState; entityId?: string }> {
	const since = new Date(Date.now() - FLOW_APPROVAL_TTL_MS)
	const [refused] = await db
		.select({
			cardEventId: sql<string | null>`${events.data}->>'card_event_id'`,
			entityId: events.entityId,
		})
		.from(events)
		.where(
			and(
				eq(events.workspaceId, input.workspaceId),
				eq(events.actorId, input.agentId),
				eq(events.action, FLOW_GATE_REFUSED_ACTION),
				gt(events.createdAt, since),
				sql`${events.data}->>'hash' = ${hash}`,
				sql`${events.data}->>'card_event_id' is not null`,
			),
		)
		.orderBy(desc(events.id))
		.limit(1)
	if (!refused?.cardEventId) return { state: 'none' }

	const [answered] = await db
		.select({ answer: sql<string>`${events.data}->>'answer'` })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, input.workspaceId),
				eq(events.action, FLOW_CALL_ANSWERED_ACTION),
				sql`${events.data}->>'card_event_id' = ${refused.cardEventId}`,
			),
		)
		.orderBy(desc(events.id))
		.limit(1)
	if (answered) return { state: answered.answer === 'reject' ? 'rejected' : 'none' }

	// A card the agent's later card replaced is no longer on anyone's For You: post a new one.
	const [withdrawn] = await db
		.select({ id: forYouWithdrawals.sourceCommentId })
		.from(forYouWithdrawals)
		.where(eq(forYouWithdrawals.sourceCommentId, Number(refused.cardEventId)))
		.limit(1)
	return withdrawn ? { state: 'none' } : { state: 'waiting', entityId: refused.entityId }
}

/**
 * The people the card goes to: the flow's driver when a person, else every person who owns or
 * administers the workspace. Anyone of them can approve, so the card reaches whoever is there to
 * answer, not only the longest-standing owner.
 */
export async function cardRecipient(
	db: Database,
	workspaceId: string,
	flow: { driver: string | null },
): Promise<string[]> {
	if (flow.driver) {
		const [driver] = await db
			.select({ type: actors.type })
			.from(actors)
			.where(eq(actors.id, flow.driver))
			.limit(1)
		if (driver && driver.type !== 'agent') return [flow.driver]
	}
	const people = await db
		.select({ actorId: workspaceMembers.actorId })
		.from(workspaceMembers)
		.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				inArray(workspaceMembers.role, ['owner', 'admin']),
				ne(actors.type, 'agent'),
			),
		)
		.orderBy(asc(workspaceMembers.joinedAt))
	return people.map((p) => p.actorId)
}

/**
 * Decides one call. Held means the caller refuses it with `message` and does nothing; not held
 * means it runs. Reads are never asked about: the caller only asks for a tool that is on the
 * outbound list. Read on every call, never cached, so moving a flow out of pilot applies at once.
 */
export async function checkPilotHold(
	db: Database,
	input: PilotHoldInput,
): Promise<PilotHoldResult> {
	if (!input.sessionId) return { held: false }
	let pilotFlows: Array<{ id: string; status: string }>
	try {
		const flows = await flowsOfSession(db, {
			workspaceId: input.workspaceId,
			agentId: input.agentId,
			sessionId: input.sessionId,
		})
		pilotFlows = flows
			.filter((flow) => PILOT_FLOW_STATUSES.includes(flow.status))
			.sort((a, b) => a.id.localeCompare(b.id))
	} catch (err) {
		logger.error('Could not read the flow of a session, holding the call', {
			workspaceId: input.workspaceId,
			tool: input.tool,
			error: err instanceof Error ? err.message : String(err),
		})
		return { held: true, message: cannotCheckMessage() }
	}
	const flow = pilotFlows[0]
	if (!flow) return { held: false }
	return holdOnObject(db, input, { id: flow.id, step: 'pilot' })
}

/**
 * The task a card is posted on when a session started from no item (a person chatting). One per
 * session: the first call makes it and links the session to it (initiatedFromObjectId), so later
 * calls find it and repeated calls do not pile up tasks. The agent drives it, so the answer wakes
 * the agent that asked. Returns null when the session does not exist.
 */
export async function anchorForSession(
	db: Database,
	input: PilotHoldInput & {
		sessionId: string
		/** Words for the task when it has to be made: a card about access is not about a step. */
		anchor?: { title: string; content: string }
	},
): Promise<string | null> {
	return db.transaction(async (tx) => {
		// Two calls at once from one session must not each make a task.
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${`flow-anchor:${input.sessionId}`}))`,
		)
		const [session] = await tx
			.select({ anchor: sessions.initiatedFromObjectId })
			.from(sessions)
			.where(and(eq(sessions.id, input.sessionId), eq(sessions.workspaceId, input.workspaceId)))
			.limit(1)
		if (!session) return null
		if (session.anchor) return session.anchor

		const [task] = await tx
			.insert(objects)
			.values({
				workspaceId: input.workspaceId,
				type: 'task',
				title: input.anchor?.title ?? `Approve ${input.tool}`.slice(0, 120),
				content:
					input.anchor?.content ??
					'A rule in this workspace asks a person before this step. The card for it is in the comments. Once a person answers, the agent repeats the call or stops.',
				status: 'backlog',
				driver: input.agentId,
				createdBy: input.agentId,
				metadata: { source: 'other' },
			})
			.returning({ id: objects.id })
		if (!task) throw new Error('anchor task insert returned no row')
		await recordEventReturning(tx, {
			workspaceId: input.workspaceId,
			actorId: input.agentId,
			action: 'created',
			entityType: 'task',
			entityId: task.id,
			data: { type: 'task', status: 'backlog', source: 'approval_anchor' },
		})
		await tx
			.update(sessions)
			.set({ initiatedFromObjectId: task.id })
			.where(and(eq(sessions.id, input.sessionId), eq(sessions.workspaceId, input.workspaceId)))
		return task.id
	})
}

/** The title of the one task a card for a call from an outside harness is posted on. */
export const OUTSIDE_ANCHOR_TITLE = 'Approve calls from outside tools'
export const OUTSIDE_ANCHOR_KEY = 'outside_calls'

/**
 * The task a card is posted on when the call came from a harness outside Maskin and so has no
 * session to link to. One per agent: the first call makes it, later calls find it, so a busy
 * harness does not pile up tasks. The agent drives it, as with a chat anchor.
 */
export async function anchorForOutsideAgent(
	db: Database,
	input: { workspaceId: string; agentId: string },
): Promise<string> {
	return db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${`outside-anchor:${input.agentId}`}))`,
		)
		const [found] = await tx
			.select({ id: objects.id })
			.from(objects)
			.where(
				and(
					eq(objects.workspaceId, input.workspaceId),
					eq(objects.type, 'task'),
					eq(objects.driver, input.agentId),
					sql`${objects.metadata}->>'anchor' = ${OUTSIDE_ANCHOR_KEY}`,
				),
			)
			.limit(1)
		if (found) return found.id
		const [task] = await tx
			.insert(objects)
			.values({
				workspaceId: input.workspaceId,
				type: 'task',
				title: OUTSIDE_ANCHOR_TITLE,
				content:
					'This agent runs in a tool outside Maskin. A rule in this workspace asks a person before some of its calls. The cards for them are in the comments. Once a person answers, the tool repeats the call or stops.',
				status: 'backlog',
				driver: input.agentId,
				createdBy: input.agentId,
				metadata: { source: 'other', anchor: OUTSIDE_ANCHOR_KEY },
			})
			.returning({ id: objects.id })
		if (!task) throw new Error('outside anchor task insert returned no row')
		await recordEventReturning(tx, {
			workspaceId: input.workspaceId,
			actorId: input.agentId,
			action: 'created',
			entityType: 'task',
			entityId: task.id,
			data: { type: 'task', status: 'backlog', source: 'approval_anchor' },
		})
		return task.id
	})
}

/**
 * A call a mandate rule asks about, outside a flow in pilot. The card goes on the item the session
 * started from, with the call's arguments on it. A session that started from no item (a person
 * chatting) gets a small task made for it, so the card still has somewhere to go. A call from a
 * harness outside Maskin (outside) has no session either: its card goes on the one task kept for
 * the agent. Any other call with no session has nothing to link, so it is refused with the reason
 * and nothing is done.
 */
export async function holdOutsideFlow(
	db: Database,
	input: PilotHoldInput,
): Promise<PilotHoldResult> {
	const noCard = {
		held: true as const,
		message: `${leadOf('rule')}, but there is no session to post a card for. Nothing was done. Ask the person to approve the exact call, then repeat it.`,
	}
	if (!input.sessionId && !input.outside) return noCard
	try {
		const anchor = input.sessionId
			? await anchorForSession(db, { ...input, sessionId: input.sessionId })
			: await anchorForOutsideAgent(db, input)
		if (!anchor) return noCard
		return holdOnObject(db, input, { id: anchor, step: 'rule' })
	} catch (err) {
		logger.error('Could not find where to post the card, holding the call', {
			workspaceId: input.workspaceId,
			tool: input.tool,
			error: err instanceof Error ? err.message : String(err),
		})
		return { held: true, message: cannotCheckMessage('rule') }
	}
}

/**
 * The hold itself, on one object: spend an approval of exactly this call, else keep one card per
 * call on that object and refuse. Shared by the pilot hold (the object is the flow) and the rule
 * hold outside a flow (the object is the item the session started from).
 */
async function holdOnObject(
	db: Database,
	input: PilotHoldInput,
	target: { id: string; step: HoldStep },
): Promise<PilotHoldResult> {
	const flow = { id: target.id }
	const step = target.step
	try {
		const hash = callHash(input.tool, input.args)
		if (await spendApproval(db, input, hash, flow.id)) {
			await capture('flow_approval_used', input, { step })
			return { held: false }
		}

		const refuse = async (
			state: CardState | 'new',
			cardEventId?: number,
			cardEntityId?: string,
			offered?: HoldAccess,
		) => {
			await recordEventReturning(db, {
				workspaceId: input.workspaceId,
				actorId: input.agentId,
				action: FLOW_GATE_REFUSED_ACTION,
				entityType: 'object',
				entityId: flow.id,
				data: {
					tool: input.tool,
					kind: 'needs_approval',
					step,
					hash,
					...(cardEventId ? { card_event_id: String(cardEventId) } : {}),
					// Only where the card offers Make it automatic: the one grant that tap may move.
					...(offered && !offered.floorId && step === 'rule'
						? { automate_integration_id: offered.integrationId }
						: {}),
				},
			})
			await capture('flow_gate_refused', input, {
				step,
				kind: 'needs_approval',
				new_card: state === 'new',
			})
			// A card waiting on another object: say where, so a person knows where to tap.
			const elsewhere =
				state === 'waiting' && cardEntityId && cardEntityId !== flow.id
					? await placeOfCard(db, input.workspaceId, cardEntityId)
					: undefined
			return {
				held: true as const,
				message:
					state === 'rejected'
						? rejectedMessage(step)
						: waitingMessage(step, input.outside, elsewhere),
			}
		}

		// One card per call: two identical calls at once must not each post one.
		return await db.transaction(async (tx) => {
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtext(${`flow-gate:${input.agentId}:${hash}`}))`,
			)
			const txDb = tx as unknown as Database
			const { state, entityId: cardEntityId } = await cardState(txDb, input, hash)
			if (state !== 'none') return refuse(state, undefined, cardEntityId)

			const [agent] = await txDb
				.select({ name: actors.name })
				.from(actors)
				.where(eq(actors.id, input.agentId))
				.limit(1)
			const [flowRow] = await txDb
				.select({ title: objects.title, driver: objects.driver })
				.from(objects)
				.where(eq(objects.id, flow.id))
				.limit(1)
			const people = await cardRecipient(txDb, input.workspaceId, {
				driver: flowRow?.driver ?? null,
			})
			// Make it automatic is part of the access page: offered only when someone who gets the
			// card has it.
			const offered = people.some((id) =>
				isFlagEnabledForWorkspace(input.workspaceId, FLAGS.ACCESS_PAGE, { actorId: id }),
			)
				? input.access
				: undefined
			const card = buildGateCard({
				agentName: agent?.name ?? 'An agent',
				flowTitle: flowRow?.title ?? 'this flow',
				tool: input.tool,
				flowUrl: flowUrl(input.workspaceId, flow.id),
				argLines: argsForCard(input.args),
				checkLines: input.checkLines,
				step,
				access: offered,
			})
			const posted = await postComment(txDb, {
				workspaceId: input.workspaceId,
				actorId: input.agentId,
				entityId: flow.id,
				content: card.content,
				mentions: people,
				decision: card.decision,
				attention: 3,
				authorSessionId: input.sessionId ?? undefined,
				// One card per held call: a later card for another call must not retire this one.
				flowGateCard: true,
			})
			return refuse('new', Number(posted.comment.id), undefined, offered)
		})
	} catch (err) {
		// Not being able to ask must never let a covered call through.
		logger.error('Pilot hold failed, holding the call', {
			workspaceId: input.workspaceId,
			tool: input.tool,
			error: err instanceof Error ? err.message : String(err),
		})
		return { held: true, message: cannotCheckMessage(step) }
	}
}

/** The decision a person's reply on a gate card makes, from the reply text. */
export function answerOf(content: string): 'approve' | 'reject' | null {
	const text = content.trim()
	if (text === APPROVE_LABEL || text === AUTOMATE_LABEL) return 'approve'
	if (text === REJECT_LABEL) return 'reject'
	return null
}

export interface FlowCallTap {
	cardEventId: number
	flowId: string
	hash: string
	tool: string
	requestedBy: string
	answer: 'approve' | 'reject'
	/** The grant this tap also moves up to Do, or null for a plain Approve or Reject. */
	automateIntegrationId: string | null
}

/**
 * The answer a person's reply gives to a gate card, if the reply is on one. A card counts only
 * when Maskin itself recorded refusing a call with it (a flow_gate_refused event that names the
 * card), so a decision card an agent writes by hand never approves anything.
 */
export async function resolveFlowCallTap(
	db: Database,
	params: {
		workspaceId: string
		entityId: string
		parentEventId: number | undefined
		content: string
	},
): Promise<FlowCallTap | null> {
	if (params.parentEventId === undefined) return null
	const answer = answerOf(params.content)
	if (!answer) return null
	const [refused] = await db
		.select({ actorId: events.actorId, data: events.data })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, params.workspaceId),
				eq(events.action, FLOW_GATE_REFUSED_ACTION),
				eq(events.entityId, params.entityId),
				sql`${events.data}->>'card_event_id' = ${String(params.parentEventId)}`,
			),
		)
		.limit(1)
	const data = refused?.data as
		| { hash?: string; tool?: string; automate_integration_id?: string }
		| null
		| undefined
	if (!refused || !data?.hash || !data.tool) return null
	const automate = params.content.trim() === AUTOMATE_LABEL
	// Make it automatic counts only on a card Maskin recorded as offering it. Anywhere else the
	// word moves nothing and answers nothing.
	if (automate && !data.automate_integration_id) return null
	return {
		cardEventId: params.parentEventId,
		flowId: params.entityId,
		hash: data.hash,
		tool: data.tool,
		requestedBy: refused.actorId,
		answer,
		automateIntegrationId: automate ? (data.automate_integration_id ?? null) : null,
	}
}

/**
 * The recorded answer to a gate card this agent's own call was refused with, or null when the
 * card is not one of its held calls. The wake-up uses it to tell the agent what to do next.
 */
export async function findAnswerForAgent(
	db: Database,
	params: { workspaceId: string; entityId: string; cardEventId: number; agentId: string },
): Promise<{ answer: 'approve' | 'reject'; tool: string } | null> {
	const [row] = await db
		.select({ data: events.data })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, params.workspaceId),
				eq(events.action, FLOW_CALL_ANSWERED_ACTION),
				eq(events.entityId, params.entityId),
				sql`${events.data}->>'card_event_id' = ${String(params.cardEventId)}`,
				sql`${events.data}->>'requested_by' = ${params.agentId}`,
			),
		)
		.orderBy(desc(events.id))
		.limit(1)
	const data = row?.data as { answer?: string; tool?: string } | null | undefined
	if (!data?.tool || (data.answer !== 'approve' && data.answer !== 'reject')) return null
	return { answer: data.answer, tool: data.tool }
}

/** Records a person's answer, in the same transaction as their reply. */
export async function recordFlowCallAnswer(
	tx: Parameters<typeof recordEventReturning>[0],
	params: { workspaceId: string; approverId: string; tap: FlowCallTap },
) {
	const { tap } = params
	return recordEventReturning(tx, {
		workspaceId: params.workspaceId,
		actorId: params.approverId,
		action: FLOW_CALL_ANSWERED_ACTION,
		entityType: 'object',
		entityId: tap.flowId,
		data: {
			answer: tap.answer,
			card_event_id: String(tap.cardEventId),
			hash: tap.hash,
			tool: tap.tool,
			requested_by: tap.requestedBy,
			...(tap.automateIntegrationId ? { automate: true } : {}),
		},
	})
}
