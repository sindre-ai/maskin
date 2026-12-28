import { loadCapabilityGrants } from '@mandat/api'
import type { Database } from '@maskin/db'
import { isPilotHeldIntegrationTool } from '@maskin/shared'
import type { AgentAccess } from '../integrations/agent-access'
import { resolveCallerChat } from '../integrations/chat-lift'
import { logger } from '../logger'
import { checkPilotHold, holdOutsideFlow } from '../pilot-hold'
import { batchItemCount } from './batch-items'
import { readsGrants } from './moved-marker'
import { recordGateDecision } from './record'
import {
	type AccessDoor,
	countAllowedCall,
	countKindAction,
	countKindToday,
	isAgentStopped,
	protectionCause,
	protectionsFor,
	recordProtectionStop,
	rungOfDecision,
	tagOfTool,
	tightenDecision,
} from './resolver'
import { loadMandateRows } from './rows'
import { decideToolCallByRules, describeToolCall, toolRowKind } from './tool-call'
import type { GateDecision } from './types'
import { wordDecision } from './wording'

/**
 * The one answer for a call of an integration tool. Hosted tools, the gateway and the GitHub proxy
 * each ask it once, where they used to run the rule check and the pilot hold one after another.
 *
 *   - Stop is read first, with or without a session, so a stopped agent is refused at every door.
 *   - A call with no session (a person chatting) is not held by anything else.
 *   - Today's decision comes next (the level, the grants and rows, the hard floors last, so a floor
 *     wins), then the new ceilings lower it, never raise it.
 *   - A call that is allowed and sits in a flow in pilot is held for a person: the flow stage is a
 *     ceiling here. A call a rule already asks about gets one card, not a second one for the flow.
 *
 * Not being able to read the rules holds the call: a rule that cannot be read must not be skipped.
 */
export type ToolAccessAnswer =
	| { answer: 'allow' }
	| { answer: 'refuse'; text: string }
	| { answer: 'hold'; text: string }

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
	sessionId?: string | null
	door: AccessDoor
	/** Items one call holds: a batch counts its items. Read from the arguments when a door leaves it out. */
	items?: number
}

const CANNOT_READ =
	'This call was held because the rules for it could not be read just now. Nothing was done. Try again shortly.'

/** One record for a refusal or a hold, and the same repeat counted on it. Never throws. */
async function recordRefusal(
	input: ToolAccessInput,
	decision: GateDecision,
	description: ReturnType<typeof describeToolCall>['description'],
): Promise<void> {
	try {
		const cause = decision.cause
		const detail = cause.source === 'protection' ? cause.protection : cause.source
		await recordGateDecision(input.db, {
			workspaceId: input.workspaceId,
			agentId: input.actorId,
			sessionId: input.sessionId ?? null,
			description,
			decision,
			kindLabel: `${input.providerLabel} tools`,
			dedupeKey: `${input.actorId}:${input.door}:${input.tool}:${decision.outcome}:${detail}`,
		})
	} catch (err) {
		// The refusal matters more than its record.
		logger.warn('Could not record a refusal', {
			workspaceId: input.workspaceId,
			door: input.door,
			error: err instanceof Error ? err.name : 'unknown',
		})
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
	await recordRefusal(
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
}

export async function resolveToolAccess(input: ToolAccessInput): Promise<ToolAccessAnswer> {
	const { db, workspaceId, actorId, provider, sessionId } = input
	// A call with no session (a person chatting) is held by nothing but a stop. A stop that cannot
	// be read does not turn a person's own call into an error: it is logged, and the call goes on.
	if (!sessionId) {
		try {
			if (await isAgentStopped(db, workspaceId, actorId)) {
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
				await recordProtectionStop(db, {
					workspaceId,
					agentId: actorId,
					sessionId: null,
					kind: toolRowKind(provider),
					kindLabel: `${input.providerLabel} tools`,
					outcome: 'refuse',
					protection: 'stopped',
					door: input.door,
				})
				return { answer: 'refuse', text: wording.text }
			}
		} catch (err) {
			logger.warn('Could not read the stop state of a call with no session', {
				workspaceId,
				error: err instanceof Error ? err.name : 'unknown',
			})
		}
		return { answer: 'allow' }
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
					await recordRefusal(
						input,
						{ outcome: 'ask', cause: { source: 'flow_stage' }, inputs: decision.inputs },
						description,
					)
					return { answer: 'hold', text: hold.message }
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
			return { answer: 'allow' }
		}

		const wording = wordDecision(decision, `${input.providerLabel} tools`)
		await recordRefusal(input, decision, description)
		if (decision.outcome === 'refuse') return { answer: 'refuse', text: wording.text }
		// ask, or check where a check cannot run on a direct call: a person decides the exact call.
		const hold = await holdOutsideFlow(db, {
			workspaceId,
			agentId: actorId,
			sessionId,
			tool: input.tool,
			args: input.args,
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
			return { answer: 'allow' }
		}
		return { answer: 'hold', text: `${hold.message} ${wording.cause} ${wording.changedBy}` }
	} catch (err) {
		logger.error('Could not read the rules, holding the call', {
			workspaceId,
			integrationId: input.integrationId,
			door: input.door,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return { answer: 'hold', text: CANNOT_READ }
	}
}
