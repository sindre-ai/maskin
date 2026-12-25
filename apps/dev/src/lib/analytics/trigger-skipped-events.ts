import { logger } from '../logger'
import { capturePosthogEvent } from './posthog'

/**
 * Why a scheduled trigger did not start a session. Categories only, no text:
 * - scope_matched_zero: the trigger's scope gate found no work.
 * - workspace_idle: skip_when_idle found no person active since the last run.
 * - first_routine_ceiling: the first flow's scheduled runs reached their spend ceiling.
 */
export type TriggerSkipReason = 'scope_matched_zero' | 'workspace_idle' | 'first_routine_ceiling'

/**
 * `trigger_skipped`, fired when a scheduled trigger's gate stops a session from starting.
 * With `agent_session_completed.made_change` it is the baseline for the "code finds the work"
 * bet: how many runs the gates saved, and (read against the later hand check) whether a skip
 * hid work that was waiting. Counts, booleans and categories only: ids and a reason, no text.
 *
 * Tier 1 in event-budget.ts, so it is never sampled or capped: a capped counter would read as a
 * lower skip count than the truth. Best-effort: a capture failure never blocks the tick.
 */
export async function trackTriggerSkipped(p: {
	workspaceId: string
	triggerId: string
	agentId: string
	triggerType: string
	reason: TriggerSkipReason
}): Promise<void> {
	try {
		await capturePosthogEvent('trigger_skipped', p.agentId, {
			workspace_id: p.workspaceId,
			trigger_id: p.triggerId,
			agent_id: p.agentId,
			trigger_type: p.triggerType,
			reason: p.reason,
		})
	} catch (err) {
		logger.warn('Failed to emit trigger_skipped', { triggerId: p.triggerId, error: String(err) })
	}
}
