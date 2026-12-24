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
