import type { GateInitiator, GateOutcomeValue, GateReplayControl } from '@/lib/api'
import i18n from '@/lib/i18n'
import { FLOOR_LABELS, type FloorId, MANDATE_TIER_LABELS, type MandateTier } from '@maskin/shared'

const tx = (key: string): string => i18n.t(key, { ns: 'leftovers' })

// A code the records send, shown in plain words. A code with no wording shows as it came.
function word(map: Record<string, string>, code: string): string {
	const key = map[code]
	return key ? tx(key) : code
}

/**
 * The words of the Why page. The iOS screen uses the same words (WhyWording.swift).
 * "Not recorded" is what any link the records do not hold reads: never an empty field.
 * The maps hold wording keys and are read when the text is shown, so a language change applies.
 */
export const notRecorded = (): string => tx('home.why.notRecorded')

const OUTCOME_KEY: Record<GateOutcomeValue, string> = {
	allow: 'home.why.outcome.allow',
	check: 'home.why.outcome.check',
	ask: 'home.why.outcome.ask',
	refuse: 'home.why.outcome.refuse',
}

/** Unknown is its own value and never reads as a person. */
const INITIATOR_KEY: Record<GateInitiator, string> = {
	person: 'home.why.initiator.person',
	routine: 'home.why.initiator.routine',
	agent: 'home.why.initiator.agent',
	unknown: 'home.why.initiator.unknown',
}

const CONTROL_KEY: Record<GateReplayControl, string> = {
	level: 'home.why.control.level',
	row: 'home.why.control.row',
	floor: 'home.why.control.floor',
	own_work: 'home.why.control.ownWork',
	initiator: 'home.why.control.initiator',
	checker: 'home.why.control.checker',
	window: 'home.why.control.window',
}

const RULE_KEY: Record<string, string> = {
	read: 'home.why.rule.read',
	floor: 'home.why.rule.floor',
	own_work: 'home.why.rule.ownWork',
	direct_call: 'home.why.rule.directCall',
	row: 'home.why.rule.row',
	level: 'home.why.rule.level',
	unplaced: 'home.why.rule.unplaced',
	no_rule: 'home.why.rule.noRule',
	not_a_write: 'home.why.rule.notAWrite',
}

const CHECK_KEY: Record<string, string> = {
	passed: 'home.why.check.passed',
	failed: 'home.why.check.failed',
	not_run: 'home.why.check.notRun',
}

const SHADOW_KEY: Record<string, string> = {
	pass: 'home.why.shadow.pass',
	block: 'home.why.shadow.block',
	unknown: 'home.why.shadow.unknown',
}

const DONE_KEY: Record<string, string> = {
	unverified: 'home.why.done.unverified',
	reported: 'home.why.done.reported',
	confirmed: 'home.why.done.confirmed',
	verified: 'home.why.done.verified',
}

export const outcomeLabel = (outcome: GateOutcomeValue): string => word(OUTCOME_KEY, outcome)
export const initiatorLabel = (initiator: GateInitiator): string => word(INITIATOR_KEY, initiator)
export const controlLabel = (control: GateReplayControl): string => word(CONTROL_KEY, control)

export function ruleText(rule: {
	rule: string
	tier: string | null
	floorId: string | null
}): string {
	const base = word(RULE_KEY, rule.rule)
	if (rule.floorId && rule.floorId in FLOOR_LABELS) {
		return `${base}: ${FLOOR_LABELS[rule.floorId as FloorId]}`
	}
	if (rule.tier && rule.tier in MANDATE_TIER_LABELS) {
		return `${base}: ${MANDATE_TIER_LABELS[rule.tier as MandateTier]}`
	}
	return base
}

export const checkText = (result: string): string => word(CHECK_KEY, result)
export const shadowText = (verdict: string): string => word(SHADOW_KEY, verdict)
export const doneText = (done: string): string => word(DONE_KEY, done)

/** A Replay cell: the value in plain words. Initiator and floor values arrive as codes. */
export function replayValue(control: GateReplayControl, value: string): string {
	if (control === 'initiator' && value in INITIATOR_KEY) {
		return initiatorLabel(value as GateInitiator)
	}
	if (control === 'floor' && value in FLOOR_LABELS) return FLOOR_LABELS[value as FloorId]
	if (control === 'checker' && value in CHECK_KEY) return checkText(value)
	if (value === 'not recorded') return notRecorded()
	return value
}
