import type { Database } from '@maskin/db'
import { triggers } from '@maskin/db/schema'
import { eq, inArray } from 'drizzle-orm'

/**
 * Pre-enforce safety step. Two different jobs for one agent on the same event must not merge
 * into one run, so every trigger that shares an agent with a sibling on the same transition
 * gets dedup_scope = 'trigger' (one claim per trigger).
 *
 * "Same transition" means the same agent, entity type, action and from/to status. Filters and
 * conditions are ignored on purpose: two triggers that might both fire on one event are treated
 * as siblings, which can only mean less merging, never more.
 */

export type DedupScopeTrigger = {
	id: string
	workspaceId: string
	name: string
	type: string
	enabled: boolean
	targetActorId: string
	config: unknown
	dedupScope: string | null
}

export type SiblingGroup = {
	workspaceId: string
	targetActorId: string
	transition: string
	triggers: DedupScopeTrigger[]
}

function str(value: unknown): string {
	return typeof value === 'string' ? value : ''
}

/** A stable label for the event a trigger listens for, or null for crons and other non-event triggers. */
export function transitionKey(trigger: { type: string; config: unknown }): string | null {
	if (trigger.type !== 'event') return null
	const config = (trigger.config ?? {}) as Record<string, unknown>
	const entityType = str(config.entity_type)
	const action = str(config.action)
	if (!entityType && !action) return null
	return [entityType, action, str(config.from_status), str(config.to_status)].join('|')
}

/** Enabled event triggers grouped by (workspace, agent, transition); only groups of two or more are returned. */
export function findSiblingGroups(rows: DedupScopeTrigger[]): SiblingGroup[] {
	const groups = new Map<string, SiblingGroup>()
	for (const row of rows) {
		if (!row.enabled) continue
		const transition = transitionKey(row)
		if (transition === null) continue
		const key = `${row.workspaceId}\u0000${row.targetActorId}\u0000${transition}`
		const group = groups.get(key)
		if (group) group.triggers.push(row)
		else
			groups.set(key, {
				workspaceId: row.workspaceId,
				targetActorId: row.targetActorId,
				transition,
				triggers: [row],
			})
	}
	return [...groups.values()].filter((g) => g.triggers.length > 1)
}

export type DedupScopeChange = {
	triggerId: string
	workspaceId: string
	name: string
	targetActorId: string
	transition: string
	from: string | null
}

/** The triggers in sibling groups that are not yet on scope 'trigger'. */
export function planDedupScopeChanges(rows: DedupScopeTrigger[]): DedupScopeChange[] {
	const changes: DedupScopeChange[] = []
	for (const group of findSiblingGroups(rows)) {
		for (const t of group.triggers) {
			if (t.dedupScope === 'trigger') continue
			changes.push({
				triggerId: t.id,
				workspaceId: t.workspaceId,
				name: t.name,
				targetActorId: t.targetActorId,
				transition: group.transition,
				from: t.dedupScope,
			})
		}
	}
	return changes
}

export async function applyTriggerDedupScope(
	db: Database,
	opts: { dryRun: boolean; workspaceId?: string },
): Promise<{ changes: DedupScopeChange[]; applied: number }> {
	const rows = await db
		.select({
			id: triggers.id,
			workspaceId: triggers.workspaceId,
			name: triggers.name,
			type: triggers.type,
			enabled: triggers.enabled,
			targetActorId: triggers.targetActorId,
			config: triggers.config,
			dedupScope: triggers.dedupScope,
		})
		.from(triggers)
		.where(opts.workspaceId ? eq(triggers.workspaceId, opts.workspaceId) : undefined)

	const changes = planDedupScopeChanges(rows)
	if (opts.dryRun || changes.length === 0) return { changes, applied: 0 }

	// A second run plans no changes, so it writes nothing.
	const updated = await db
		.update(triggers)
		.set({ dedupScope: 'trigger', updatedAt: new Date() })
		.where(
			inArray(
				triggers.id,
				changes.map((c) => c.triggerId),
			),
		)
		.returning({ id: triggers.id })
	return { changes, applied: updated.length }
}
