import type { Database, Transaction } from '@maskin/db'
import { objects, workspaces } from '@maskin/db/schema'
import { type TypeRuleRefusal, type TypeRules, checkLinkPair } from '@maskin/shared'
import { and, eq, inArray } from 'drizzle-orm'

/** The workspace's per-type rules. A workspace with none (or no row) has no restriction. */
export async function loadTypeRules(
	db: Database | Transaction,
	workspaceId: string,
): Promise<TypeRules> {
	const [row] = await db
		.select({ settings: workspaces.settings })
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.limit(1)
	const rules = (row?.settings as { type_rules?: TypeRules } | null | undefined)?.type_rules
	return rules ?? {}
}

/**
 * Checks each wanted link against the source type's allowed link types. Only links between two
 * objects are held to it: a file, chat or session at either end has no type to list. Ids that are
 * not found in the workspace are skipped, the route has already answered 404 for those.
 */
export async function checkLinksAgainstTypeRules(
	db: Database | Transaction,
	workspaceId: string,
	links: ReadonlyArray<{ sourceId: string; targetId: string; type: string }>,
	/** Types of objects the caller has just made and not yet saved, by id. */
	knownTypes: ReadonlyMap<string, string> = new Map(),
	/** The workspace's rules, when the caller has the settings in hand already. */
	loadedRules?: TypeRules,
): Promise<TypeRuleRefusal[]> {
	if (links.length === 0) return []
	const rules = loadedRules ?? (await loadTypeRules(db, workspaceId))
	// Nothing lists allowed links: skip the type lookup.
	if (!Object.values(rules).some((r) => (r.allowed_link_types?.length ?? 0) > 0)) return []

	const idsToLookUp = [
		...new Set(links.flatMap((l) => [l.sourceId, l.targetId]).filter((id) => !knownTypes.has(id))),
	]
	const typeById = new Map(knownTypes)
	if (idsToLookUp.length > 0) {
		const rows = await db
			.select({ id: objects.id, type: objects.type })
			.from(objects)
			.where(and(eq(objects.workspaceId, workspaceId), inArray(objects.id, idsToLookUp)))
		for (const r of rows) typeById.set(r.id, r.type)
	}

	const refusals: TypeRuleRefusal[] = []
	for (const link of links) {
		const sourceType = typeById.get(link.sourceId)
		const targetType = typeById.get(link.targetId)
		if (!sourceType || !targetType) continue
		const refusal = checkLinkPair(sourceType, targetType, link.type, rules)
		if (refusal) refusals.push(refusal)
	}
	return refusals
}
