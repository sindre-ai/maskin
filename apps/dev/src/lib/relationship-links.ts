import { relationships } from '@maskin/db/schema'
import { isNull } from 'drizzle-orm'

/**
 * A link is open until it is closed. Closing sets `ended_at` and deletes nothing, so a replaced
 * fact stays in the history. Every default read of `relationships` adds `openLinks` to its WHERE;
 * the one read path that can show closed links is GET /api/relationships with `include_closed`.
 */
export const openLinks = isNull(relationships.endedAt)

/**
 * ON CONFLICT target for inserting a link. Uniqueness is per OPEN (source, target, type), so the
 * same link can be added again after its old copy is closed. Pass it to `onConflictDoNothing`:
 * Postgres only infers the partial unique index when the conflict target repeats its predicate,
 * which is what `where` does here. An `onConflictDoNothing()` with no target needs none of this.
 */
export const openLinkConflictTarget = {
	target: [relationships.sourceId, relationships.targetId, relationships.type],
	where: openLinks,
}
