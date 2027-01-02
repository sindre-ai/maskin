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
		case 'row':
			return {
				cause: cause.limit
					? `The rule for ${kindLabel} is ${MANDATE_TIER_LABELS[cause.tier]}, but this action is over its ${cause.limit === 'amount' ? 'amount' : 'daily volume'} limit, so a person decides.`
					: `The rule for ${kindLabel} is ${MANDATE_TIER_LABELS[cause.tier]}.`,
				changedBy: `${OWNER} can change the rule in the mandate rules.`,
			}
		case 'level':
			return {
				cause: `The access level for this tool group is ${cause.level === 'draft' ? 'Draft' : 'Full'}.`,
				changedBy: `${OWNER} can change the level in the agent's access settings.`,
			}
		case 'colour':
			return {
				cause:
					cause.colour === 'red'
						? 'A decision linked to this action is rated red, so a person decides.'
						: 'A decision linked to this action is rated amber, so it goes ahead only after the check.',
				changedBy:
					'Rate the decision again in Protokol, or ask an owner or admin of the workspace to switch the colour rule off.',
			}
		case 'unplaced':
			return {
				cause: 'This write tool is in no tool group yet, so it asks.',
				changedBy: `${OWNER} can place it in a group.`,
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
