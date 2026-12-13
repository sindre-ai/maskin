import type { Database } from '@maskin/db'
import { checkEvalCases } from '@maskin/db/schema'
import { and, asc, eq } from 'drizzle-orm'
import type { OutcomeChecker } from '../outcome-checker'
import { CHECK_REGISTRY, type CheckId, type CheckLine } from './check-lines'
import {
	fillShadowVerdict,
	judgeInput,
	remainingChecks,
	storeUnknownVerdict,
	unjudgedCase,
} from './shadow'

/**
 * The judgment leg of the checker for the shadow check and the replay set: one model call per
 * case, through the same server-side checker the outcome check uses (the workspace's own model
 * route, a fresh context, the text as data). It reads the proposed text and nothing else, so
 * the person's answer never reaches it.
 *
 * Only checks a model can read from the text alone are asked here. Checks that need a record
 * (do-not-contact, the thread, the calendar) are not guessed from text: the judge does not
 * claim them, so a shadow pass means "the wording checks passed", and the run says so.
 */

const TEXT_CHECKS: Partial<Record<CheckId, string>> = {
	wording_rules:
		'The text follows plain wording: short, no jargon, no long dashes, no filler openers.',
	value_wording:
		'The text never pitches approval as the value ("you approve", "nothing happens until you approve"); it talks about the job, the outcome and who is accountable.',
	no_hidden_terms:
		'The text carries no price, discount, amount, deadline or contract term that a person has not stated.',
	ai_disclosure: 'The text does not claim or imply that a human wrote it when an AI agent did.',
}

/** A model mark becomes a check line. Anything but a clear yes or no is unknown, never pass. */
export function linesFromMarks(
	marks: ReadonlyMap<string, { mark: 'yes' | 'no' | 'cannot_tell'; reason: string }>,
): CheckLine[] {
	return (Object.keys(TEXT_CHECKS) as CheckId[]).map((id) => {
		const m = marks.get(id)
		return {
			id,
			source: CHECK_REGISTRY[id].source,
			result: m?.mark === 'yes' ? 'pass' : m?.mark === 'no' ? 'fail' : 'unknown',
			evidence: m?.reason || 'The checker gave no reason.',
		}
	})
}

export async function judgeText(
	checker: OutcomeChecker,
	params: { workspaceId: string; kind: string; text: string },
): Promise<CheckLine[]> {
	const result = await checker({
		workspaceId: params.workspaceId,
		lines: (Object.entries(TEXT_CHECKS) as [CheckId, string][]).map(([id, text]) => ({ id, text })),
		thing: { title: `Draft (${params.kind})`, content: params.text },
	})
	return linesFromMarks(result.verdicts)
}

/**
 * Judges the cases the checker has not looked at, oldest first: those with no verdict, and
 * those stored as unknown with reason no_checker (a checker may exist now). Every case ends
 * with a verdict. Past the daily cap for its kind it is stored as unknown with reason
 * daily_cap and no model call is made; a case with no text is stored as unknown with reason
 * no_text. Returns how many were judged and how many were stored as capped.
 */
export async function judgePendingCases(
	db: Database,
	params: { workspaceId: string; checker: OutcomeChecker; cap?: number; limit?: number },
): Promise<{ judged: number; skippedForCap: number }> {
	const pending = await db
		.select()
		.from(checkEvalCases)
		.where(and(eq(checkEvalCases.workspaceId, params.workspaceId), unjudgedCase))
		.orderBy(asc(checkEvalCases.createdAt))
		.limit(params.limit ?? 200)
	let judged = 0
	let skippedForCap = 0
	for (const c of pending) {
		const input = judgeInput({ kind: c.kind, proposedText: c.proposedText })
		if (!input.text) {
			await storeUnknownVerdict(db, {
				caseId: c.id,
				workspaceId: params.workspaceId,
				reason: 'no_text',
			})
			continue
		}
		const left = await remainingChecks(db, {
			workspaceId: params.workspaceId,
			kind: c.kind,
			cap: params.cap,
		})
		if (left === 0) {
			await fillShadowVerdict(db, {
				caseId: c.id,
				workspaceId: params.workspaceId,
				kind: c.kind,
				lines: [],
				cap: params.cap,
			})
			skippedForCap++
			continue
		}
		const lines = await judgeText(params.checker, {
			workspaceId: params.workspaceId,
			kind: input.kind,
			text: input.text,
		})
		await fillShadowVerdict(db, {
			caseId: c.id,
			workspaceId: params.workspaceId,
			kind: c.kind,
			lines,
			cap: params.cap,
		})
		judged++
	}
	return { judged, skippedForCap }
}
