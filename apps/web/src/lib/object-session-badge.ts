import { deriveAgentDisplay } from '@/lib/agent-status'
import type { ObjectResponse } from '@/lib/api'

export interface ObjectSessionBadge {
	/** Running links to the live session; Queued has no session running yet, so no link. */
	display: 'Running' | 'Queued'
	sessionId: string
}

/**
 * The one adapter between an object and the working badge on its detail header. It reads the two
 * fields the detail payload already carries and hands the session state to `deriveAgentDisplay`,
 * so the badge says what every other agent status surface says. When the badge later reads work
 * items instead of sessions, this is the only function that changes.
 *
 * Returns null (draw nothing) when there is no active session, when its state did not hydrate, or
 * when the session is in a state that is neither Running nor Queued.
 */
export function deriveObjectSessionBadge(
	object: Pick<ObjectResponse, 'activeSessionId' | 'active_session_state'>,
): ObjectSessionBadge | null {
	const sessionId = object.activeSessionId
	const state = object.active_session_state
	if (!sessionId || !state) return null
	const display = deriveAgentDisplay(state)
	if (display === 'running') return { display: 'Running', sessionId }
	if (display === 'queued') return { display: 'Queued', sessionId }
	return null
}
