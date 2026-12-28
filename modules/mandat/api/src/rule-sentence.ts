import type { MandateAudience, MandateInitiator, MandateTier } from '@maskin/shared'

/**
 * The one sentence for a rule: who it covers, what the agent does, on what, to whom, when who
 * started it, and the caps. The Who may sheet and the For You cards both print this text, so a
 * person reads the same words in both places. Pure: it names only enums, a label and two numbers,
 * so no customer text can reach it.
 */

export interface RuleFacts {
	/** The agent's name, or null for a rule that covers every agent. */
	agentName: string | null
	/** The words for the capability, for example Email or LinkedIn post. */
	kindLabel: string
	tier: MandateTier
	audience: MandateAudience | null
	initiator: MandateInitiator | null
	maxAmount?: number | null
	maxPerDay?: number | null
	/** The action types the rule covers. Null or empty covers every type. */
	actionTypes?: readonly string[] | null
}

const TIER_PHRASE: Record<MandateTier, string> = {
	ask: 'asks a person first on',
	check_then_do: 'does it once a check passes on',
	do_and_tell: 'does it and tells a person afterwards on',
}

export const AUDIENCE_PHRASE: Record<MandateAudience, string> = {
	internal: 'inside the workspace',
	existing_thread: 'on a thread the person already wrote in',
	warm_contact: 'to someone we already know',
	first_contact: 'to someone new',
	public: 'in public',
}

export const INITIATOR_PHRASE: Record<MandateInitiator, string> = {
	person: 'when a person started the run',
	routine: 'when a routine started the run',
	agent: 'when another agent started the run',
	unknown: 'when it is not known what started the run',
}

export const AUDIENCE_LABEL: Record<MandateAudience, string> = {
	internal: 'Inside the workspace',
	existing_thread: 'An existing thread',
	warm_contact: 'Someone we know',
	first_contact: 'Someone new',
	public: 'In public',
}

export const INITIATOR_LABEL: Record<MandateInitiator, string> = {
	person: 'A person',
	routine: 'A routine',
	agent: 'Another agent',
	unknown: 'Not known',
}

function joinWords(words: readonly string[]): string {
	if (words.length <= 1) return words.join('')
	return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`
}

/** One sentence for one rule. Plain words, ends with a full stop. */
export function ruleSentence(f: RuleFacts): string {
	const who = f.agentName ?? 'Every agent'
	const parts = [`${who} ${TIER_PHRASE[f.tier]} ${f.kindLabel}`]
	if (f.audience) parts.push(AUDIENCE_PHRASE[f.audience])
	if (f.initiator) parts.push(INITIATOR_PHRASE[f.initiator])
	const caps: string[] = []
	if (f.maxAmount != null) caps.push(`up to ${f.maxAmount} each`)
	if (f.maxPerDay != null) caps.push(`up to ${f.maxPerDay} a day`)
	if (caps.length > 0) parts.push(caps.join(', '))
	if (f.actionTypes && f.actionTypes.length > 0) {
		parts.push(`only for ${joinWords(f.actionTypes)}, anything else asks a person`)
	}
	return `${parts.join(', ')}.`
}
