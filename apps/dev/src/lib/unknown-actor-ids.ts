import type { Database } from '@maskin/db'
import { actors } from '@maskin/db/schema'
import { inArray } from 'drizzle-orm'

/**
 * Of the given actor ids, the ones that match no actor at all (in any
 * workspace). Used to tell a mistyped id apart from a real actor who is
 * outside the workspace, so the error can say which one it is.
 */
export async function findUnknownActorIds(db: Database, actorIds: string[]): Promise<Set<string>> {
	if (actorIds.length === 0) return new Set()
	const rows = await db.select({ id: actors.id }).from(actors).where(inArray(actors.id, actorIds))
	const known = new Set(rows.map((r) => r.id))
	return new Set(actorIds.filter((id) => !known.has(id)))
}
