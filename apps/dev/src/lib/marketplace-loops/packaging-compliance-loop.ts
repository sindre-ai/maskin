// Shared constants for the Packaging compliance marketplace bundle (slug packaging-compliance-loop).
//
// The bundle contains the Packaging Compliance Manager, plus every trigger and skill attached to it.
// Its snapshot data is written to be workspace-neutral and lives in data/packaging-compliance-*.json.
// No system is connected and no extension ships: the input is one uploaded CSV or Excel sheet, and
// the agent keeps its register and Rules page as plain knowledge pages. The installer lists the
// official rule pages to watch on the Rules page after install.
//
// Exported so the seed config and its tests can share the exact same shape.
// Snapshot helpers live in ./loop-snapshot; snapshot data in ./loop-data.

import {
	PACKAGING_COMPLIANCE_LOOP_ACTOR_MANAGER,
	PACKAGING_COMPLIANCE_LOOP_BODY,
	PACKAGING_COMPLIANCE_LOOP_NAME,
	PACKAGING_COMPLIANCE_LOOP_SLUG,
	PACKAGING_COMPLIANCE_LOOP_USE_CASE,
	PACKAGING_COMPLIANCE_LOOP_VERSION,
} from '@maskin/shared'
import { skillIdsForActor, triggerIdsForActor } from './loop-data'
import type { LoopSettings } from './loop-settings'

// What the flow page shows beside the tabs. No targets ship: no bundled trigger keeps a target's
// actual current under a fixed label.
const PACKAGING_COMPLIANCE_LOOP_SETTINGS: LoopSettings = {
	entryCondition:
		'A packaging sheet (CSV or Excel) is uploaded to the flow, or the weekly sweep time arrives and the Rules page lists at least one official source.',
	closeCondition:
		'Every packaging type is in the register with one class (data gap, supplier request or declaration draft), and every draft is sent or signed by a person or dropped.',
	tags: ['Compliance'],
}

export const PACKAGING_COMPLIANCE_LOOP = {
	slug: PACKAGING_COMPLIANCE_LOOP_SLUG,
	name: PACKAGING_COMPLIANCE_LOOP_NAME,
	version: PACKAGING_COMPLIANCE_LOOP_VERSION,
	useCase: PACKAGING_COMPLIANCE_LOOP_USE_CASE,
	settings: PACKAGING_COMPLIANCE_LOOP_SETTINGS,
	description:
		'Keeps packaging paperwork current from one uploaded sheet: a register, draft supplier requests and declarations, and a weekly rule watch.',
	body: PACKAGING_COMPLIANCE_LOOP_BODY,
} as const

export const PACKAGING_COMPLIANCE_ACTOR_IDS = [PACKAGING_COMPLIANCE_LOOP_ACTOR_MANAGER] as const

export const PACKAGING_COMPLIANCE_TRIGGER_IDS: readonly string[] =
	PACKAGING_COMPLIANCE_ACTOR_IDS.flatMap(triggerIdsForActor)

export const PACKAGING_COMPLIANCE_SKILL_IDS: readonly string[] = [
	...new Set(PACKAGING_COMPLIANCE_ACTOR_IDS.flatMap(skillIdsForActor)),
]
