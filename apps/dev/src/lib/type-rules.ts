import {
	type FieldDefinition,
	getAllModules,
	getEnabledModuleIds,
	getModuleDefaultSettings,
} from '@maskin/module-sdk'
import {
	type TypeRules,
	createApiError,
	findBetGoalViolations,
	resolveFields,
} from '@maskin/shared'

/**
 * Type rules checked on a write: a required field is not left empty, a value written to an
 * enum field is on the field's list, and a field that is required to validate is there when the
 * page moves to validated. One function, called from create, update and bulk update. It is never
 * called from the card-tap status path or the change-type route.
 *
 * A write is only checked on the fields it sets. Old rows are never refused, and a status-only
 * change sets no field, so it is only checked for the move to validated.
 */

export type TypeRule = 'required_field' | 'enum_value' | 'required_to_validate' | 'bet_goal'

export interface TypeRuleViolation {
	rule: TypeRule
	/** The metadata field name, without the 'metadata.' prefix. */
	field: string
	message: string
	/** Enum only: the allowed values. */
	allowed?: string[]
}

/**
 * Fields that are not refused when missing on create. The write goes through with a warning, and
 * the move to the named status is refused until the field is there (Sebastian, 23 Dec 2026).
 * Writes that do not touch status are never checked on these fields.
 */
const REQUIRED_TO_VALIDATE: Record<string, { status: string; fields: string[] }> = {
	knowledge: { status: 'validated', fields: ['summary'] },
}

/**
 * Enum fields whose list is for the screen only: a write is never refused for the value. Knowledge
 * confidence is free text in practice ("medium: bank and Stripe read live"), because the way of
 * working asks for a reason beside the level.
 */
const UNCHECKED_ENUM_FIELDS: Record<string, string[]> = {
	knowledge: ['confidence'],
}

/**
 * Enum fields matched ignoring case, hyphens, underscores and spaces. A match is saved with the
 * listed spelling ("how-we-sell" is saved as "How we sell"). A value that matches nothing is
 * refused as for any enum.
 */
const LOOSE_ENUM_FIELDS: Record<string, string[]> = {
	knowledge: ['category'],
}

/** Core types the product ships besides the ones modules provide. Everything else is custom. */
const CORE_TYPES = ['insight', 'bet', 'task', 'loop']

/**
 * The type key for a built-in type and the word 'custom' for any other, because a custom type's
 * name is chosen by a customer and could name their business. Used by the refusal event.
 */
export function typeKeyForEvent(type: string): string {
	if (CORE_TYPES.includes(type)) return type
	const moduleTypes = getAllModules().flatMap((m) => m.objectTypes.map((t) => t.type))
	return moduleTypes.includes(type) ? type : 'custom'
}

/** What a type stores for itself: the workspace's own fields, else its extension's defaults. */
function ownFieldDefinitions(
	settings: Record<string, unknown> | null | undefined,
	type: string,
): FieldDefinition[] {
	const stored = (settings?.field_definitions as Record<string, FieldDefinition[]> | undefined)?.[
		type
	]
	if (Array.isArray(stored) && stored.length > 0) return stored
	for (const moduleId of getEnabledModuleIds(settings)) {
		const defaults = getModuleDefaultSettings(moduleId)?.field_definitions?.[type]
		if (defaults?.length) return defaults
	}
	return []
}

/**
 * The field definitions that apply to a type. What the workspace stored for the type wins. A type
 * the workspace never stored fields for (knowledge, in most workspaces) gets the defaults of the
 * extensions it has enabled, so the extension's own rules (summary is required) hold without a
 * settings change. A type with a parent also carries the parent's fields, and a field the parent
 * requires stays required for the child.
 */
export function effectiveFieldDefinitions(
	settings: Record<string, unknown> | null | undefined,
	type: string,
): FieldDefinition[] {
	const rules = settings?.type_rules as TypeRules | undefined
	return resolveFields(type, (t) => ownFieldDefinitions(settings, t), rules).all
}

function looseKey(value: string): string {
	return value.toLowerCase().replace(/[\s_-]+/g, '')
}

/**
 * The write's metadata with each loosely matched enum value (knowledge category) swapped for the
 * exact listed spelling. Returns the same object when nothing changes. A value that matches no
 * listed value, or more than one, is left as sent, so the enum check still refuses it.
 */
export function normalizeLooseEnums<M extends Record<string, unknown>>(input: {
	type: string
	settings: Record<string, unknown> | null | undefined
	metadata: M | undefined
}): M | undefined {
	const { type, metadata } = input
	const fields = LOOSE_ENUM_FIELDS[type]
	if (!metadata || !fields) return metadata
	let result: Record<string, unknown> = metadata
	for (const def of effectiveFieldDefinitions(input.settings, type)) {
		if (!fields.includes(def.name) || def.type !== 'enum' || !def.values?.length) continue
		const value = metadata[def.name]
		if (typeof value !== 'string' || def.values.includes(value)) continue
		const matches = def.values.filter((v) => looseKey(v) === looseKey(value))
		if (matches.length !== 1) continue
		if (result === metadata) result = { ...metadata }
		result[def.name] = matches[0]
	}
	return result as M
}

function isEmpty(value: unknown): boolean {
	if (value === undefined || value === null) return true
	if (typeof value === 'string') return value.trim() === ''
	if (Array.isArray(value)) return value.length === 0
	return false
}

/** The fields of the type that are required to validate and that the type has a definition for. */
function validateGate(
	settings: Record<string, unknown> | null | undefined,
	type: string,
): { status: string; fields: string[] } | null {
	const gate = REQUIRED_TO_VALIDATE[type]
	if (!gate) return null
	const names = new Set(effectiveFieldDefinitions(settings, type).map((d) => d.name))
	const fields = gate.fields.filter((f) => names.has(f))
	return fields.length > 0 ? { status: gate.status, fields } : null
}

/**
 * Check one write against the type's rules. `metadata` is what the write sets (undefined when it
 * sets none). On create every required field must be present and not empty. On update only a field
 * the write sets is checked: it must not be set empty, and an enum value must be on the list.
 *
 * A field that is required to validate (knowledge summary) is never checked on create or update
 * unless the write moves the page to validated: then it must be set by the write or already be on
 * the row (`currentMetadata`). `status` is the status the write sets, `currentStatus` the one the
 * row has now (undefined on create).
 */
export function checkTypeRules(input: {
	type: string
	settings: Record<string, unknown> | null | undefined
	metadata: Record<string, unknown> | undefined
	mode: 'create' | 'update'
	status?: string
	currentStatus?: string
	currentMetadata?: Record<string, unknown> | null
}): TypeRuleViolation[] {
	const { type, settings, mode } = input
	const gate = validateGate(settings, type)
	const violations: TypeRuleViolation[] = []

	const movesToGate = gate && input.status === gate.status && input.currentStatus !== gate.status
	if (gate && movesToGate) {
		const metadata = input.metadata ?? {}
		for (const field of gate.fields) {
			const value = Object.hasOwn(metadata, field)
				? metadata[field]
				: input.currentMetadata?.[field]
			if (isEmpty(value)) {
				violations.push({
					rule: 'required_to_validate',
					field,
					message: `${field} is required to validate`,
				})
			}
		}
	}

	if (mode === 'update' && input.metadata === undefined) return violations
	const metadata = input.metadata ?? {}

	// A bet's deadline and plan are goal fields: a date and a bounded text, whatever the workspace
	// stored for the type (see packages/shared/src/schemas/bet-goal.ts).
	if (type === 'bet') {
		for (const v of findBetGoalViolations(metadata)) {
			violations.push({ rule: 'bet_goal', field: v.field, message: v.message })
		}
	}

	for (const def of effectiveFieldDefinitions(settings, type)) {
		const touched = Object.hasOwn(metadata, def.name)
		if (mode === 'update' && !touched) continue
		if (gate?.fields.includes(def.name)) continue
		const value = metadata[def.name]

		if (def.required && isEmpty(value)) {
			violations.push({
				rule: 'required_field',
				field: def.name,
				message: `${def.name} is required for ${type}`,
			})
			continue
		}

		if (UNCHECKED_ENUM_FIELDS[type]?.includes(def.name)) continue

		if (def.type === 'enum' && def.values?.length && !isEmpty(value)) {
			if (typeof value === 'object') continue
			if (!def.values.includes(String(value))) {
				violations.push({
					rule: 'enum_value',
					field: def.name,
					message: `${def.name} must be one of: ${def.values.join(', ')}`,
					allowed: def.values,
				})
			}
		}
	}
	return violations
}

/**
 * Warnings for a create that was accepted: a field that is required to validate is missing. The
 * write is saved. Empty when the page is created already validated, since that is refused instead.
 */
export function typeRuleWarnings(input: {
	type: string
	settings: Record<string, unknown> | null | undefined
	metadata: Record<string, unknown> | undefined
}): string[] {
	const gate = validateGate(input.settings, input.type)
	if (!gate) return []
	const metadata = input.metadata ?? {}
	return gate.fields
		.filter((field) => isEmpty(metadata[field]))
		.map(
			(field) =>
				`${field} is missing for ${input.type}. The page was saved, but it cannot be set to ${gate.status} until it has a ${field}.`,
		)
}

/** The 400 body for a refused write. Every broken rule is listed, one entry each. */
export function typeRuleRefusal(violations: TypeRuleViolation[]) {
	return createApiError(
		'BAD_REQUEST',
		violations.map((v) => v.message).join('; '),
		violations.map((v) => ({
			field: `metadata.${v.field}`,
			message: v.message,
			...(v.allowed ? { expected: v.allowed.map((a) => `'${a}'`).join(' | ') } : {}),
		})),
		'Nothing was written. Fix the fields named and send the write again.',
	)
}

/** The same refusal as one line, for a per-item result in a bulk call. */
export function typeRuleRefusalLine(violations: TypeRuleViolation[]): string {
	return `${violations.map((v) => v.message).join('; ')}. Nothing was written for this item.`
}
