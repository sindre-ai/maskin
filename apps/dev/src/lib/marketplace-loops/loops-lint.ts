// Checks every marketplace flow template must pass, kept as plain functions so a script (pnpm
// loops:lint) and a test run the same code over the same seed configs.
//
// 1. Close statuses: every object type a template's event triggers or extensions work on needs a
//    list of statuses that count as done, either from the built-in table or from the template's
//    own closedStatuses. Without one the flow's closed counts stay at zero for that type.
// 2. Skills: every skill a template's prompts tell an agent to load must exist, either shipped in
//    the same bundle or seeded in every workspace.

import { TERMINAL_STATUSES_BY_TYPE } from '@maskin/shared'
import { getActorData, getSkillData, getTriggerData } from './loop-data'
import type { MarketplaceLoopSeedConfig } from './loop-data'

/** Event actions that are about an object row. Other actions (received, ready) are provider events. */
const OBJECT_EVENT_ACTIONS = new Set([
	'created',
	'updated',
	'status_changed',
	'commented',
	'deleted',
])

const SKILL_NAME = '[a-z][a-z0-9]*(?:-[a-z0-9]+)+'
// "the foo-bar skill", "**foo-bar** skill" and "skill foo-bar" / "skill named foo-bar".
const SKILL_BEFORE_WORD = new RegExp(`(${SKILL_NAME})\\*{0,2}\\s+skill\\b`, 'g')
const SKILL_AFTER_WORD = new RegExp(
	`\\bskills?\\s+(?:named\\s+|called\\s+)?\\*{0,2}(${SKILL_NAME})`,
	'g',
)

/** The skill names a piece of prompt text tells an agent to use. */
export function referencedSkillNames(text: string): string[] {
	const names = new Set<string>()
	for (const re of [SKILL_BEFORE_WORD, SKILL_AFTER_WORD]) {
		re.lastIndex = 0
		for (const m of text.matchAll(re)) if (m[1]) names.add(m[1])
	}
	return [...names]
}

export interface LoopsLintInput {
	configs: readonly MarketplaceLoopSeedConfig[]
	/** Skills every workspace has from the start (seeded defaults), by name. */
	platformSkillNames: ReadonlySet<string>
}

/** One line per problem, naming the template. Empty when everything passes. */
export function lintMarketplaceLoops({ configs, platformSkillNames }: LoopsLintInput): string[] {
	const problems: string[] = []
	for (const config of configs) {
		const slug = config.loop.slug
		const settings = config.loop.settings

		const types = new Set<string>()
		for (const id of config.triggerIds) {
			const trigger = getTriggerData(id)
			const cfg = (trigger.config ?? {}) as { entity_type?: unknown; action?: unknown }
			if (
				trigger.type === 'event' &&
				typeof cfg.entity_type === 'string' &&
				!cfg.entity_type.includes('.') &&
				typeof cfg.action === 'string' &&
				OBJECT_EVENT_ACTIONS.has(cfg.action)
			) {
				types.add(cfg.entity_type)
			}
		}
		for (const extension of settings?.extensions ?? []) {
			for (const objectType of extension.objectTypes) types.add(objectType.type)
		}
		for (const type of [...types].sort()) {
			const shipped = settings?.closedStatuses?.[type]
			if (!shipped?.length && !TERMINAL_STATUSES_BY_TYPE[type]) {
				problems.push(
					`${slug}: object type '${type}' has no close statuses. Add closedStatuses.${type} to the template's settings.`,
				)
			}
		}
		for (const [type, statuses] of Object.entries(settings?.closedStatuses ?? {})) {
			const known = (settings?.extensions ?? [])
				.flatMap((e) => e.objectTypes)
				.find((t) => t.type === type)
			const bad = known ? statuses.filter((s) => !known.statuses.includes(s)) : []
			if (bad.length > 0) {
				problems.push(
					`${slug}: closedStatuses.${type} names status(es) the shipped type does not have: ${bad.join(', ')}.`,
				)
			}
		}

		const shippedSkills = new Set<string>()
		for (const id of config.skillIds) {
			const name = getSkillData(id).name
			if (name) shippedSkills.add(name)
		}
		const prompts: Array<{ where: string; text: string }> = []
		for (const id of config.triggerIds) {
			const trigger = getTriggerData(id)
			prompts.push({ where: `trigger '${trigger.name}'`, text: trigger.actionPrompt ?? '' })
		}
		for (const id of config.actorIds) {
			const actor = getActorData(id)
			prompts.push({ where: `agent '${actor.name}'`, text: actor.systemPrompt ?? '' })
		}
		for (const { where, text } of prompts) {
			for (const name of referencedSkillNames(text)) {
				if (!shippedSkills.has(name) && !platformSkillNames.has(name)) {
					problems.push(
						`${slug}: ${where} names skill '${name}', which the bundle does not ship and no workspace is seeded with.`,
					)
				}
			}
		}
	}
	return problems
}
