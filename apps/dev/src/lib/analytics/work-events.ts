import { logger } from '../logger'
import { capturePosthogEvent } from './posthog'

interface WorkSettledProps {
	workspaceId: string
	/** The agent that ran the attempt. */
	actorId: string
	workItemId: string
	judgeLabel: 'done' | 'continue' | 'blocked' | 'failed'
	selfReport: 'done' | 'continue' | 'blocked' | null
	/** A reason code from the judge, never free text. */
	reason: string
}

/**
 * Fires `work_settled` once per verdict on an attempt (bet Judge and budget per attempt). Ids and
 * codes only: never the agent's words. Best-effort, never throws.
 */
export async function trackWorkSettled(p: WorkSettledProps): Promise<void> {
	try {
		await capturePosthogEvent('work_settled', p.actorId, {
			workspace_id: p.workspaceId,
			work_item_id: p.workItemId,
			judge_label: p.judgeLabel,
			self_report: p.selfReport,
			reason: p.reason,
			// The platform judged, the agent did not act: keep it out of human activity.
			actor_type: 'system',
		})
	} catch (err) {
		logger.warn('Failed to emit work_settled', { workItemId: p.workItemId, error: String(err) })
	}
}

interface WorkWokenProps {
	workspaceId: string
	actorId: string
	workItemId: string
	/** What woke the item, a code (human_comment today). */
	cause: string
}

/**
 * Fires `work_woken` when a person's reply wakes an item that was blocked on a person (bet Judge
 * and budget per attempt). Ids and codes only. Best-effort, never throws.
 */
export async function trackWorkWoken(p: WorkWokenProps): Promise<void> {
	try {
		await capturePosthogEvent('work_woken', p.actorId, {
			workspace_id: p.workspaceId,
			work_item_id: p.workItemId,
			cause: p.cause,
			actor_type: 'system',
		})
	} catch (err) {
		logger.warn('Failed to emit work_woken', { workItemId: p.workItemId, error: String(err) })
	}
}

interface WorkBlockedProps {
	workspaceId: string
	actorId: string
	workItemId: string
	/** Why the item stopped: a code (human, no_change, attempts). */
	reason: string
	/** Who the question goes to: a person, or nobody could be found. */
	actorKind: 'human' | 'none'
}

/**
 * Fires `work_blocked` once when an item stops for a person (bet Judge and budget per attempt).
 * Ids and codes only. Best-effort, never throws.
 */
export async function trackWorkBlocked(p: WorkBlockedProps): Promise<void> {
	try {
		await capturePosthogEvent('work_blocked', p.actorId, {
			workspace_id: p.workspaceId,
			work_item_id: p.workItemId,
			reason: p.reason,
			actor_kind: p.actorKind,
			actor_type: 'system',
		})
	} catch (err) {
		logger.warn('Failed to emit work_blocked', { workItemId: p.workItemId, error: String(err) })
	}
}
