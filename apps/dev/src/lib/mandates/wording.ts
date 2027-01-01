import type { ProtectionId } from '@mandat/api'
import { FLOOR_LABELS, MANDATE_TIER_LABELS } from '@maskin/shared'
import type { DecisionCause, GateDecision } from './types'

/**
 * Whenever the gate refuses, holds or asks, the answer to the agent and the record name the cause
 * in one fixed wording: which row, level, floor or default applied (or that no rule permitted it),
 * and who can change it. It changes the words only, never the allow or deny decision.
 */

export interface DecisionWording {
	/** One fixed sentence naming the cause. */
	cause: string
	/** Who can change it. */
	changedBy: string
	/** The two together, what the agent is told. */
	text: string
}

const OWNER = 'An owner or admin of the workspace'

function wordProtection(id: ProtectionId): { cause: string; changedBy: string } {
	switch (id) {
		case 'stopped':
			return {
				cause:
					'This agent is paused, so it cannot send, post, write, book, spend or delete. It can still read and save drafts.',
				changedBy: `${OWNER} can resume it from the access page.`,
			}
		case 'outside_content':
			return {
				cause:
					'This session started from something written outside the workspace, so it cannot send, change, delete or spend on its own.',
				changedBy: `${OWNER} can decide the exact call on its card.`,
			}
		case 'handoff_cap':
			return {
				cause:
					'The agent that started this session may only go this far, and a helper cannot go further than who asked it.',
				changedBy: `${OWNER} can change what the starting agent may do.`,
			}
		case 'daily_cap':
			return {
				cause:
					'This agent reached its limit for this kind of action today, so a person decides the rest of today.',
				changedBy: `${OWNER} can decide each one on its card.`,
			}
		case 'batch_hold':
			return {
				cause: 'This is one batch of more than 10 items, so a person decides it as one.',
				changedBy: `${OWNER} can decide it on its card.`,
			}
		case 'person_only_changes':
			return {
				cause: 'Only a person can change what an agent may do, so an agent cannot change access.',
				changedBy: `${OWNER} can make the change on the access page.`,
			}
	}
}

/** Why a row sent an action to a person, one phrase per limit. The limit is named in the reason. */
const LIMIT_REASONS = {
	amount: 'this action is over its amount limit',
	volume: 'this action is over its daily volume limit',
	action_type: 'this type of action is not one the rule covers',
} as const

function wordCause(cause: DecisionCause, kindLabel: string): { cause: string; changedBy: string } {
	switch (cause.source) {
		case 'not_a_write':
			return { cause: 'This action only reads.', changedBy: 'Nothing needs changing.' }
		case 'read':
			return {
				cause: 'The access level for this tool group is Read, so it cannot write.',
				changedBy: `${OWNER} can change the level in the agent's access settings.`,
			}
		case 'floor':
			return {
				cause: `${FLOOR_LABELS[cause.floorId]} is a fixed rule that always needs a person on the exact text.`,
				changedBy:
					'No setting changes it. Only a change to the product code does, made by the engineering team.',
			}
		case 'own_work':
			return {
				cause: 'This is new work this session created and has not sent, shared or posted.',
				changedBy: 'Nothing needs changing.',
			}
		case 'direct_call':
			return {
				cause: `The rule for ${kindLabel} is ${MANDATE_TIER_LABELS[cause.tier]}, which only works on a saved draft, and this call carried the text directly.`,
				changedBy: `Save the text as a draft object and call again with only its id. ${OWNER} can change the rule.`,
			}
		case 'row': {
			// A rule for every agent keeps the words it always had; a setting for one agent says so.
			const whose = cause.scope === 'agent' ? "This agent's own setting" : 'The rule'
			return {
				cause: cause.limit
					? `${whose} for ${kindLabel} is ${MANDATE_TIER_LABELS[cause.tier]}, but ${LIMIT_REASONS[cause.limit]}, so a person decides.`
					: `${whose} for ${kindLabel} is ${MANDATE_TIER_LABELS[cause.tier]}.`,
				changedBy: `${OWNER} can change the rule in the mandate rules.`,
			}
		}
		case 'level':
			return {
				cause: `The access level for this tool group is ${cause.level === 'draft' ? 'Draft' : 'Full'}.`,
				changedBy: `${OWNER} can change the level in the agent's access settings.`,
			}
		case 'unplaced':
			return {
				cause: 'This write tool is in no tool group yet, so it asks.',
				changedBy: `${OWNER} can place it in a group.`,
			}
		case 'protection':
			return wordProtection(cause.protection)
		case 'tool_rule':
			return {
				cause: 'A rule built into this tool stopped the call.',
				changedBy: 'The refusal says what to do next.',
			}
		case 'flow_stage':
			return {
				cause:
					'The flow this runs in is in pilot, so anything that leaves the company waits for a person.',
				changedBy: `${OWNER} can move the flow to live.`,
			}
		case 'no_rule':
			return {
				cause: 'No rule, level or default permits this action.',
				changedBy: `${OWNER} can add a rule or place the tool in a group.`,
			}
	}
}

/**
 * The fixed wording for one decision. kindLabel is the plain name of the kind the rule is keyed on
 * ("LinkedIn message"); the rows themselves are never named by id in text a person reads.
 */
export function wordDecision(
	decision: GateDecision,
	kindLabel = 'this kind of action',
): DecisionWording {
	const { cause, changedBy } = wordCause(decision.cause, kindLabel)
	const lead =
		decision.outcome === 'refuse'
			? 'Refused, nothing was done.'
			: decision.outcome === 'ask'
				? 'Held for a person: nothing was done until they approve the exact text.'
				: decision.outcome === 'check'
					? 'Held for the check: it goes ahead if the check passes.'
					: 'Allowed.'
	return { cause, changedBy, text: `${lead} ${cause} ${changedBy}` }
}
