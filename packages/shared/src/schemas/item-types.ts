import { z } from 'zod'
import { LIST_CALL_BUILT_IN_OBJECT_TYPES } from './telemetry'

/**
 * Adding an item type from Settings, or from a proposal an agent makes in chat.
 *
 * A type is four entries in the workspace settings: `statuses`, `display_names`,
 * `field_definitions` and `custom_extensions` (the entry is what makes the type show in the
 * create menu and the Items list). The pure functions here decide what those four become, so the
 * web dialog, the server write and the agent's proposal all agree on the id, the clashes and the
 * defaults.
 */

export const ITEM_TYPE_ID_MAX = 50
export const ITEM_TYPE_DEFAULT_STATUSES = ['new', 'active', 'done'] as const

/** Ids that are taken whatever the workspace settings say (built-in and module types). */
export const RESERVED_ITEM_TYPE_IDS: readonly string[] = [
	...LIST_CALL_BUILT_IN_OBJECT_TYPES,
	'agent',
	'actor',
	'comment',
	'extension',
	'file',
	'relationship',
	'skill',
	'trigger',
	'workspace',
]

const propertySchema = z
	.object({
		name: z.string().trim().min(1).max(100),
		type: z.enum(['text', 'number', 'date', 'enum', 'boolean']),
		required: z.boolean().optional(),
		values: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
	})
	.refine((p) => p.type !== 'enum' || (p.values?.length ?? 0) > 0, {
		message: 'An enum property needs at least one value.',
		path: ['values'],
	})

export const itemTypeProposalSchema = z.object({
	name: z.string().trim().min(1).max(ITEM_TYPE_ID_MAX),
	statuses: z.array(z.string().trim().min(1).max(50)).min(1).max(20).optional(),
	properties: z.array(propertySchema).max(30).optional(),
})

export type ItemTypeProposal = z.infer<typeof itemTypeProposalSchema>

export type ItemTypeSettings = {
	statuses?: Record<string, string[]>
	display_names?: Record<string, string>
	field_definitions?: Record<string, unknown[]>
	custom_extensions?: Record<string, { name?: string; types?: string[]; enabled?: boolean }>
}

/** The four settings keys a new type writes. Nothing else in settings is touched. */
export type ItemTypeSettingsPatch = {
	statuses: Record<string, string[]>
	display_names: Record<string, string>
	field_definitions: Record<string, unknown[]>
	custom_extensions: Record<string, { name: string; types: string[]; enabled: boolean }>
}

/** `Product lines` becomes `product_lines`: letters, numbers, underscore, starts with a letter. */
export function itemTypeIdFromName(name: string): string {
	const id = name
		.normalize('NFKD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '')
		.slice(0, ITEM_TYPE_ID_MAX)
		.replace(/_+$/, '')
	return id
}

export type ItemTypePlanError =
	| { code: 'invalid_name'; message: string }
	| { code: 'clash'; message: string }
	| { code: 'invalid_input'; message: string }

export type ItemTypePlan = {
	id: string
	displayName: string
	statuses: string[]
	properties: NonNullable<ItemTypeProposal['properties']>
}

function dedupe(values: string[]): string[] {
	const seen = new Set<string>()
	const out: string[] = []
	for (const v of values) {
		const key = v.toLowerCase()
		if (seen.has(key)) continue
		seen.add(key)
		out.push(v)
	}
	return out
}

/**
 * Says where the clashing type came from and what to do next. An extension or an installed flow
 * (Supplier watch adds a Products one) can have added it, so the person is not left guessing why a
 * name they never used is taken.
 */
function clashHint(id: string, settings: ItemTypeSettings): string {
	const extension = Object.entries(settings.custom_extensions ?? {}).find(
		([extId, ext]) => extId === id || (ext?.types ?? []).includes(id),
	)?.[1]
	if (extension) {
		const label = extension.name ? `the ${extension.name} extension` : 'an extension'
		return extension.enabled === false
			? `It comes from ${label}, which is switched off. Turn it on under Settings, Extensions, or choose another name.`
			: `It comes from ${label}, added by an installed flow or extension. Find it under Item types, or choose another name.`
	}
	if (RESERVED_ITEM_TYPE_IDS.includes(id)) {
		return 'That name is used by a built-in type. Choose another name.'
	}
	return 'Find it under Item types, or choose another name.'
}

/**
 * Checks a proposal against what the workspace already has and returns what would be written.
 * `takenTypeIds` are the ids the caller knows are used (module types, the types the web app lists);
 * the settings keys and the reserved ids are always checked on top.
 */
export function planItemType(
	input: unknown,
	settings: ItemTypeSettings,
	takenTypeIds: readonly string[] = [],
): { ok: true; plan: ItemTypePlan } | { ok: false; error: ItemTypePlanError } {
	const parsed = itemTypeProposalSchema.safeParse(input)
	if (!parsed.success) {
		const issue = parsed.error.issues[0]
		return {
			ok: false,
			error: {
				code: 'invalid_input',
				message: issue ? `${issue.path.join('.') || 'name'}: ${issue.message}` : 'Invalid type.',
			},
		}
	}
	const proposal = parsed.data

	const id = itemTypeIdFromName(proposal.name)
	if (!id || !/^[a-z][a-z0-9_]*$/.test(id)) {
		return {
			ok: false,
			error: {
				code: 'invalid_name',
				message: 'Use a name that starts with a letter and has letters or numbers in it.',
			},
		}
	}

	const used = new Set<string>([
		...RESERVED_ITEM_TYPE_IDS,
		...takenTypeIds,
		...Object.keys(settings.statuses ?? {}),
		...Object.keys(settings.display_names ?? {}),
		...Object.keys(settings.field_definitions ?? {}),
		...Object.values(settings.custom_extensions ?? {}).flatMap((e) => e?.types ?? []),
	])
	const extensionIds = new Set(Object.keys(settings.custom_extensions ?? {}))
	const displayNameTaken = Object.values(settings.display_names ?? {}).some(
		(n) => n.trim().toLowerCase() === proposal.name.toLowerCase(),
	)
	if (used.has(id) || extensionIds.has(id) || displayNameTaken) {
		return {
			ok: false,
			error: {
				code: 'clash',
				message: `An item type called ${proposal.name} already exists. ${clashHint(id, settings)}`,
			},
		}
	}

	const properties = proposal.properties ?? []
	const names = properties.map((p) => p.name.toLowerCase())
	if (new Set(names).size !== names.length) {
		return {
			ok: false,
			error: { code: 'invalid_input', message: 'Two properties have the same name.' },
		}
	}

	return {
		ok: true,
		plan: {
			id,
			displayName: proposal.name,
			statuses: dedupe(proposal.statuses ?? [...ITEM_TYPE_DEFAULT_STATUSES]),
			properties,
		},
	}
}

/**
 * The settings to write for a plan: the stored value of each of the four keys with the new type
 * added. The caller must pass the settings it just read inside the same lock as the write, because
 * a settings write replaces each top-level key whole.
 */
export function applyItemType(
	settings: ItemTypeSettings,
	plan: ItemTypePlan,
): ItemTypeSettingsPatch {
	return {
		statuses: { ...(settings.statuses ?? {}), [plan.id]: plan.statuses },
		display_names: { ...(settings.display_names ?? {}), [plan.id]: plan.displayName },
		field_definitions: {
			...(settings.field_definitions ?? {}),
			...(plan.properties.length > 0
				? {
						[plan.id]: plan.properties.map((p) => ({
							name: p.name,
							type: p.type,
							required: p.required ?? false,
							...(p.type === 'enum' ? { values: p.values } : {}),
						})),
					}
				: {}),
		},
		custom_extensions: {
			...(settings.custom_extensions ?? {}),
			[plan.id]: {
				name: plan.displayName,
				types: [plan.id],
				enabled: true,
			},
		} as ItemTypeSettingsPatch['custom_extensions'],
	}
}
