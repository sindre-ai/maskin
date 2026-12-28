import type { Transaction } from '@maskin/db'
import { objects } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { recordEvents } from './events/record-event'

/** Why an owner was cleared. Written on the event, so the history says who did it and why. */
export type DriverClearReason = 'agent_deleted' | 'flow_uninstalled' | 'flow_update_removed_agent'

/**
 * Takes a removed agent off every object it owned, and writes one `driver_cleared` event per object that
 * names who did it and why. An object keeps its owner until it is finished; the one allowed exception is
 * the owner no longer existing, and that is never silent. Runs in the caller's transaction, before
 * the agent row goes. Nothing else may clear or change an owner without an event (see the
 * driver-writers guard test).
 */
export async function clearRemovedDrivers(
	tx: Transaction,
	input: { removedActorIds: readonly string[]; byActorId: string; reason: DriverClearReason },
): Promise<number> {
	let cleared = 0
	for (const removedId of new Set(input.removedActorIds)) {
		const rows = await tx
			.update(objects)
			.set({ driver: null })
			.where(eq(objects.driver, removedId))
			.returning({ id: objects.id, workspaceId: objects.workspaceId, type: objects.type })
		cleared += rows.length
		await recordEvents(
			tx,
			rows.map((row) => ({
				workspaceId: row.workspaceId,
				actorId: input.byActorId,
				// Its own action, so no trigger that listens for an object update fires once per cleared object.
				action: 'driver_cleared',
				entityType: row.type,
				entityId: row.id,
				data: {
					changes: [{ field: 'driver', old: removedId, new: null }],
					reason: input.reason,
				},
			})),
		)
	}
	return cleared
}
