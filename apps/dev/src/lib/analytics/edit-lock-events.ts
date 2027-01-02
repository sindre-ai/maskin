import { logger } from '../logger'
import { capturePosthogEvent } from './posthog'

type LockKind = 'agent' | 'trigger' | 'object' | 'skill'

/** Objects carry their type (task, bet, loop ...), a category name and never text, so a flow reads as loop. */
function objectTypeProp(objectType: string | null | undefined): { object_type?: string } {
	return objectType ? { object_type: objectType } : {}
}

/**
 * Server-side events for the lock. Emitted from the guard and the routes, never from the web app,
 * so an agent writing over MCP or an API key is counted too (do not copy how trigger_updated is
 * sent: it comes from the browser only). Ids and kinds only, no names or text. The agent_ prefix
 * puts both in the agents feature area. Best-effort: never throws, callers do not await.
 */

/** A person turned Lock on or off. One event per toggle that changed the stored value. */
export async function trackLockSet(p: {
	workspaceId: string | null
	actorId: string
	kind: LockKind
	/** Objects only: the object's type. */
	objectType?: string | null | undefined
	entityId: string
	locked: boolean
}): Promise<void> {
	try {
		await capturePosthogEvent('agent_lock_set', p.actorId, {
			...(p.workspaceId ? { workspace_id: p.workspaceId } : {}),
			entity_type: p.kind,
			...objectTypeProp(p.objectType),
			entity_id: p.entityId,
			locked: p.locked,
			actor_type: 'human',
		})
	} catch (err) {
		logger.warn('Failed to emit agent_lock_set', { entityId: p.entityId, error: String(err) })
	}
}

/**
 * A locked item let an agent's write through. Zero rows expected: the guard only reaches this on
 * its pass-through branch, so any row is proof the lock failed.
 */
export async function trackLockWriteAllowed(p: {
	workspaceId: string | null
	actorId: string
	kind: LockKind
	/** Objects only: the object's type. */
	objectType?: string | null | undefined
	entityId: string
}): Promise<void> {
	try {
		await capturePosthogEvent('agent_lock_write_allowed', p.actorId, {
			...(p.workspaceId ? { workspace_id: p.workspaceId } : {}),
			entity_type: p.kind,
			...objectTypeProp(p.objectType),
			entity_id: p.entityId,
			actor_type: 'agent',
		})
	} catch (err) {
		logger.warn('Failed to emit agent_lock_write_allowed', {
			entityId: p.entityId,
			error: String(err),
		})
	}
}

/**
 * An agent's change to a locked item was stored as a proposal. One event per stored proposal, not
 * per retry: an agent repeating the same call while the proposal still waits stores nothing new.
 */
export async function trackLockChangeRefused(p: {
	workspaceId: string | null
	actorId: string
	kind: LockKind
	/** Objects only: the object's type. */
	objectType?: string | null | undefined
	entityId: string
	operation: string
}): Promise<void> {
	try {
		await capturePosthogEvent('agent_lock_change_refused', p.actorId, {
			...(p.workspaceId ? { workspace_id: p.workspaceId } : {}),
			entity_type: p.kind,
			...objectTypeProp(p.objectType),
			entity_id: p.entityId,
			operation: p.operation,
			actor_type: 'agent',
		})
	} catch (err) {
		logger.warn('Failed to emit agent_lock_change_refused', {
			entityId: p.entityId,
			error: String(err),
		})
	}
}

/** A person approved a stored change and it was applied. One event per applied approval. */
export async function trackLockChangeApproved(p: {
	workspaceId: string | null
	actorId: string
	kind: LockKind
	/** Objects only: the object's type. */
	objectType?: string | null | undefined
	entityId: string
	operation: string
}): Promise<void> {
	try {
		await capturePosthogEvent('agent_lock_change_approved', p.actorId, {
			...(p.workspaceId ? { workspace_id: p.workspaceId } : {}),
			entity_type: p.kind,
			...objectTypeProp(p.objectType),
			entity_id: p.entityId,
			operation: p.operation,
			actor_type: 'human',
		})
	} catch (err) {
		logger.warn('Failed to emit agent_lock_change_approved', {
			entityId: p.entityId,
			error: String(err),
		})
	}
}
