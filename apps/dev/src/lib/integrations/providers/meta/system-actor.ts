import type { Database } from '@maskin/db'
import { actors, workspaceMembers } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'

/**
 * The system actor the webhook writes events as (the same one-per-name actor the generic manual
 * connect makes), added to the workspace as a system member. Returns its id, or null if it could
 * not be made.
 */
export async function ensureMetaSystemActor(
	db: Database,
	input: { workspaceId: string; createdBy: string },
): Promise<string | null> {
	const name = 'Meta'
	let [actor] = await db
		.select({ id: actors.id })
		.from(actors)
		.where(and(eq(actors.type, 'system'), eq(actors.name, name)))
		.limit(1)
	if (!actor) {
		;[actor] = await db
			.insert(actors)
			.values({ type: 'system', name, createdBy: input.createdBy })
			.returning({ id: actors.id })
	}
	if (!actor) return null
	const [member] = await db
		.select({ actorId: workspaceMembers.actorId })
		.from(workspaceMembers)
		.where(
			and(
				eq(workspaceMembers.workspaceId, input.workspaceId),
				eq(workspaceMembers.actorId, actor.id),
			),
		)
		.limit(1)
	if (!member) {
		await db
			.insert(workspaceMembers)
			.values({ workspaceId: input.workspaceId, actorId: actor.id, role: 'system' })
	}
	return actor.id
}
