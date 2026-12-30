import { logger } from '../logger'
import { capturePosthogEvent } from './posthog'

/**
 * Why a scheduled trigger did not start a session. Categories only, no text:
 * - scope_matched_zero: the trigger's scope gate found no work.
 * - workspace_idle: skip_when_idle found no person active since the last run.
 * - first_routine_ceiling: the first flow's scheduled runs reached their spend ceiling.
 * - plan_cap: the workspace's plan is used up, so the run was refused. Sent once per workspace and
 *   billing period (see below), not once per refused run.
 */
export type TriggerSkipReason =
	| 'scope_matched_zero'
	| 'workspace_idle'
	| 'plan_cap'
	| 'first_routine_ceiling'

// A capped workspace has its triggers refused on every tick until the period ends. One plan_cap
// skip per workspace and period is kept in memory, the same guard style as plan_limit_reached (a
// restart sends it once more, which is harmless).
const planCapSent = new Set<string>()
const MAX_REMEMBERED = 5_000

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
	/** For plan_cap only: Unix milliseconds of the period end, or null when none is known. */
	periodEnd?: number | null
}): Promise<void> {
	if (p.reason === 'plan_cap') {
		const key = `${p.workspaceId}:${p.periodEnd ?? 'none'}`
		if (planCapSent.has(key)) return
		if (planCapSent.size >= MAX_REMEMBERED) planCapSent.clear()
		planCapSent.add(key)
	}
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

/** Test hook: forget which plan_cap skips were sent. */
export function resetTriggerSkippedForTest(): void {
	planCapSent.clear()
}
