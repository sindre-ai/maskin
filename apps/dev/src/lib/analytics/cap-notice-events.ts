import { logger } from '../logger'
import { capturePosthogEvent } from './posthog'

/**
 * `cap_notice_sent`, fired when the plan-used-up mail has been delivered to a workspace's owner
 * (task "Mail owners when the cap stops their schedules", bet "Tell owners when their plan cap
 * stops agents"). It is the bet's success event: read against `plan_limit_reached` it gives the
 * share of capped workspaces that were told, and `upgrade_clicked` with source cap_notice gives
 * the owners who acted on it.
 *
 * Names, counts and categories only: the workspace id, the channel and the plan. No address, no
 * name, no text. Tier 1 in event-budget.ts, so it is never sampled or capped. Best-effort: a
 * capture failure never blocks the mail.
 */
export async function trackCapNoticeSent(p: { workspaceId: string; plan: string }): Promise<void> {
	try {
		await capturePosthogEvent('cap_notice_sent', p.workspaceId, {
			workspace_id: p.workspaceId,
			channel: 'email',
			plan: p.plan,
		})
	} catch (err) {
		logger.warn('Failed to emit cap_notice_sent', {
			workspaceId: p.workspaceId,
			error: String(err),
		})
	}
}
