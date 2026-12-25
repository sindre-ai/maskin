import { logger } from '../logger'
import { capturePosthogEvent } from './posthog'

export type SendKind = 'email' | 'linkedin' | 'slack' | 'meta'

export interface SendExecutedProps {
	workspaceId: string
	/** The agent whose send went out; the distinct id. */
	actorId: string
	kind: SendKind
	/** A person approved this exact send. False for an agent set to Always allow. */
	approved: boolean
}

/**
 * One event per agent send that actually went out: call it only after the provider accepted
 * the message. A refused or failed send never reaches it. Properties are the workspace, the
 * send kind and whether a person approved it: never message text, a recipient or a draft id.
 * Best-effort: never throws, so callers fire it without awaiting.
 */
export async function trackSendExecuted(p: SendExecutedProps): Promise<void> {
	try {
		await capturePosthogEvent('send_executed', p.actorId, {
			workspace_id: p.workspaceId,
			actor_id: p.actorId,
			send_kind: p.kind,
			approved: p.approved,
		})
	} catch (err) {
		logger.warn('Failed to emit send_executed', { actorId: p.actorId, error: String(err) })
	}
}
