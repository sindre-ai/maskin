import { logger } from '../logger'
import { capturePosthogEvent } from './posthog'

/**
 * `eu_only_call_refused`: one event each time a model call is refused because the workspace has
 * EU-only model calls on and the call has no EU-only route. Names only: the surface, a reason
 * category and the workspace id. Never a prompt, a message, an agent name or any text, so the
 * event is safe to keep and to count.
 *
 * The success side is `agent_session_started` with route `bedrock_eu`.
 *
 * Best-effort like every analytics call: never throws, never blocks the refusal.
 */
export const EU_ONLY_CALL_REFUSED_EVENT = 'eu_only_call_refused'

/** Where the refused call came from. */
export type EuOnlyRefusalSurface = 'agent_start' | 'chat' | 'voice' | 'transcription'

/** Why it was refused. A fixed list, so the event stays countable. */
export type EuOnlyRefusalReason =
	/** The EU-only setting is incomplete (token, region or model missing or not EU). */
	| 'incomplete_setting'
	/** The saved Bedrock token could not be read back. */
	| 'unreadable_token'
	/** The agent uses a model provider other than Claude (for example OpenAI). */
	| 'provider'
	/** The agent runs a runtime other than Claude Code (for example codex). */
	| 'runtime'
	/** The surface has no EU-only route at all (voice, transcription, chat-side helper calls). */
	| 'no_eu_route'

export function trackEuOnlyCallRefused(p: {
	workspaceId: string
	surface: EuOnlyRefusalSurface
	reason: EuOnlyRefusalReason
}): void {
	capturePosthogEvent(EU_ONLY_CALL_REFUSED_EVENT, p.workspaceId, {
		workspace_id: p.workspaceId,
		surface: p.surface,
		reason: p.reason,
	}).catch((err) =>
		logger.warn('Failed to emit eu_only_call_refused', {
			workspaceId: p.workspaceId,
			error: String(err),
		}),
	)
}
