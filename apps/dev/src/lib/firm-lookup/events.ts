import { capturePosthogEvent } from '../analytics/posthog'
import type { LookupCall } from './debit'

/**
 * One firm_lookup_completed per call. Only the call, whether it worked, the source and who asked
 * go in. No CVR number, no firm name, no person, no search text: those are the register's data
 * and stay out of event data.
 */
export async function trackFirmLookupCompleted(p: {
	workspaceId: string
	actorId: string
	sessionId: string | null
	call: LookupCall
	ok: boolean
	source: string
}): Promise<void> {
	await capturePosthogEvent('firm_lookup_completed', p.workspaceId, {
		workspace_id: p.workspaceId,
		actor_id: p.actorId,
		session_id: p.sessionId,
		call: p.call,
		ok: p.ok,
		source: p.source,
	})
}
