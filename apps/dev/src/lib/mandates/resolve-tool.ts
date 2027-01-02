import { loadCapabilityGrants } from '@mandat/api'
import type { Database } from '@maskin/db'
import { isPilotHeldIntegrationTool } from '@maskin/shared'
import type { AgentAccess } from '../integrations/agent-access'
import { resolveCallerChat } from '../integrations/chat-lift'
import { type ToolLevel, savesOnlyDraft } from '../integrations/tool-kinds'
import { logger } from '../logger'
import { checkPilotHold, holdOutsideFlow } from '../pilot-hold'
import { batchItemCount } from './batch-items'
import { amountOfArgs } from './call-amount'
import { readsGrants } from './moved-marker'
import { recordGateDecision } from './record'
import {
	type AccessDoor,
	agentStopKind,
	countAllowedCall,
	countKindAction,
	countKindToday,
	countSpendAction,
	protectionCause,
	protectionsFor,
	recordProtectionStop,
	rungOfDecision,
	tagOfTool,
	tightenDecision,
} from './resolver'
import { loadMandateRows } from './rows'
import { decideToolCallByRules, describeToolCall, toolRowKind } from './tool-call'
import { recordToolEnding } from './tool-outcome'
import type { GateDecision } from './types'
import { wordDecision } from './wording'

/**
 * The one answer for a call of an integration tool. Hosted tools, the gateway and the GitHub proxy
 * each ask it once, where they used to run the rule check and the pilot hold one after another.
 *
 *   - Stop is read first, with or without a session, so a stopped agent is refused at every door.
 *   - A call with no session (a person chatting) is not held by anything else. A call from an
 *     agent's own key with no session is a harness outside Maskin: it is judged like any other.
 *   - Today's decision comes next (the level, the grants and rows, the hard floors last, so a floor
 *     wins), then the new ceilings lower it, never raise it.
 *   - A call that is allowed and sits in a flow in pilot is held for a person: the flow stage is a
 *     ceiling here. A call a rule already asks about gets one card, not a second one for the flow.
 *
 * Not being able to read the rules holds the call: a rule that cannot be read must not be skipped.
 */
export type ToolAccessAnswer =
	/**
	 * decisionEventId is the decision record this call was filed under, so the door can append how
	 * the call ended (tool-outcome.ts). Null when there is none: a call with no session, or a
	 * record that could not be written.
	 */
	| { answer: 'allow'; decisionEventId: number | null }
	| { answer: 'refuse'; text: string; decisionEventId: number | null }
	| { answer: 'hold'; text: string; decisionEventId: number | null }

export interface ToolAccessInput {
	db: Database
	workspaceId: string
	actorId: string
	integrationId: string | null
	provider: string
	providerLabel: string
	/** The tool as the agent calls it with its provider in front: slack__send_message. */
	tool: string
	/** The tool's own name. */
	name: string
	args: unknown
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } | null
	/** The agent's level for this tool, from its saved level and groups. */
	access: AgentAccess
	/** The level the tool itself needs, where the door knows it (a custom server's placed tools). */
	toolLevel?: ToolLevel | null
	sessionId?: string | null
	/**
	 * The call came from a harness outside Maskin: an agent's own key and no session. It is judged
	 * by the same rules as a call inside a session, with the card on a task kept for the agent. A
	 * person's own call with no session is not outside: only a stop holds it.
	 */
	outside?: boolean
	door: AccessDoor
	/** Items one call holds: a batch counts its items. Read from the arguments when a door leaves it out. */
	items?: number
	/** What was checked before asking, shown on the card (a Dinero booking's checks). */
	checkLines?: readonly string[]
}

const CANNOT_READ =
	'This call was held because the rules for it could not be read just now. Nothing was done. Try again shortly.'

/**
 * One record for a refusal or a hold, and the same repeat counted on it. Returns the record's id,
 * or null when it could not be written. Never throws.
 */
async function recordRefusal(
	input: ToolAccessInput,
	decision: GateDecision,
	description: ReturnType<typeof describeToolCall>['description'],
): Promise<number | null> {
	try {
		const cause = decision.cause
		const detail = cause.source === 'protection' ? cause.protection : cause.source
		const recorded = await recordGateDecision(input.db, {
			workspaceId: input.workspaceId,
			agentId: input.actorId,
			sessionId: input.sessionId ?? null,
			description,
			decision,
			kindLabel: `${input.providerLabel} tools`,
			dedupeKey: `${input.actorId}:${input.door}:${input.tool}:${decision.outcome}:${detail}`,
		})
		return recorded.eventId
	} catch (err) {
		// The refusal matters more than its record.
		logger.warn('Could not record a refusal', {
			workspaceId: input.workspaceId,
			door: input.door,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return null
	}
}

/**
 * The record for a call the resolver let through, so its ending has a decision to point at. One
 * record per call (no repeat counting: an allowed call is not a loop to flood-guard). Returns the
 * record's id, or null when it could not be written. Never throws: the call goes on without it.
 */
async function recordAllowed(
	input: ToolAccessInput,
	decision: GateDecision,
	description: ReturnType<typeof describeToolCall>['description'],
): Promise<number | null> {
	try {
		const recorded = await recordGateDecision(input.db, {
			workspaceId: input.workspaceId,
			agentId: input.actorId,
			sessionId: input.sessionId ?? null,
			description,
			decision,
			kindLabel: `${input.providerLabel} tools`,
		})
		return recorded.eventId
	} catch (err) {
		logger.warn('Could not record an allowed call', {
			workspaceId: input.workspaceId,
			door: input.door,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return null
	}
}

/**
 * The record for a call refused because the agent's level is too low. The door keeps its own
 * wording and denied-call event; this adds the one decision record every refusing path writes, with
 * repeats counted on it. Never throws.
 */
export async function recordLevelRefusal(input: ToolAccessInput, code?: string): Promise<void> {
	const { description } = describeToolCall({
		provider: input.provider,
		toolName: input.name,
		args: input.args,
		annotations: input.annotations,
		access: input.access,
		agentId: input.actorId,
		rows: [],
		approvalPath: false,
	})
	const cause: GateDecision['cause'] = code
		? { source: 'tool_rule', code }
		: input.access === 'none'
			? { source: 'no_rule' }
			: input.access === 'read'
				? { source: 'read', level: 'read' }
				: { source: 'level', level: 'draft' }
	const decisionEventId = await recordRefusal(
		input,
		{
			outcome: 'refuse',
			cause,
			inputs: {
				rowId: null,
				level: input.access === 'none' ? null : input.access === 'read' ? 'read' : 'draft',
				floorId: description.floor,
				ownWork: false,
				initiator: description.initiator,
			},
		},
		description,
	)
	// The call ends here: it never reaches the tool.
	await recordToolEnding(input.db, {
		workspaceId: input.workspaceId,
		actorId: input.actorId,
		decisionEventId,
		ending: 'refused',
	})
}

export async function resolveToolAccess(input: ToolAccessInput): Promise<ToolAccessAnswer> {
	const { db, workspaceId, actorId, provider, sessionId } = input
	// A call with no session (a person chatting) is held by nothing but a stop. A stop that cannot
	// be read does not turn a person's own call into an error: it is logged, and the call goes on.
	// A tool that only saves a draft prepares something a person checks, so an agent's own pause
	// lets it through. Slack and LinkedIn sends are not on that list: a pause refuses them.
	const savesDraft = savesOnlyDraft(provider, input.name)
	if (!sessionId && !input.outside) {
		try {
			// A draft tool only passes an agent's own Pause. The workspace Stop holds it too.
			const stop = await agentStopKind(db, workspaceId, actorId)
			if (stop && !(savesDraft && stop === 'agent')) {
				const wording = wordDecision(
					{
						outcome: 'refuse',
						cause: protectionCause('stopped'),
						inputs: {
							rowId: null,
							level: null,
							floorId: null,
							ownWork: false,
							initiator: 'unknown',
						},
					},
					`${input.providerLabel} tools`,
				)
				const stopEventId = await recordProtectionStop(db, {
					workspaceId,
					agentId: actorId,
					sessionId: null,
					kind: toolRowKind(provider),
					kindLabel: `${input.providerLabel} tools`,
					outcome: 'refuse',
					protection: 'stopped',
					door: input.door,
				})
				await recordToolEnding(db, {
					workspaceId,
					actorId,
					decisionEventId: stopEventId,
					ending: 'refused',
				})
				return { answer: 'refuse', text: wording.text, decisionEventId: stopEventId }
			}
		} catch (err) {
			logger.warn('Could not read the stop state of a call with no session', {
				workspaceId,
				error: err instanceof Error ? err.name : 'unknown',
			})
		}
		return { answer: 'allow', decisionEventId: null }
	}
	try {
		const rows = await loadMandateRows(db, workspaceId)
		const grants = await loadCapabilityGrants(db, workspaceId)
		// A workspace that has moved is answered from its grants, so a chat lift counts in its own
		// chat and before its end. An unmoved workspace has no lifts here: the old chat Allow is read
		// in the level the door passes in.
		const grantContext = (await readsGrants(db, workspaceId))
			? {
					conversationId:
						(await resolveCallerChat(db, sessionId, { workspaceId, actorId }))?.conversationId ??
						null,
					now: new Date(),
				}
			: undefined
		// Today's count is read only when a rule for this provider's tools has a per-day limit.
		const kind = toolRowKind(provider)
		const hasDayLimit =
			rows.some((r) => r.kind === kind && r.maxPerDay != null) ||
			grants.some((g) => g.capability === kind && g.maxPerDay != null)
		const volumeToday = hasDayLimit
			? await countKindToday(db, { workspaceId, agentId: actorId, kind })
			: 0
		const facts = {
			volumeToday,
			provider,
			toolName: input.name,
			args: input.args,
			annotations: input.annotations,
			access: input.access,
			toolLevel: input.toolLevel,
			agentId: actorId,
			rows,
			grants,
			grantContext,
			approvalPath: true,
		}
		const { description } = describeToolCall(facts)
		let decision = decideToolCallByRules(facts)
		const tag = tagOfTool({
			provider,
			toolName: input.name,
			annotations: input.annotations,
			floor: decision.inputs.floorId,
		})

		const items = input.items ?? batchItemCount(input.args)
		const amount = amountOfArgs(input.args)
		// Stop and the other ceilings. A call with no session has no origin and no starter, so only
		// Stop limits it. A read is never limited.
		const capability = toolRowKind(provider)
		const { result } = await protectionsFor(db, {
			workspaceId,
			agentId: actorId,
			sessionId,
			integrationId: input.integrationId,
			tool: input.name,
			capability,
			tag,
			rung: rungOfDecision(decision),
			items,
			draft: savesDraft,
			amount,
			draft: savesDraft,
			door: input.door,
		})
		decision = tightenDecision(decision, result)

		if (decision.outcome === 'allow') {
			// The flow stage is a ceiling: in pilot, an outbound write waits for a person.
			if (isPilotHeldIntegrationTool(provider, 'write') && tag !== 'read') {
				const hold = await checkPilotHold(db, {
					workspaceId,
					agentId: actorId,
					sessionId,
					tool: input.tool,
					args: input.args,
				})
				if (hold.held) {
					const heldEventId = await recordRefusal(
						input,
						{ outcome: 'ask', cause: { source: 'flow_stage' }, inputs: decision.inputs },
						description,
					)
					await recordToolEnding(db, {
						workspaceId,
						actorId,
						decisionEventId: heldEventId,
						ending: 'held',
					})
					return { answer: 'hold', text: hold.message, decisionEventId: heldEventId }
				}
			}
			await countAllowedCall(db, {
				workspaceId,
				agentId: actorId,
				capability,
				tag,
				items,
			})
			await countKindAction(db, { workspaceId, agentId: actorId, kind: capability, tag, items })
			await countSpendAction(db, { workspaceId, agentId: actorId, tag, amount })
			return {
				answer: 'allow',
				decisionEventId: await recordAllowed(input, decision, description),
			}
		}

		const wording = wordDecision(decision, `${input.providerLabel} tools`)
		const refusalEventId = await recordRefusal(input, decision, description)
		if (decision.outcome === 'refuse') {
			await recordToolEnding(db, {
				workspaceId,
				actorId,
				decisionEventId: refusalEventId,
				ending: 'refused',
			})
			return { answer: 'refuse', text: wording.text, decisionEventId: refusalEventId }
		}
		// ask, or check where a check cannot run on a direct call: a person decides the exact call.
		const hold = await holdOutsideFlow(db, {
			workspaceId,
			agentId: actorId,
			sessionId,
			outside: input.outside,
			tool: input.tool,
			args: input.args,
			checkLines: input.checkLines,
			// The card may offer to move this row up, only where the answer was Ask. A floor
			// shows its reason and offers nothing.
			access:
				input.integrationId && decision.outcome === 'ask'
					? {
							integrationId: input.integrationId,
							thing: input.providerLabel,
							rung: 'ask',
							floorId: decision.inputs.floorId,
						}
					: undefined,
		})
		if (!hold.held) {
			await countAllowedCall(db, {
				workspaceId,
				agentId: actorId,
				capability,
				tag,
				items,
			})
			await countKindAction(db, { workspaceId, agentId: actorId, kind: capability, tag, items })
			await countSpendAction(db, { workspaceId, agentId: actorId, tag, amount })
			// Asked about, and nothing held it: the call goes on, under the record of the ask.
			return { answer: 'allow', decisionEventId: refusalEventId }
		}
		await recordToolEnding(db, {
			workspaceId,
			actorId,
			decisionEventId: refusalEventId,
			ending: 'held',
		})
		return {
			answer: 'hold',
			text: `${hold.message} ${wording.cause} ${wording.changedBy}`,
			decisionEventId: refusalEventId,
		}
	} catch (err) {
		logger.error('Could not read the rules, holding the call', {
			workspaceId,
			integrationId: input.integrationId,
			door: input.door,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return { answer: 'hold', text: CANNOT_READ, decisionEventId: null }
	}
}
