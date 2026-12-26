import type { Database } from '@maskin/db'
import { objects } from '@maskin/db/schema'
import { and, count, eq, inArray } from 'drizzle-orm'

/**
 * Reads how many objects of one type, in a set of statuses, with one driver, exist in a
 * workspace. The reader behind the objects_count end-state check: a plain count from the
 * database, never a list of titles, so nothing but a number leaves this function.
 */
export async function readObjectsCount(
	db: Database,
	args: { workspaceId: string; objectType: string; statuses: string[]; driver: string | null },
): Promise<number> {
	const [row] = await db
		.select({ n: count() })
		.from(objects)
		.where(
			and(
				eq(objects.workspaceId, args.workspaceId),
				eq(objects.type, args.objectType),
				inArray(objects.status, args.statuses),
				...(args.driver ? [eq(objects.driver, args.driver)] : []),
			),
		)
	return Number(row?.n ?? 0)
}
