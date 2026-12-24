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
	/** The type this one is a kind of. It shows and inherits the parent's fields. One parent only. */
	parent_type: z.string().trim().min(1).max(50).optional(),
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
	rule: 'field_cap' | 'link_pair' | 'parent_type'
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

/** The least a field definition must say for a parent to pass it on to its children. */
export interface InheritableField {
	name: string
	type?: string
	required?: boolean
	values?: string[]
}

type FieldDefs = Record<string, InheritableField[]>

/** The parent a type names, or undefined. A type is never its own parent. */
export function parentOf(type: string, rules: TypeRules | undefined): string | undefined {
	const parent = rules?.[type]?.parent_type
	return parent && parent !== type ? parent : undefined
}

/** The types that name `type` as their parent. */
export function childTypesOf(type: string, rules: TypeRules | undefined): string[] {
	return Object.keys(rules ?? {})
		.filter((t) => parentOf(t, rules) === type)
		.sort()
}

/** The chain above a type, nearest first. Stops at a loop so bad stored data cannot hang a write. */
export function ancestorsOf(type: string, rules: TypeRules | undefined): string[] {
	const chain: string[] = []
	let current = parentOf(type, rules)
	while (current && current !== type && !chain.includes(current)) {
		chain.push(current)
		current = parentOf(current, rules)
	}
	return chain
}

/**
 * The fields a type carries: the parent's fields first (they are inherited), then the type's own.
 * A field the child also names is the parent's field: its type and values stay the parent's, and
 * required is on when either side says so, so a child's flags add to the parent's and never lift
 * one. `own` gives the fields a type stores for itself.
 */
export function resolveFields<F extends InheritableField>(
	type: string,
	own: (type: string) => F[],
	rules: TypeRules | undefined,
): { inherited: F[]; own: F[]; all: F[] } {
	const seen = new Set<string>([type])
	const build = (t: string): F[] => {
		const parent = parentOf(t, rules)
		const mine = own(t)
		if (!parent || seen.has(parent)) return mine
		seen.add(parent)
		const fromParent = build(parent)
		const merged = [...fromParent]
		for (const field of mine) {
			const at = merged.findIndex((f) => f.name === field.name)
			const base = merged[at]
			if (at === -1 || !base) merged.push(field)
			else if (field.required && !base.required) merged[at] = { ...base, required: true }
		}
		return merged
	}
	const all = build(type)
	const fromParents = new Set(ancestorsOf(type, rules).flatMap((a) => own(a).map((f) => f.name)))
	return { inherited: all.filter((f) => fromParents.has(f.name)), own: own(type), all }
}

function fieldsOf(defs: FieldDefs | undefined) {
	return (type: string): InheritableField[] => defs?.[type] ?? []
}

/**
 * Refuses a settings change that gives a type more fields than its limit. The count is the type's
 * own fields plus the ones it inherits. A type already over its limit keeps every field it has:
 * only a change that adds a field, its own or one that arrives through its parent, is held to the
 * limit, and a change that removes or edits one is always fine. `rules` are the rules after the
 * change, so an admin can raise a limit and add a field in one save. `beforeRules` are the rules
 * stored before it; they default to `rules`.
 */
export function checkFieldCaps(
	before: Record<string, unknown[]> | undefined,
	after: Record<string, unknown[]> | undefined,
	rules: TypeRules | undefined,
	beforeRules: TypeRules | undefined = rules,
): TypeRuleRefusal[] {
	const refusals: TypeRuleRefusal[] = []
	const beforeFields = fieldsOf(before as FieldDefs | undefined)
	const afterFields = fieldsOf(after as FieldDefs | undefined)
	const types = new Set([...Object.keys(after ?? {}), ...Object.keys(rules ?? {})])
	for (const type of types) {
		const count = resolveFields(type, afterFields, rules).all.length
		const previous = resolveFields(type, beforeFields, beforeRules).all.length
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
 * Refuses a settings change that breaks the parent rules:
 * - a type cannot be its own parent or sit in a loop of parents,
 * - a child cannot lose a field it inherits, and
 * - a type that has children cannot lose a field, change a field's type or drop an enum value,
 *   because its children carry them.
 * The same holds when the parent is changed: the new set of fields must still hold every field the
 * type inherited before. A change that only adds fields is always fine.
 */
export function checkParentTypes(
	before: { field_definitions?: Record<string, unknown[]>; type_rules?: TypeRules },
	after: { field_definitions?: Record<string, unknown[]>; type_rules?: TypeRules },
): TypeRuleRefusal[] {
	const refusals: TypeRuleRefusal[] = []
	const beforeRules = before.type_rules ?? {}
	const afterRules = after.type_rules ?? {}
	const beforeFields = fieldsOf(before.field_definitions as FieldDefs | undefined)
	const afterFields = fieldsOf(after.field_definitions as FieldDefs | undefined)

	for (const type of Object.keys(afterRules)) {
		const parent = parentOf(type, afterRules)
		if (afterRules[type]?.parent_type === type) {
			refusals.push({
				rule: 'parent_type',
				type,
				message: `${type} cannot be its own parent. Pick another parent type.`,
			})
		} else if (parent && ancestorsOf(parent, afterRules).includes(type)) {
			refusals.push({
				rule: 'parent_type',
				type,
				message: `${type} cannot have ${parent} as its parent, because ${parent} is already a kind of ${type}.`,
			})
		}
	}
	if (refusals.length > 0) return refusals

	const types = new Set([
		...Object.keys(beforeRules),
		...Object.keys(before.field_definitions ?? {}),
	])
	for (const type of types) {
		const was = resolveFields(type, beforeFields, beforeRules)
		const now = resolveFields(type, afterFields, afterRules).all
		const hadChildren = childTypesOf(type, beforeRules)
		// What this type must keep: every field if children carry it, else only what it inherits.
		const kept = hadChildren.length > 0 ? was.all : was.inherited
		for (const field of kept) {
			const next = now.find((f) => f.name === field.name)
			const why =
				hadChildren.length > 0
					? `${hadChildren.join(', ')} inherit${hadChildren.length === 1 ? 's' : ''} it`
					: `${type} inherits it from ${ancestorsOf(type, beforeRules)[0]}`
			if (!next) {
				refusals.push({
					rule: 'parent_type',
					type,
					message: `${type} cannot lose the field ${field.name}: ${why}. A change to a parent can only add fields.`,
				})
				continue
			}
			if (field.type && next.type && field.type !== next.type) {
				refusals.push({
					rule: 'parent_type',
					type,
					message: `${type} cannot change the field ${field.name} from ${field.type} to ${next.type}: ${why}.`,
				})
				continue
			}
			const dropped = (field.values ?? []).filter((v) => !(next.values ?? []).includes(v))
			if (dropped.length > 0 && field.type === 'enum') {
				refusals.push({
					rule: 'parent_type',
					type,
					message: `${type} cannot drop the value ${dropped.join(', ')} from the field ${field.name}: ${why}.`,
				})
			}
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
