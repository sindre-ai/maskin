import type { Database } from '@maskin/db'
import { actors, workspaceMembers } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'

/**
 * The checker is found by role, never by name or id. An agent holds the role when its
 * `metadata.roles` list has "checker". An owner or admin sets that on the agent; an agent
 * cannot give the role to itself because the workspace actor routes refuse an agent that
 * edits an actor's metadata. With no checker in the workspace there is no check result and
 * the row stays on Ask.
 */
export const CHECKER_ROLE = 'checker'

export function hasCheckerRole(metadata: unknown): boolean {
	if (typeof metadata !== 'object' || metadata === null) return false
	const roles = (metadata as Record<string, unknown>).roles
	return Array.isArray(roles) && roles.includes(CHECKER_ROLE)
}

/** Agents in the workspace that hold the checker role. */
export async function findCheckers(
	db: Database,
	workspaceId: string,
): Promise<{ id: string; name: string }[]> {
	const rows = await db
		.select({ id: actors.id, name: actors.name, type: actors.type, metadata: actors.metadata })
		.from(actors)
		.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
		.where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(actors.type, 'agent')))
	return rows.filter((r) => hasCheckerRole(r.metadata)).map((r) => ({ id: r.id, name: r.name }))
}

/** True when this actor is an agent of the workspace holding the checker role. */
export async function isChecker(
	db: Database,
	params: { workspaceId: string; actorId: string },
): Promise<boolean> {
	const [row] = await db
		.select({ type: actors.type, metadata: actors.metadata })
		.from(actors)
		.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
		.where(and(eq(actors.id, params.actorId), eq(workspaceMembers.workspaceId, params.workspaceId)))
		.limit(1)
	return row?.type === 'agent' && hasCheckerRole(row.metadata)
}
