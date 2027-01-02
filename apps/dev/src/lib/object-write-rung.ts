import { loadCapabilityGrants, objectWriteCapabilities, objectWriteRung } from '@mandat/api'
import type { Database } from '@maskin/db'
import { logger } from './logger'
import { countAllowedCall, protectionsFor, recordProtectionStop } from './mandates/resolver'
import type { ObjectWriteAction } from './object-write-check'

/** The ladder an agent's grant sits on, lowest to highest. */
export type ObjectWriteRung = 'off' | 'read' | 'ask' | 'check_then_do' | 'do_and_tell' | 'do'

/**
 * The one place the object write check asks what an agent may do: the agent's own grant for each
 * kind of change in the write (a status change, an archive, a delete, editing another actor's
 * work), then the ceilings of the one resolver on top (a stop, outside content, the agent that
 * started the session, the daily count). Read on every call, so a changed rung applies at once.
 *
 * An agent with no grant for a kind gets Do, because these changes had no gate before and nothing
 * opens or closes at the move to grants. Reading the grants or the ceilings failing holds the write
 * at Ask: a rule that cannot be read must not be skipped.
 */
export async function resolveObjectWriteRung(
	db: Database,
	action: ObjectWriteAction,
): Promise<ObjectWriteRung> {
	try {
		const grants = await loadCapabilityGrants(db, action.workspaceId)
		const rung = objectWriteRung(action.agentId, action.kinds, grants)
		const tag = action.kinds.includes('delete') ? 'delete' : 'change'
		const capability = `object_write:${[...action.kinds].sort().join('+')}`
		const { result } = await protectionsFor(db, {
			workspaceId: action.workspaceId,
			agentId: action.agentId,
			sessionId: action.sessionId,
			capability,
			grantCapabilities: objectWriteCapabilities(action.kinds),
			tag,
			rung,
			door: 'object_write',
		})
		if (result.enforced.length > 0 && result.rung !== rung) {
			await recordProtectionStop(db, {
				workspaceId: action.workspaceId,
				agentId: action.agentId,
				sessionId: action.sessionId,
				kind: capability,
				kindLabel: 'changes to items',
				outcome: result.rung === 'off' || result.rung === 'read' ? 'refuse' : 'ask',
				protection: result.enforced[0] ?? 'stopped',
				door: 'object_write',
				objectId: action.objectId,
			})
			return result.rung
		}
		if (rung !== 'off' && rung !== 'read' && rung !== 'ask' && rung !== 'check_then_do') {
			await countAllowedCall(db, {
				workspaceId: action.workspaceId,
				agentId: action.agentId,
				capability,
				tag,
			})
		}
		return rung
	} catch (err) {
		logger.error('Could not read the grants for an object write, holding it', {
			workspaceId: action.workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return 'ask'
	}
}
