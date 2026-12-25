/**
 * Mandat: one access system for agents. Not open source: see ../../LICENSE. The host app (apps/dev)
 * reaches it through this file only, and it never imports the host.
 */
export {
	GRANT_RUNGS,
	GRANT_RUNG_LABELS,
	type Grant,
	type GrantContext,
	type GrantRow,
	type GrantView,
	type GroupLevelLike,
	OBJECT_WRITE_CAPABILITY,
	STATUS_CHANGE_CAPABILITY,
	accessFromView,
	grantsFromToday,
	levelOfRung,
	objectWriteRung,
	rungOfAccess,
	rungOfLevel,
	viewGrants,
} from './grants'
export { RUNG_ABOVE_TEXT, buildGrantsLine } from './grants-line'
export { loadCapabilityGrants } from './store'
export {
	AUDIENCE_LABEL,
	AUDIENCE_PHRASE,
	INITIATOR_LABEL,
	INITIATOR_PHRASE,
	type RuleFacts,
	ruleSentence,
} from './rule-sentence'
export {
	BATCH_HELD_OVER,
	type CapabilityTag,
	DAILY_COUNT_CAPS,
	PROTECTION_IDS,
	type ProtectionEffect,
	type ProtectionFacts,
	type ProtectionId,
	type ProtectionMode,
	type ProtectionResult,
	SHADOW_DECIDE_BY_DAYS,
	applyProtections,
	decideByDate,
	defaultModes,
	directCallOutcome,
	lowerRung,
	outsideContentCeiling,
	rungOfOutcome,
} from './resolver'
