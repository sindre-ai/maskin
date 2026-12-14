import type { Database } from '@maskin/db'
import { checkEvalCases } from '@maskin/db/schema'
import { and, eq, isNotNull } from 'drizzle-orm'
import { type KindScore, scoreByKind } from '../check/scoring'

/**
 * The owner's verdict on a rehearsed output, and the counts the page shows per kind.
 *
 * A rehearsal case starts `pending`. The owner gives it one of the same three answers an Ask gets
 * (good, edit, reject), stored in the same shape: as_is, edited or rejected, with the edited text
 * and the optional reason. Nothing here touches check_results, so no verdict can release a send.
 */

export type RehearsalVerdict = 'good' | 'edit' | 'reject'

export interface VerdictParams {
	workspaceId: string
	decisionEventId: number
	actorId: string
	verdict: RehearsalVerdict
	/** The text the owner ended with, for an edit. Ignored for good and reject. */
	editedText?: string | null
	/** The owner's optional reason, stored for a reject. */
	reason?: string | null
}

/** The case id the verdict landed on, or null when no pending rehearsal case matches. */
export async function recordRehearsalVerdict(
	db: Database,
	params: VerdictParams,
): Promise<string | null> {
	if (params.verdict === 'edit' && !params.editedText?.trim()) {
		throw new Error('An edit needs the edited text')
	}
	const personVerdict =
		params.verdict === 'good' ? 'as_is' : params.verdict === 'edit' ? 'edited' : 'rejected'
	const [updated] = await db
		.update(checkEvalCases)
		.set({
			personVerdict,
			finalText: params.verdict === 'edit' ? (params.editedText ?? null) : null,
			// An edit nobody has judged counts as changing the meaning, the err-safe reading in scoring.
			meaningChanged: null,
			cancelReason:
				params.verdict === 'reject' && params.reason?.trim() ? params.reason.trim() : null,
			answeredBy: params.actorId,
		})
		.where(
			and(
				eq(checkEvalCases.workspaceId, params.workspaceId),
				eq(checkEvalCases.decisionEventId, params.decisionEventId),
				eq(checkEvalCases.source, 'rehearsal'),
				eq(checkEvalCases.personVerdict, 'pending'),
			),
		)
		.returning({ id: checkEvalCases.id })
	return updated?.id ?? null
}

/**
 * The rehearsal count and false pass rate per kind, for one flow or every flow. Counts and rates
 * only, never message text. Pending cases are counted apart and left out of the score, so a
 * rehearsed case that nobody has judged cannot move a rate.
 */
export async function rehearsalSummary(
	db: Database,
	params: { workspaceId: string; flowId?: string | null },
): Promise<KindScore[]> {
	const flowFilter = params.flowId
		? and(
				eq(checkEvalCases.workspaceId, params.workspaceId),
				eq(checkEvalCases.source, 'rehearsal'),
				eq(checkEvalCases.flowId, params.flowId),
			)
		: and(
				eq(checkEvalCases.workspaceId, params.workspaceId),
				eq(checkEvalCases.source, 'rehearsal'),
			)
	const rows = await db
		.select({
			kind: checkEvalCases.kind,
			personVerdict: checkEvalCases.personVerdict,
			meaningChanged: checkEvalCases.meaningChanged,
			checkerVerdict: checkEvalCases.checkerVerdict,
		})
		.from(checkEvalCases)
		.where(flowFilter)
	const cases: Array<{
		kind: string
		source: 'rehearsal'
		personVerdict: 'as_is' | 'edited' | 'rejected' | 'pending'
		meaningChanged: boolean | null
		checkerVerdict: 'pass' | 'fail' | 'unknown' | null
	}> = []
	for (const row of rows) {
		if (row.personVerdict === 'pending') {
			cases.push({
				kind: row.kind,
				source: 'rehearsal',
				personVerdict: 'pending',
				meaningChanged: row.meaningChanged,
				checkerVerdict: row.checkerVerdict as 'pass' | 'fail' | 'unknown' | null,
			})
			continue
		}
		cases.push({
			kind: row.kind,
			source: 'rehearsal',
			personVerdict: row.personVerdict as 'as_is' | 'edited' | 'rejected',
			meaningChanged: row.meaningChanged,
			checkerVerdict: row.checkerVerdict as 'pass' | 'fail' | 'unknown' | null,
		})
	}
	return scoreByKind(cases)
}

/** Every flow's summary, keyed by flow id. Used when the page asks without a flow. */
export async function rehearsalSummaryByFlow(
	db: Database,
	params: { workspaceId: string },
): Promise<Array<{ flowId: string | null; kinds: KindScore[] }>> {
	const flowIds = await db
		.selectDistinct({ flowId: checkEvalCases.flowId })
		.from(checkEvalCases)
		.where(
			and(eq(checkEvalCases.workspaceId, params.workspaceId), isNotNull(checkEvalCases.flowId)),
		)
	const flows: Array<{ flowId: string | null; kinds: KindScore[] }> = []
	for (const { flowId } of flowIds) {
		flows.push({
			flowId,
			kinds: await rehearsalSummary(db, { workspaceId: params.workspaceId, flowId }),
		})
	}
	return flows
}
