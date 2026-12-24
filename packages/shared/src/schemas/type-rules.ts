import { z } from 'zod'

/**
 * What an item type says about itself in the workspace settings (`type_rules`, keyed by type id).
 * The description and the agent rule are text for agents to pick a type by. The server enforces
 * only the field limit and the allowed link types.
 */

/** A type may carry this many fields unless its own limit says otherwise. */
export const DEFAULT_FIELD_CAP = 15

/** Links the system writes itself. They are never held to a type's allowed link types. */
export const SYSTEM_LINK_TYPES: readonly string[] = ['in_loop', 'attached', 'produced_by']

export const TYPE_DESCRIPTION_MAX = 400
export const TYPE_AGENT_RULE_MAX = 1000

export const typeRuleSchema = z.object({
	description: z.string().trim().max(TYPE_DESCRIPTION_MAX).optional(),
	agent_rule: z.string().trim().max(TYPE_AGENT_RULE_MAX).optional(),
	field_cap: z.number().int().min(1).max(200).optional(),
	/** Types this type may link to. Missing or empty means any type. */
	allowed_link_types: z.array(z.string().trim().min(1).max(50)).max(50).optional(),
})

export type TypeRule = z.infer<typeof typeRuleSchema>
export type TypeRules = Record<string, TypeRule>

/** Plain descriptions of the built-in types, used until a workspace writes its own. */
export const BUILT_IN_TYPE_DESCRIPTIONS: Readonly<Record<string, string>> = {
	bet: 'A shaped, time-boxed outcome the team commits to. Use it for work with a goal, an appetite and a verdict at the end.',
	company:
		'An organisation we deal with: a customer, prospect, partner or supplier. Use it for the organisation itself, not the people in it.',
	contact:
		'A person we deal with, at a company or on their own. Use it for who to talk to, not for the organisation.',
	content:
		'A piece we write and publish, such as a post, article or email. Use it for the text and where it goes, not for the plan to write it.',
	event:
		'Something that happens at a set time, such as a webinar, a launch or a deadline. Use it for the occasion, not for the work leading up to it.',
	insight:
		'A signal worth keeping: something a customer said, a bug seen or a pattern spotted. Use it for what was observed, before anyone decides what to do.',
	knowledge:
		'Shared reference everyone reads to get context: facts, how things work and decisions already made. Not for to-dos or one-day status notes.',
	loop: 'A flow: a named process the team runs again and again, with its agents, triggers and targets. Use it for the process, not for one piece of work inside it.',
	meeting:
		'A conversation that took place or is booked, with its notes and what was decided. Use it for the meeting itself, not for follow-up work.',
	target:
		'A number we steer by, such as reply rate or pipeline, with its current value. Use it for a measure, not for a goal with a deadline.',
	task: 'One piece of work with one owner and one clear outcome. Use it for something to do, fix or decide.',
}

export type TypeRuleRefusal = {
	rule: 'field_cap' | 'link_pair'
	/** The type the refusal is about: the one that got too many fields, or the link's source. */
	type: string
	message: string
}

/** The description to show for a type: the workspace's own, else the built-in one. */
export function describeType(type: string, rules: TypeRules | undefined): string | undefined {
	const own = rules?.[type]?.description?.trim()
	return own || BUILT_IN_TYPE_DESCRIPTIONS[type]
}

export function fieldCapFor(type: string, rules: TypeRules | undefined): number {
	return rules?.[type]?.field_cap ?? DEFAULT_FIELD_CAP
}

/**
 * Refuses a settings change that gives a type more fields than its limit. A type already over its
 * limit keeps every field it has: only a change that adds a field is held to the limit, and a
 * change that removes or edits one is always fine. `rules` are the rules after the change, so an
 * admin can raise a limit and add a field in one save.
 */
export function checkFieldCaps(
	before: Record<string, unknown[]> | undefined,
	after: Record<string, unknown[]> | undefined,
	rules: TypeRules | undefined,
): TypeRuleRefusal[] {
	const refusals: TypeRuleRefusal[] = []
	for (const [type, fields] of Object.entries(after ?? {})) {
		const count = fields.length
		const previous = before?.[type]?.length ?? 0
		const cap = fieldCapFor(type, rules)
		if (count > previous && count > cap) {
			refusals.push({
				rule: 'field_cap',
				type,
				message: `${type} can have at most ${cap} fields and would have ${count}. Remove a field or raise the limit for ${type} in the type settings.`,
			})
		}
	}
	return refusals
}

/**
 * Refuses a link from a type to a type it may not link to. The source type's list decides, an empty
 * list means any type, and the links the system writes itself are never checked.
 */
export function checkLinkPair(
	sourceType: string,
	targetType: string,
	linkType: string,
	rules: TypeRules | undefined,
): TypeRuleRefusal | null {
	if (SYSTEM_LINK_TYPES.includes(linkType)) return null
	const allowed = rules?.[sourceType]?.allowed_link_types
	if (!allowed || allowed.length === 0) return null
	if (allowed.includes(targetType)) return null
	return {
		rule: 'link_pair',
		type: sourceType,
		message: `link from ${sourceType} to ${targetType} not allowed, allowed: ${allowed.join(', ')}`,
	}
}
