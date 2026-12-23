import { logger } from '../logger'
import { capturePosthogEvent } from './posthog'

type LockKind = 'agent' | 'trigger'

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
	entityId: string
	locked: boolean
}): Promise<void> {
	try {
		await capturePosthogEvent('agent_lock_set', p.actorId, {
			...(p.workspaceId ? { workspace_id: p.workspaceId } : {}),
			entity_type: p.kind,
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
	entityId: string
}): Promise<void> {
	try {
		await capturePosthogEvent('agent_lock_write_allowed', p.actorId, {
			...(p.workspaceId ? { workspace_id: p.workspaceId } : {}),
			entity_type: p.kind,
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
