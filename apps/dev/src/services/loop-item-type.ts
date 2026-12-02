import type { Transaction } from '@maskin/db'
import { workspaces } from '@maskin/db/schema'
import { getAllModules } from '@maskin/module-sdk'
import {
	type ItemTypeProposal,
	type ItemTypeSettings,
	applyItemType,
	itemTypeIdFromName,
	planItemType,
	workspaceSettingsSchema,
} from '@maskin/shared'
import { eq } from 'drizzle-orm'
import { recordEvent } from '../lib/events/record-event'
import { logger } from '../lib/logger'

/** Every type id the workspace settings already name, from any of the four type entries. */
function takenTypeIds(settings: ItemTypeSettings): Set<string> {
	return new Set([
		...Object.keys(settings.statuses ?? {}),
		...Object.keys(settings.display_names ?? {}),
		...Object.keys(settings.field_definitions ?? {}),
		...Object.values(settings.custom_extensions ?? {}).flatMap((e) => e?.types ?? []),
		...Object.keys(settings.custom_extensions ?? {}),
	])
}

/**
 * Adds the item type a marketplace flow ships (for example Products) to the workspace, inside the
 * install transaction. The type is added only when the workspace has no such type yet: an id that is
 * already there, in singular or plural form, or a name that clashes, leaves the workspace as it is.
 * An existing type is never changed, and uninstall and version pushes never remove one, because it
 * holds user data. Returns the new type id, or null when nothing was added.
 *
 * Re-reads the stored settings under a row lock and writes only the four type entries, the same way
 * POST /api/workspaces/:id/item-types does, so a concurrent settings edit is not lost.
 */
export async function ensureLoopItemType(
	tx: Transaction,
	params: { workspaceId: string; actorId: string; proposal: ItemTypeProposal },
): Promise<string | null> {
	const { workspaceId, actorId, proposal } = params

	const [row] = await tx
		.select({ settings: workspaces.settings })
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.for('update')
		.limit(1)
	if (!row) return null

	const stored = (row.settings ?? {}) as Record<string, unknown>
	const defaults = workspaceSettingsSchema.parse({})
	// A row written before a key existed has no entry for it. Start from the default, so adding a
	// type never leaves the built-in types without statuses.
	const current: ItemTypeSettings = {
		statuses: (stored.statuses as ItemTypeSettings['statuses']) ?? defaults.statuses,
		display_names:
			(stored.display_names as ItemTypeSettings['display_names']) ?? defaults.display_names,
		field_definitions:
			(stored.field_definitions as ItemTypeSettings['field_definitions']) ??
			defaults.field_definitions,
		custom_extensions: stored.custom_extensions as ItemTypeSettings['custom_extensions'],
	}

	const id = itemTypeIdFromName(proposal.name)
	const taken = takenTypeIds(current)
	const singular = id.endsWith('s') ? id.slice(0, -1) : id
	if ([id, singular, `${singular}s`].some((candidate) => taken.has(candidate))) {
		logger.info('Marketplace flow item type already in the workspace, left as is', {
			workspaceId,
			typeId: id,
		})
		return null
	}

	const moduleTypeIds = getAllModules().flatMap((m) => m.objectTypes.map((t) => t.type))
	const planned = planItemType(proposal, current, moduleTypeIds)
	if (!planned.ok) {
		logger.warn('Marketplace flow item type not added', {
			workspaceId,
			typeId: id,
			reason: planned.error.message,
		})
		return null
	}

	await tx
		.update(workspaces)
		.set({
			settings: { ...stored, ...applyItemType(current, planned.plan) },
			updatedAt: new Date(),
		})
		.where(eq(workspaces.id, workspaceId))
	await recordEvent(tx, {
		workspaceId,
		actorId,
		action: 'updated',
		entityType: 'workspace',
		entityId: workspaceId,
		data: {
			item_type_added: planned.plan.id,
			changed_settings_keys: [
				'statuses',
				'display_names',
				'field_definitions',
				'custom_extensions',
			],
		},
	})
	return planned.plan.id
}
