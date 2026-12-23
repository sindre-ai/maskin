import {
	type FieldDefinition,
	getAllModules,
	getEnabledModuleIds,
	getModuleDefaultSettings,
} from '@maskin/module-sdk'
import { createApiError } from '@maskin/shared'

/**
 * Type rules checked on a write: a required field is not left empty, and a value written to an
 * enum field is on the field's list. One function, called from create, update and bulk update.
 * It is never called from the card-tap status path or the change-type route.
 *
 * A write is only checked on the fields it sets. Old rows are never refused, and a status-only
 * change sets no field, so it is never checked.
 */

export type TypeRule = 'required_field' | 'enum_value'

export interface TypeRuleViolation {
	rule: TypeRule
	/** The metadata field name, without the 'metadata.' prefix. */
	field: string
	message: string
	/** Enum only: the allowed values. */
	allowed?: string[]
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

/**
 * The field definitions that apply to a type. What the workspace stored for the type wins. A type
 * the workspace never stored fields for (knowledge, in most workspaces) gets the defaults of the
 * extensions it has enabled, so the extension's own rules (summary is required) hold without a
 * settings change.
 */
export function effectiveFieldDefinitions(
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

function isEmpty(value: unknown): boolean {
	if (value === undefined || value === null) return true
	if (typeof value === 'string') return value.trim() === ''
	if (Array.isArray(value)) return value.length === 0
	return false
}

/**
 * Check one write against the type's rules. `metadata` is what the write sets (undefined when it
 * sets none). On create every required field must be present and not empty. On update only a field
 * the write sets is checked: it must not be set empty, and an enum value must be on the list.
 */
export function checkTypeRules(input: {
	type: string
	settings: Record<string, unknown> | null | undefined
	metadata: Record<string, unknown> | undefined
	mode: 'create' | 'update'
}): TypeRuleViolation[] {
	const { type, settings, mode } = input
	if (mode === 'update' && input.metadata === undefined) return []
	const metadata = input.metadata ?? {}
	const violations: TypeRuleViolation[] = []

	for (const def of effectiveFieldDefinitions(settings, type)) {
		const touched = Object.hasOwn(metadata, def.name)
		if (mode === 'update' && !touched) continue
		const value = metadata[def.name]

		if (def.required && isEmpty(value)) {
			violations.push({
				rule: 'required_field',
				field: def.name,
				message: `${def.name} is required for ${type}`,
			})
			continue
		}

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
