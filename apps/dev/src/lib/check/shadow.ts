import type { Database } from '@maskin/db'
import { checkEvalCases, objects } from '@maskin/db/schema'
import { and, eq, gte, isNotNull, sql } from 'drizzle-orm'
import { logger } from '../logger'
import { type CheckLine, verdictOf } from './check-lines'
import { findCheckers } from './checker-role'
import { classifyDraft, loadDraftHistory } from './draft-history'
import type { CheckerVerdict, PersonVerdict } from './scoring'

/**
 * The shadow check: when a person answers an Ask on a send, the checker's would-be verdict on
 * the text the agent proposed is stored next to the person's answer, and acts on nothing.
 *
 *  - It lives in check_eval_cases, never in check_results. The send gate reads only
 *    check_results (lib/check/results.ts), so a shadow pass cannot release any text, now or
 *    after a row moves up. A test pins that the gate module never touches this table.
 *  - The checker's input is the proposed text, never the person's answer. The case row holds
 *    both, but the judge is handed only `proposedText` (see `judgeInput`).
 *  - A daily cap per kind limits what judging costs. Past it the verdict is stored as unknown
 *    with the reason, never as pass.
 *
 * Judging itself is a separate step (`fillShadowVerdict`): the answer path only writes the
 * case, so a person's tap never waits on a checker.
 */

/** Cases the checker may judge per kind per day, workspace-wide. A row setting later. */
export const DEFAULT_DAILY_CHECK_CAP = 40

export interface ShadowAnswer {
	workspaceId: string
	objectId: string
	kind: string
	answeredBy: string
	personVerdict: PersonVerdict
	proposedText: string | null
	finalText: string | null
}

/**
 * Writes the case when a person answers an Ask on a send. One case per draft: a second answer
 * on the same draft leaves the first. Never throws: the answer must not fail because the
 * record of it did. Returns whether a case was added.
 */
export async function recordShadowCase(db: Database, answer: ShadowAnswer): Promise<boolean> {
	try {
		const checkers = await findCheckers(db, answer.workspaceId)
		const inserted = await db
			.insert(checkEvalCases)
			.values({
				workspaceId: answer.workspaceId,
				kind: answer.kind,
				objectId: answer.objectId,
				source: 'ask_card',
				proposedText: answer.proposedText,
				finalText: answer.finalText,
				personVerdict: answer.personVerdict,
				answeredBy: answer.answeredBy,
				// No checker found: no shadow. The case is kept as unknown so the gap is visible.
				...(checkers.length === 0
					? { checkerVerdict: 'unknown' as const, unknownReason: 'no_checker' }
					: {}),
			})
			.onConflictDoNothing()
			.returning({ id: checkEvalCases.id })
		return inserted.length > 0
	} catch (err) {
		logger.error('Could not record the shadow case for an answered draft', {
			workspaceId: answer.workspaceId,
			objectId: answer.objectId,
			error: err instanceof Error ? err.message : String(err),
		})
		return false
	}
}

/** What the judge may read. The person's answer is deliberately not in it. */
export function judgeInput(c: { kind: string; proposedText: string | null }) {
	return { kind: c.kind, text: c.proposedText }
}

/** How many cases of this kind the checker judged (pass or fail) since `since`. */
export async function judgedToday(
	db: Database,
	params: { workspaceId: string; kind: string; since: Date },
): Promise<number> {
	const [row] = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(checkEvalCases)
		.where(
			and(
				eq(checkEvalCases.workspaceId, params.workspaceId),
				eq(checkEvalCases.kind, params.kind),
				isNotNull(checkEvalCases.checkerVerdict),
				sql`${checkEvalCases.checkerVerdict} <> 'unknown'`,
				gte(checkEvalCases.judgedAt, params.since),
			),
		)
	return Number(row?.n ?? 0)
}

/** Checks left today for this kind. A judge asks before it spends anything on a case. */
export async function remainingChecks(
	db: Database,
	params: { workspaceId: string; kind: string; cap?: number; now?: Date },
): Promise<number> {
	const now = params.now ?? new Date()
	const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
	const used = await judgedToday(db, { ...params, since: dayStart })
	return Math.max(0, (params.cap ?? DEFAULT_DAILY_CHECK_CAP) - used)
}

/**
 * A case the checker has not judged: no verdict yet, or one stored as unknown only because no
 * checker existed when the person answered. Every other stored verdict is final.
 */
export const unjudgedCase = sql`(${checkEvalCases.checkerVerdict} IS NULL OR (${checkEvalCases.checkerVerdict} = 'unknown' AND ${checkEvalCases.unknownReason} = 'no_checker'))`

/**
 * Stores the checker's verdict on a case. Over the daily cap the verdict is stored as
 * unknown with reason daily_cap, whatever the lines said. Only an unjudged case is filled
 * (see `unjudgedCase`), so a stored verdict is never overwritten.
 */
export async function fillShadowVerdict(
	db: Database,
	params: {
		caseId: string
		workspaceId: string
		kind: string
		lines: readonly CheckLine[]
		cap?: number
		now?: Date
	},
): Promise<{ verdict: CheckerVerdict; capped: boolean }> {
	const now = params.now ?? new Date()
	const capped = (await remainingChecks(db, { ...params, now })) === 0
	const verdict: CheckerVerdict = capped ? 'unknown' : verdictOf(params.lines)
	await db
		.update(checkEvalCases)
		.set({
			checkerVerdict: verdict,
			checks: capped ? null : params.lines,
			unknownReason: capped ? 'daily_cap' : null,
			judgedAt: now,
		})
		.where(
			and(
				eq(checkEvalCases.id, params.caseId),
				eq(checkEvalCases.workspaceId, params.workspaceId),
				unjudgedCase,
			),
		)
	return { verdict, capped }
}

/** Stores unknown with a reason for a case the checker cannot read, so it is not picked up again. */
export async function storeUnknownVerdict(
	db: Database,
	params: { caseId: string; workspaceId: string; reason: string; now?: Date },
): Promise<void> {
	await db
		.update(checkEvalCases)
		.set({
			checkerVerdict: 'unknown',
			checks: null,
			unknownReason: params.reason,
			judgedAt: params.now ?? new Date(),
		})
		.where(
			and(
				eq(checkEvalCases.id, params.caseId),
				eq(checkEvalCases.workspaceId, params.workspaceId),
				unjudgedCase,
			),
		)
}

/**
 * Called after a person's approval of a draft is saved (the Approve button, a yes in chat or a
 * card reply). Reads the draft's history to tell approved as it was from edited first, and
 * stores the shadow case. Call it after the approval has committed, never inside its
 * transaction, so a failure here cannot undo or poison the approval. Never throws.
 */
export async function recordShadowForApproval(
	db: Database,
	params: { workspaceId: string; objectId: string; kind: string; actorId: string },
): Promise<void> {
	try {
		const [object] = await db
			.select({ content: objects.content })
			.from(objects)
			.where(and(eq(objects.id, params.objectId), eq(objects.workspaceId, params.workspaceId)))
			.limit(1)
		const classified = classifyDraft(
			await loadDraftHistory(db, { workspaceId: params.workspaceId, objectId: params.objectId }),
			object?.content ?? null,
		)
		if (!classified) return
		await recordShadowCase(db, {
			workspaceId: params.workspaceId,
			objectId: params.objectId,
			kind: params.kind,
			answeredBy: params.actorId,
			personVerdict: classified.personVerdict,
			proposedText: classified.proposedText,
			finalText: classified.finalText,
		})
	} catch (err) {
		logger.error('Could not record the shadow case after an approval', {
			workspaceId: params.workspaceId,
			objectId: params.objectId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}
