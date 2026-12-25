import type { Transaction } from '@maskin/db'
import { actors, type objects } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { trackDecisionOutcomeChecked } from '../analytics/decision-events'
import {
	DECISION_FIELD,
	DECISION_STATUS,
	DECISION_TYPE,
	type DecisionOutcome,
	LEDGER_ASKED_SOURCES,
	OUTCOMES,
} from './fields'

type Row = typeof objects.$inferSelect

const meta = (row: Row): Record<string, unknown> =>
	(row.metadata as Record<string, unknown> | null) ?? {}

/**
 * Fires decision_outcome_checked when a decision record becomes checked with an outcome, whoever
 * wrote the answer (the person's tap, an agent's own update). Never for a protokol record, and
 * never for a record that was already checked, so one record counts once. Called by the one write
 * every object update goes through.
 */
export async function trackDecisionCheckedIfDue(
	tx: Transaction,
	p: { before: Row; after: Row; actorId: string },
): Promise<void> {
	const { before, after } = p
	if (after.type !== DECISION_TYPE) return
	if (after.status !== DECISION_STATUS.checked || before.status === DECISION_STATUS.checked) return
	const m = meta(after)
	const source = m[DECISION_FIELD.source]
	if (typeof source !== 'string' || !LEDGER_ASKED_SOURCES.includes(source)) return
	const outcome = m[DECISION_FIELD.outcome]
	if (!OUTCOMES.includes(outcome as DecisionOutcome)) return
	const deciderId = m[DECISION_FIELD.decider]
	const [decider] =
		typeof deciderId === 'string'
			? await tx.select({ type: actors.type }).from(actors).where(eq(actors.id, deciderId)).limit(1)
			: []
	void trackDecisionOutcomeChecked({
		workspaceId: after.workspaceId,
		actorId: p.actorId,
		outcome: outcome as string,
		deciderType: decider?.type === 'agent' ? 'agent' : 'human',
	})
}
