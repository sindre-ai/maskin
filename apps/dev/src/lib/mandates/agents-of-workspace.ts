import type { Database } from '@maskin/db'
import { actors, workspaceMembers } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'

/** The agents of a workspace, A to Z by name. */
export async function loadAgentsOfWorkspace(
	db: Database,
	workspaceId: string,
): Promise<Array<{ id: string; name: string }>> {
	const rows = await db
		.select({ id: actors.id, name: actors.name })
		.from(actors)
		.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
		.where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(actors.type, 'agent')))
		.orderBy(actors.name)
	return rows.map((r) => ({ id: r.id, name: r.name ?? 'Untitled agent' }))
}
