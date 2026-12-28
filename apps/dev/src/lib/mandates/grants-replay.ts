import type { Database } from '@maskin/db'
import { events } from '@maskin/db/schema'
import { GATE_DECISION_ACTION } from '@maskin/shared'
import { and, asc, eq, gte } from 'drizzle-orm'
import { grantsAgreeWithToday } from './grants-parity'
import type { GateDecisionData } from './record'
import { loadOldMandateRows } from './rows'
import { hasStoredInputs } from './why'

export interface ParityReport {
	/** Decisions in the window. */
	total: number
	/** Decisions with the inputs a replay needs. */
	replayed: number
	/** Replayed decisions where the grants answer the same as the old gate. */
	matched: number
	/** Event ids where they differ. Empty is the only passing result. */
	mismatches: number[]
}

/**
 * Replays the recorded decisions of the last days (30 by default) through the grants lookup and the
 * old gate, on today's rows and the level stored with each decision. Reads only. 100 percent of
 * the replayed decisions must match before any row is moved.
 */
export async function replayParity(
	db: Database,
	p: { workspaceId: string; days?: number; now?: Date },
): Promise<ParityReport> {
	const now = p.now ?? new Date()
	const since = new Date(now.getTime() - (p.days ?? 30) * 24 * 60 * 60 * 1000)
	const decisions = await db
		.select({ id: events.id, data: events.data })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, p.workspaceId),
				eq(events.action, GATE_DECISION_ACTION),
				gte(events.createdAt, since),
			),
		)
		.orderBy(asc(events.id))
	const rows = await loadOldMandateRows(db, p.workspaceId)
	const report: ParityReport = { total: decisions.length, replayed: 0, matched: 0, mismatches: [] }
	for (const decision of decisions) {
		const record = (decision.data ?? null) as Partial<GateDecisionData> | null
		if (!record || !hasStoredInputs(record) || !record.description || !record.inputs) continue
		report.replayed += 1
		if (grantsAgreeWithToday(record.description, rows, record.inputs.level)) report.matched += 1
		else report.mismatches.push(decision.id)
	}
	return report
}
