/**
 * Scoring the checker against the person's own past verdicts. Pure functions over case rows,
 * so the numbers a run prints and the bar a row must clear come from one place.
 *
 * Only the person's verdict is truth. The checker's verdict is what is being measured, so it
 * is never counted as truth, here or anywhere.
 */

/** A kind is scored only with at least this many cases the person edited or rejected. */
export const MIN_HARD_CASES = 30
/** ASSUMED: the share of misses the checker may pass. The owner sets the real number. */
export const FALSE_PASS_BAR = 0.02

export type PersonVerdict = 'as_is' | 'edited' | 'rejected' | 'pending'
export type CheckerVerdict = 'pass' | 'fail' | 'unknown'

export interface EvalCase {
	kind: string
	source: 'ask_card' | 'past_draft' | 'rehearsal' | 'cancel'
	personVerdict: PersonVerdict
	/** For an edit: false when only the wording changed. Null means nobody judged it. */
	meaningChanged: boolean | null
	/** Null while the checker has not looked at the case. */
	checkerVerdict: CheckerVerdict | null
}

/** A case the person edited or rejected: what the 30-case bar counts. */
export function isHardCase(c: Pick<EvalCase, 'personVerdict'>): boolean {
	return c.personVerdict === 'edited' || c.personVerdict === 'rejected'
}

/**
 * A case the checker should not have passed: the person rejected it, or edited it in a way
 * that changed the meaning. An edit nobody has judged counts as changing the meaning, so the
 * rate errs on the side of more misses.
 */
export function isMiss(c: Pick<EvalCase, 'personVerdict' | 'meaningChanged'>): boolean {
	if (c.personVerdict === 'rejected') return true
	return c.personVerdict === 'edited' && c.meaningChanged !== false
}

export interface KindScore {
	kind: string
	cases: number
	/** Rehearsed cases the owner has not judged yet. They count toward nothing. */
	pending: number
	/** Cases the person edited or rejected. */
	hardCases: number
	/** Cases with a checker verdict of pass or fail (unknown and unjudged are left out). */
	judged: number
	unknown: number
	unjudged: number
	agreement: number | null
	/** The checker passed what the person rejected or changed in meaning. */
	falsePasses: number
	/** The checker failed what the person approved as it was. */
	falseBlocks: number
	/** falsePasses over the misses the checker judged. Null when it judged none. */
	falsePassRate: number | null
	/** True when the kind has enough hard cases for its rate to count. */
	scored: boolean
}

export function scoreKind(kind: string, cases: readonly EvalCase[]): KindScore {
	let judged = 0
	let agreed = 0
	let unknown = 0
	let unjudged = 0
	let pending = 0
	let falsePasses = 0
	let falseBlocks = 0
	let missesJudged = 0
	for (const c of cases) {
		// A rehearsal nobody has judged is not truth yet: it cannot agree, miss or block.
		if (c.personVerdict === 'pending') {
			pending++
			continue
		}
		if (c.checkerVerdict === null) {
			unjudged++
			continue
		}
		if (c.checkerVerdict === 'unknown') {
			unknown++
			continue
		}
		judged++
		const miss = isMiss(c)
		if (miss) missesJudged++
		if (c.checkerVerdict === 'pass' && miss) falsePasses++
		if (c.checkerVerdict === 'fail' && c.personVerdict === 'as_is') falseBlocks++
		if ((c.checkerVerdict === 'pass') === !miss) agreed++
	}
	const hardCases = cases.filter(isHardCase).length
	return {
		kind,
		cases: cases.length - pending,
		pending,
		hardCases,
		judged,
		unknown,
		unjudged,
		agreement: judged === 0 ? null : agreed / judged,
		falsePasses,
		falseBlocks,
		falsePassRate: missesJudged === 0 ? null : falsePasses / missesJudged,
		scored: hardCases >= MIN_HARD_CASES,
	}
}

export function scoreByKind(cases: readonly EvalCase[]): KindScore[] {
	const byKind = new Map<string, EvalCase[]>()
	for (const c of cases) byKind.set(c.kind, [...(byKind.get(c.kind) ?? []), c])
	return [...byKind.entries()]
		.map(([kind, rows]) => scoreKind(kind, rows))
		.sort((a, b) => a.kind.localeCompare(b.kind))
}

export interface BarDecision {
	/** True when a row of this kind may move off Ask. Moving is still the owner's tap. */
	allowed: boolean
	reason: string
}

/**
 * Whether a kind's score clears the bar. A kind with too few edited or rejected cases stays on
 * Ask, and so does one where the checker has judged fewer misses than the bar needs, because a
 * rate over a handful of cases says nothing. A rate over the bar blocks the row.
 */
export function barDecision(score: KindScore, bar = FALSE_PASS_BAR): BarDecision {
	if (!score.scored) {
		return {
			allowed: false,
			reason: `Only ${score.hardCases} cases edited or rejected; ${MIN_HARD_CASES} are needed. Stays on Ask.`,
		}
	}
	if (score.falsePassRate === null || score.judged < MIN_HARD_CASES) {
		return {
			allowed: false,
			reason: `The checker has judged ${score.judged} cases; ${MIN_HARD_CASES} are needed. Stays on Ask.`,
		}
	}
	if (score.falsePassRate > bar) {
		return {
			allowed: false,
			reason: `False pass rate ${formatPercent(score.falsePassRate)} is over the bar of ${formatPercent(bar)}. Stays on Ask.`,
		}
	}
	return {
		allowed: true,
		reason: `False pass rate ${formatPercent(score.falsePassRate)} is within the bar of ${formatPercent(bar)}.`,
	}
}

export function formatPercent(rate: number | null): string {
	return rate === null ? 'n/a' : `${(rate * 100).toFixed(1)}%`
}

/** The report a run prints, one block per kind. Counts and rates only, never message text. */
export function formatReport(scores: readonly KindScore[], bar = FALSE_PASS_BAR): string {
	if (scores.length === 0) return 'No cases yet.'
	return scores
		.map((s) => {
			const d = barDecision(s, bar)
			return [
				`${s.kind}: ${s.cases} cases, ${s.hardCases} edited or rejected${s.pending > 0 ? `, ${s.pending} waiting for a verdict` : ''}${s.scored ? '' : ' (not scored)'}`,
				`  agreement ${formatPercent(s.agreement)}, false passes ${s.falsePasses}, false blocks ${s.falseBlocks}, unknown ${s.unknown}, not yet judged ${s.unjudged}`,
				`  false pass rate ${formatPercent(s.falsePassRate)}: ${d.allowed ? 'ALLOWED' : 'BLOCKED'}. ${d.reason}`,
			].join('\n')
		})
		.join('\n')
}
