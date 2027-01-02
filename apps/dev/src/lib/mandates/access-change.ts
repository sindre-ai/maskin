import type { Database } from '@maskin/db'
import { recordEvent } from '../events/record-event'
import { logger } from '../logger'
import { loadProtectionModes, recordProtectionStop } from './resolver'
import { ACCESS_CHANGE_REFUSED_ACTION } from './resolver'

/**
 * Changing a grant, a credential, an integration level or adding a tool server is for a person
 * (spec v3.1, 12.5). The access tools an agent holds in Maskin reach routes that change these, so
 * those routes ask here first. An agent's call is refused and recorded.
 *
 * Starts in shadow like every new protection, except where the route was already person-only
 * (every grant, key and tool server route checks the actor type itself, so nothing new is refused
 * there). In shadow the call goes on and the count is kept; a person turns it on.
 */
export const ACCESS_CHANGE_REFUSAL =
	'Changing access, credentials, an integration or a tool server is for a person. Nothing was changed. Do not look for another way. Ask a person on the item, or use request_integration_access to ask for the access you need.'

export type AccessChangeKind =
	| 'connect_integration'
	| 'disconnect_integration'
	| 'update_integration'
	| 'complete_integration'
	| 'tool_server'
	| 'grant'
	| 'credential'

export async function agentAccessChangeBlocked(
	db: Database,
	p: {
		workspaceId: string
		actorId: string
		actorType: string | undefined
		sessionId?: string | null
		kind: AccessChangeKind
	},
): Promise<boolean> {
	if (p.actorType !== 'agent') return false
	try {
		const modes = await loadProtectionModes(db, p.workspaceId)
		const enforced = modes.person_only_changes === 'on'
		await recordEvent(db, {
			workspaceId: p.workspaceId,
			actorId: p.actorId,
			action: ACCESS_CHANGE_REFUSED_ACTION,
			entityType: 'actor',
			entityId: p.actorId,
			data: { kind: p.kind, enforced },
		})
		if (!enforced) return false
		await recordProtectionStop(db, {
			workspaceId: p.workspaceId,
			agentId: p.actorId,
			sessionId: p.sessionId,
			kind: `access_change:${p.kind}`,
			kindLabel: 'access changes',
			outcome: 'refuse',
			protection: 'person_only_changes',
			door: 'access_change',
		})
		return true
	} catch (err) {
		// A change to access that cannot be checked is refused: fail closed.
		logger.error('Could not check an access change by an agent, refusing it', {
			workspaceId: p.workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return true
	}
}
