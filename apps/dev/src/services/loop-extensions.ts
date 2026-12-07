import type { Transaction } from '@maskin/db'
import { workspaces } from '@maskin/db/schema'
import { workspaceSettingsSchema } from '@maskin/shared'
import { eq } from 'drizzle-orm'
import { recordEvent } from '../lib/events/record-event'
import type { ShippedExtension } from '../lib/marketplace-loops/loop-settings'

type Json = Record<string, unknown>

/**
 * The settings keys that adding shipped extensions changes, with their new values, or null when
 * there is nothing to add. An extension is skipped whole when the workspace already has an
 * extension with its id or any object type with the same name as one of its types: what a
 * workspace has stays as it is, so a second install never edits a type people already use.
 */
export function planShippedExtensions(
	stored: Json,
	extensions: readonly ShippedExtension[],
	takenTypeIds: readonly string[] = [],
): { patch: Json; added: string[] } | null {
	const defaults = workspaceSettingsSchema.parse({})
	const statuses = { ...((stored.statuses as Record<string, string[]>) ?? defaults.statuses) }
	const displayNames = {
		...((stored.display_names as Record<string, string>) ?? defaults.display_names),
	}
	const fieldDefs = {
		...((stored.field_definitions as Record<string, unknown[]>) ?? defaults.field_definitions),
	}
	const relTypes = [...((stored.relationship_types as string[]) ?? defaults.relationship_types)]
	const customExtensions = {
		...((stored.custom_extensions as Record<string, unknown>) ?? {}),
	}
	const taken = new Set<string>([
		...takenTypeIds,
		...Object.keys(statuses),
		...Object.keys(displayNames),
		...Object.keys(fieldDefs),
		...Object.values(customExtensions).flatMap((e) => (e as { types?: string[] })?.types ?? []),
	])

	const added: string[] = []
	for (const ext of extensions) {
		if (ext.id in customExtensions) continue
		if (ext.objectTypes.some((t) => taken.has(t.type))) continue
		const extRelTypes: string[] = []
		for (const t of ext.objectTypes) {
			taken.add(t.type)
			statuses[t.type] = t.statuses
			displayNames[t.type] = t.displayName
			if (t.fields && t.fields.length > 0) {
				fieldDefs[t.type] = t.fields.map((f) => ({
					name: f.name,
					type: f.type,
					required: f.required ?? false,
					...(f.type === 'enum' ? { values: f.values } : {}),
				}))
			}
			for (const rt of t.relationshipTypes ?? []) {
				if (!relTypes.includes(rt)) relTypes.push(rt)
				if (!extRelTypes.includes(rt)) extRelTypes.push(rt)
			}
		}
		customExtensions[ext.id] = {
			name: ext.name,
			types: ext.objectTypes.map((t) => t.type),
			enabled: true,
			...(extRelTypes.length > 0 ? { relationship_types: extRelTypes } : {}),
		}
		added.push(ext.id)
	}
	if (added.length === 0) return null
	return {
		added,
		patch: {
			statuses,
			display_names: displayNames,
			field_definitions: fieldDefs,
			relationship_types: relTypes,
			custom_extensions: customExtensions,
		},
	}
}

/**
 * Adds the extensions a flow ships to the workspace, inside the install transaction. The workspace
 * row is locked while its settings are read and written, because a settings write replaces each
 * top-level key whole. Returns the ids of the extensions that were added.
 */
export async function applyShippedExtensions(
	tx: Transaction,
	params: {
		workspaceId: string
		actorId: string
		extensions: readonly ShippedExtension[] | undefined
		takenTypeIds: readonly string[]
	},
): Promise<string[]> {
	const { workspaceId, actorId, extensions, takenTypeIds } = params
	if (!extensions || extensions.length === 0) return []
	const [row] = await tx
		.select({ settings: workspaces.settings })
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.for('update')
		.limit(1)
	if (!row) return []
	const stored = (row.settings ?? {}) as Json
	const plan = planShippedExtensions(stored, extensions, takenTypeIds)
	if (!plan) return []
	await tx
		.update(workspaces)
		.set({ settings: { ...stored, ...plan.patch }, updatedAt: new Date() })
		.where(eq(workspaces.id, workspaceId))
	await recordEvent(tx, {
		workspaceId,
		actorId,
		action: 'updated',
		entityType: 'workspace',
		entityId: workspaceId,
		data: {
			extensions_added: plan.added,
			changed_settings_keys: Object.keys(plan.patch),
		},
	})
	return plan.added
}
