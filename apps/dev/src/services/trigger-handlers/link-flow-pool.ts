import { events, objects, relationships } from '@maskin/db/schema'
import {
	LINK_FLOW_POOL_DEFAULT_PER_RUN,
	type LinkFlowPoolSettings,
	SAFE_METADATA_FIELD_NAME_RE,
	linkFlowPoolSettingsSchema,
} from '@maskin/shared'
import { type SQL, and, eq, sql } from 'drizzle-orm'
import { openLinkConflictTarget } from '../../lib/relationship-links'
import type { TriggerHandler } from './types'

/** Same edge the flows list counts: source is the flow, target the member. */
const IN_LOOP = 'in_loop'
/** Rows per insert, well under Postgres' bind-parameter limit. */
const INSERT_CHUNK = 200
/** Linked objects named in the run result. The count is always exact. */
const RESULT_SAMPLE = 20

/**
 * Links every object that matches a filter into a flow. Replaces the model session that paged
 * through objects 50 at a time to write the same edges ("Link the existing pool into the flow").
 *
 * Filter: object type, status and metadata fields equal to a value (what a cron scope can say
 * today). Objects already in the flow are left alone, so a run on a fully linked pool writes
 * nothing. One run writes at most `limit` edges (default 500, at most 1000); a larger pool is
 * finished by the next ticks, and the result says how many were left.
 *
 * Every edge gets the same `created` relationship event the relationships route writes, so the
 * audit trail and live views see these links like any other.
 */
export const linkFlowPool: TriggerHandler<LinkFlowPoolSettings> = {
	name: 'link_flow_pool',
	settings: linkFlowPoolSettingsSchema,

	async run({ db, trigger }, settings) {
		const workspaceId = trigger.workspaceId
		const [flow] = await db
			.select({ id: objects.id })
			.from(objects)
			.where(
				and(
					eq(objects.id, settings.flow_id),
					eq(objects.workspaceId, workspaceId),
					eq(objects.type, 'loop'),
				),
			)
			.limit(1)
		if (!flow) throw new Error(`Flow ${settings.flow_id} not found in this workspace`)

		const conditions: SQL[] = [
			eq(objects.workspaceId, workspaceId),
			eq(objects.type, settings.entity_type),
			// Literal, qualified SQL on purpose: Drizzle column objects inside a correlated subquery render
			// unqualified, which binds to the inner table and never matches (docs/pitfalls/drizzle-correlated-subquery.md).
			sql`NOT EXISTS (SELECT 1 FROM relationships r WHERE r.source_id = ${flow.id} AND r.target_id = objects.id AND r.type = ${IN_LOOP} AND r.ended_at IS NULL)`,
		]
		if (settings.status) conditions.push(eq(objects.status, settings.status))
		for (const [key, value] of Object.entries(settings.metadata_eq ?? {})) {
			// Pinned by the settings schema; checked again because the name is inlined into the SQL.
			if (!SAFE_METADATA_FIELD_NAME_RE.test(key)) throw new Error(`Unsafe metadata field '${key}'`)
			conditions.push(sql`${objects.metadata}->>${sql.raw(`'${key}'`)} = ${value}`)
		}

		const limit = settings.limit ?? LINK_FLOW_POOL_DEFAULT_PER_RUN
		// One more than the limit, so the run knows whether the pool was bigger than this run.
		const candidates = await db
			.select({ id: objects.id })
			.from(objects)
			.where(and(...conditions))
			.orderBy(objects.createdAt, objects.id)
			.limit(limit + 1)
		const more = candidates.length > limit
		const toLink = candidates.slice(0, limit)

		const linked: string[] = []
		for (let i = 0; i < toLink.length; i += INSERT_CHUNK) {
			const chunk = toLink.slice(i, i + INSERT_CHUNK)
			const inserted = await db
				.insert(relationships)
				.values(
					chunk.map((o) => ({
						sourceType: 'object',
						sourceId: flow.id,
						targetType: 'object',
						targetId: o.id,
						type: IN_LOOP,
						createdBy: trigger.createdBy,
					})),
				)
				.onConflictDoNothing(openLinkConflictTarget)
				.returning()
			if (inserted.length === 0) continue
			await db.insert(events).values(
				inserted.map((edge) => ({
					workspaceId,
					actorId: trigger.createdBy,
					action: 'created',
					entityType: 'relationship',
					entityId: edge.id,
					data: edge,
				})),
			)
			for (const edge of inserted) linked.push(edge.targetId)
		}

		return {
			summary: {
				flow_id: flow.id,
				linked: linked.length,
				more_waiting: more,
				linked_sample: linked.slice(0, RESULT_SAMPLE),
			},
		}
	},
}
