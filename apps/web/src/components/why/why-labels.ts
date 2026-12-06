import type { GateInitiator, GateOutcomeValue, GateReplayControl } from '@/lib/api'
import { FLOOR_LABELS, type FloorId, MANDATE_TIER_LABELS, type MandateTier } from '@maskin/shared'

/**
 * The words of the Why page. The iOS screen uses the same words (WhyWording.swift).
 * "Not recorded" is what any link the records do not hold reads: never an empty field.
 */
export const NOT_RECORDED = 'Not recorded'

export const OUTCOME_LABEL: Record<GateOutcomeValue, string> = {
	allow: 'Went ahead',
	check: 'Went ahead after the check',
	ask: 'Asked a person',
	refuse: 'Refused',
}

/** Unknown is its own value and never reads as a person. */
export const INITIATOR_LABEL: Record<GateInitiator, string> = {
	person: 'A person',
	routine: 'A routine',
	agent: 'Another agent',
	unknown: 'Unknown (not a person)',
}

export const CONTROL_LABEL: Record<GateReplayControl, string> = {
	level: 'Access level',
	row: 'Rule',
	floor: 'Fixed rule',
	own_work: 'Own work',
	initiator: 'What started it',
	checker: 'Check',
	window: 'Wait window',
}

const RULE_LABEL: Record<string, string> = {
	read: 'The tool group is on Read',
	floor: 'A fixed rule',
	own_work: 'Own work, not yet sent',
	direct_call: 'A rule that only works on a saved draft',
	row: 'A rule row',
	level: 'The access level',
	unplaced: 'The tool is in no group',
	no_rule: 'No rule permits it',
	not_a_write: 'The action only reads',
}

const CHECK_LABEL: Record<string, string> = {
	passed: 'Passed',
	failed: 'Failed',
	not_run: 'Not run',
}

const SHADOW_LABEL: Record<string, string> = {
	pass: 'The checker would have passed it',
	block: 'The checker would have stopped it',
	unknown: 'The checker did not look (daily limit reached)',
}

const DONE_LABEL: Record<string, string> = {
	unverified: 'unverified',
	reported: 'reported by the agent',
	confirmed: 'confirmed by the tool',
	verified: 'verified by a check',
}

export function ruleText(rule: {
	rule: string
	tier: string | null
	floorId: string | null
}): string {
	const base = RULE_LABEL[rule.rule] ?? rule.rule
	if (rule.floorId && rule.floorId in FLOOR_LABELS) {
		return `${base}: ${FLOOR_LABELS[rule.floorId as FloorId]}`
	}
	if (rule.tier && rule.tier in MANDATE_TIER_LABELS) {
		return `${base}: ${MANDATE_TIER_LABELS[rule.tier as MandateTier]}`
	}
	return base
}

export const checkText = (result: string): string => CHECK_LABEL[result] ?? result
export const shadowText = (verdict: string): string => SHADOW_LABEL[verdict] ?? verdict
export const doneText = (done: string): string => DONE_LABEL[done] ?? done

/** A Replay cell: the value in plain words. Initiator and floor values arrive as codes. */
export function replayValue(control: GateReplayControl, value: string): string {
	if (control === 'initiator' && value in INITIATOR_LABEL) {
		return INITIATOR_LABEL[value as GateInitiator]
	}
	if (control === 'floor' && value in FLOOR_LABELS) return FLOOR_LABELS[value as FloorId]
	if (control === 'checker' && value in CHECK_LABEL) return CHECK_LABEL[value] as string
	if (value === 'not recorded') return NOT_RECORDED
	return value
}
