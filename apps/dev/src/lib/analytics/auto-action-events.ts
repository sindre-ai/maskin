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

export type AutonomousActionUndoneVia = 'cancel' | 'put_back'

export interface AutonomousActionUndoneProps extends AutoActionBase {
	/**
	 * Which tap undid it. cancel: the person cancelled inside the cancel window. put_back: the
	 * person tapped Put back, which restores the tier a drop took from a mandate row. Only cancel
	 * is an action that never went out, so a reader of the undo rate decides whether to count
	 * put_back.
	 */
	via: AutonomousActionUndoneVia
}

/**
 * One event per undo of something an agent did alone, the bet "Fewer asks that learn from
 * answers" reads as the share of done-alone actions undone. Fires after the undo committed, and
 * the cancel and the put back are each guarded in their own transaction so a repeated tap never
 * reaches here twice. Ids and categories only: never message text, a recipient or a title.
 * Best-effort: never throws, so callers fire it without awaiting.
 */
export async function trackAutonomousActionUndone(p: AutonomousActionUndoneProps): Promise<void> {
	try {
		await capturePosthogEvent('autonomous_action_undone', p.actorId, {
			workspace_id: p.workspaceId,
			actor_id: p.actorId,
			action_kind: p.actionKind,
			rule_id: p.ruleId,
			tier: p.tier,
			action_id: p.actionId,
			via: p.via,
		})
	} catch (err) {
		logger.warn('Failed to emit autonomous_action_undone', {
			actionId: p.actionId,
			error: String(err),
		})
	}
}
