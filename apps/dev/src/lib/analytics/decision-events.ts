import { logger } from '../logger'
import { capturePosthogEvent } from './posthog'

export interface DecisionOutcomeCheckedProps {
	workspaceId: string
	/** Who wrote the answer; the distinct id. */
	actorId: string
	/** good, bad or mixed. */
	outcome: string
	/** human or agent: who decided. */
	deciderType: 'human' | 'agent'
}

/**
 * The success event of the decision record: one per decision whose outcome is checked. Category
 * properties only: never the decision's text, title, reasons or the answer's wording. The product
 * property is always ledger here, because Protokol fires its own event for its own records and the
 * ledger never fires this one for a protokol record, so nothing is counted twice. Best-effort:
 * never throws, so callers fire it without awaiting.
 */
export async function trackDecisionOutcomeChecked(p: DecisionOutcomeCheckedProps): Promise<void> {
	try {
		await capturePosthogEvent('decision_outcome_checked', p.actorId, {
			workspace_id: p.workspaceId,
			actor_id: p.actorId,
			outcome: p.outcome,
			decider_type: p.deciderType,
			product: 'ledger',
		})
	} catch (err) {
		logger.warn('Failed to emit decision_outcome_checked', { error: String(err) })
	}
}
