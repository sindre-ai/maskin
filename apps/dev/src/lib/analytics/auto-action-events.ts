import { logger } from '../logger'
import { capturePosthogEvent } from './posthog'

export type AutoActionTier = 'check_then_do' | 'do_and_tell'

/** Why a person cancelled: the content was wrong, or they only changed their mind. */
export type AutoActionCancelReason = 'wrong' | 'changed_mind'

interface AutoActionBase {
	workspaceId: string
	/** The agent whose action it was; the distinct id. */
	actorId: string
	/** What kind of action it was (for example email_reply). A category, never text. */
	actionKind: string
	ruleId: string
	tier: AutoActionTier
	actionId: string
}

export interface AutoActionReleasedProps extends AutoActionBase {
	/** The action is on the hard-floor list. A floor action must never be released, so this is
	 * recorded to prove it stays false. */
	floor: boolean
}

/**
 * The bet's success event: one per action released without a person's tap, called once the
 * window ended and the action went out. Ids and categories only: never message text, a recipient
 * or a title. Best-effort: never throws, so callers fire it without awaiting.
 */
export async function trackAutoActionReleased(p: AutoActionReleasedProps): Promise<void> {
	try {
		await capturePosthogEvent('auto_action_released', p.actorId, {
			workspace_id: p.workspaceId,
			actor_id: p.actorId,
			action_kind: p.actionKind,
			rule_id: p.ruleId,
			tier: p.tier,
			action_id: p.actionId,
			floor: p.floor,
		})
	} catch (err) {
		logger.warn('Failed to emit auto_action_released', { actionId: p.actionId, error: String(err) })
	}
}

export interface AutoActionCancelledProps extends AutoActionBase {
	/** The one-tap reason. Null when the person cancelled without giving one. */
	reason: AutoActionCancelReason | null
}

/**
 * One event per cancel of a waiting or released action, with the person's one-tap reason. Only
 * "wrong" counts for the Won line; "changed_mind" is the valve for noise. Same rules as
 * auto_action_released: ids and categories only, best-effort, never throws.
 */
export async function trackAutoActionCancelled(p: AutoActionCancelledProps): Promise<void> {
	try {
		await capturePosthogEvent('auto_action_cancelled', p.actorId, {
			workspace_id: p.workspaceId,
			actor_id: p.actorId,
			action_kind: p.actionKind,
			rule_id: p.ruleId,
			tier: p.tier,
			action_id: p.actionId,
			reason: p.reason ?? null,
		})
	} catch (err) {
		logger.warn('Failed to emit auto_action_cancelled', {
			actionId: p.actionId,
			error: String(err),
		})
	}
}
