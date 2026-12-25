import { randomUUID } from 'node:crypto'
import type { Transaction } from '@maskin/db'
import { actors, triggers } from '@maskin/db/schema'
import { and, eq, inArray, ne } from 'drizzle-orm'
import { recordTriggerToggle } from './action-decision-record'
import { recordEvent } from './events/record-event'
import { setTriggerMetadataKey } from './trigger-metadata'

/**
 * Who last switched a trigger on or off, kept on the trigger itself at
 * `metadata.last_enabled_change` so an agent that reads the trigger can see it
 * without digging through the event log.
 *
 * Two paths write it, and both only when `enabled` really changes:
 *  - `trigger_patch`: PATCH /api/triggers/:id carried a different `enabled`.
 *  - `flow_status`: a flow moved between an off status and a running one, and
 *    every trigger in its `metadata.trigger_ids` followed (applyObjectUpdate).
 *
 * System-only writers of `triggers.enabled` are deliberately not stamped here:
 * loop-install (replaced triggers), the Slack auto-pause (it stamps its own
 * `auto_paused`) and trigger-runner `disableReminder` (a one-shot reminder
 * finishing).
 */
export const LAST_ENABLED_CHANGE_KEY = 'last_enabled_change'

export type EnabledChangeVia = 'trigger_patch' | 'flow_status'

export interface EnabledChangeSource {
	actorId: string
	/** The caller's actor type. Looked up from the actor when the caller did not carry it. */
	actorType?: string
	sessionId?: string
	via: EnabledChangeVia
	/** For `flow_status`: the flow whose status change switched the trigger. */
	flow?: { id: string; status: string }
	/** Shared by every trigger switched by one action, so a bulk change reads as one. */
	batchId?: string
}

export interface LastEnabledChange {
	actor_id: string
	actor_type: string | null
	at: string
	from: boolean
	to: boolean
	via: EnabledChangeVia
	session_id?: string
	flow_id?: string
	flow_status?: string
	batch_id?: string
}

async function resolveActorType(tx: Transaction, source: EnabledChangeSource) {
	if (source.actorType) return source.actorType
	const [actor] = await tx
		.select({ type: actors.type })
		.from(actors)
		.where(eq(actors.id, source.actorId))
		.limit(1)
	return actor?.type ?? null
}

function buildStamp(
	source: EnabledChangeSource,
	actorType: string | null,
	to: boolean,
	at: Date,
): LastEnabledChange {
	return {
		actor_id: source.actorId,
		actor_type: actorType,
		at: at.toISOString(),
		from: !to,
		to,
		via: source.via,
		...(source.sessionId ? { session_id: source.sessionId } : {}),
		...(source.flow ? { flow_id: source.flow.id, flow_status: source.flow.status } : {}),
		...(source.batchId ? { batch_id: source.batchId } : {}),
	}
}

function eventData(
	trigger: { name: string; type: string },
	stamp: LastEnabledChange,
): Record<string, unknown> {
	return {
		trigger_name: trigger.name,
		type: trigger.type,
		enabled: { from: stamp.from, to: stamp.to },
		via: stamp.via,
		...(stamp.session_id ? { session_id: stamp.session_id } : {}),
		...(stamp.flow_id ? { flow_id: stamp.flow_id, flow_status: stamp.flow_status } : {}),
		...(stamp.batch_id ? { batch_id: stamp.batch_id } : {}),
	}
}

/**
 * Stamp one trigger whose `enabled` was just switched to `to` by the caller's own
 * UPDATE, and record the event. The caller has already checked that the value
 * changed. Returns the row as it now stands (the response must carry the stamp).
 */
export async function stampEnabledChange(
	tx: Transaction,
	params: { workspaceId: string; triggerId: string; to: boolean; source: EnabledChangeSource },
) {
	const { workspaceId, triggerId, to, source } = params
	const stamp = buildStamp(source, await resolveActorType(tx, source), to, new Date())
	const [row] = await tx
		.update(triggers)
		.set({ metadata: setTriggerMetadataKey(LAST_ENABLED_CHANGE_KEY, stamp) })
		.where(eq(triggers.id, triggerId))
		.returning()
	if (!row) return null
	await recordEvent(tx, {
		workspaceId,
		actorId: source.actorId,
		action: 'updated',
		entityType: 'trigger',
		entityId: triggerId,
		data: eventData(row, stamp),
	})
	// A person or an agent switching one trigger leaves a decision record. A flow's own move
	// (via flow_status) is not counted per trigger: one move, many triggers.
	if (source.via === 'trigger_patch') {
		await recordTriggerToggle(tx, {
			workspaceId,
			actorId: source.actorId,
			actorType: source.actorType,
			sessionId: source.sessionId,
			triggerId,
			to,
			at: new Date(stamp.at),
		})
	}
	return row
}

/**
 * Switch every listed trigger in the workspace to `enabled`, stamping and
 * recording only those whose value really changes. All of them share one batch
 * id (the caller's, or a generated one) so the change reads as one action.
 * Returns the ids that changed.
 */
export async function switchTriggersEnabled(
	tx: Transaction,
	params: {
		workspaceId: string
		triggerIds: string[]
		enabled: boolean
		source: EnabledChangeSource
	},
): Promise<string[]> {
	const { workspaceId, triggerIds, enabled } = params
	if (triggerIds.length === 0) return []
	const source = { ...params.source, batchId: params.source.batchId ?? randomUUID() }
	const now = new Date()
	const stamp = buildStamp(source, await resolveActorType(tx, source), enabled, now)

	// One statement: the WHERE is re-checked under the row lock, so a trigger that
	// someone else already switched to this value is left alone and gets no stamp.
	const changed = await tx
		.update(triggers)
		.set({
			enabled,
			updatedAt: now,
			metadata: setTriggerMetadataKey(LAST_ENABLED_CHANGE_KEY, stamp),
		})
		.where(
			and(
				eq(triggers.workspaceId, workspaceId),
				inArray(triggers.id, triggerIds),
				ne(triggers.enabled, enabled),
			),
		)
		.returning({ id: triggers.id, name: triggers.name, type: triggers.type })

	for (const trigger of changed) {
		await recordEvent(tx, {
			workspaceId,
			actorId: source.actorId,
			action: 'updated',
			entityType: 'trigger',
			entityId: trigger.id,
			data: eventData(trigger, stamp),
		})
	}
	return changed.map((t) => t.id)
}
