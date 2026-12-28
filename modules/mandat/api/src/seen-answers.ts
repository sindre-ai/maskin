import type { DoneLevel, GateOutcome } from '@maskin/shared'
import type { SeenBy, StepUpEvidence } from './use-case'

/**
 * Which answers a person saw, for one grant (agent, capability, object type). This is the pure
 * part: it turns what the decision record already holds into the rows the step-up function takes.
 * It reads no database and no clock, and it never holds message text: a fact below is a verdict,
 * a level or a timestamp, never the words of a draft.
 *
 * A person saw an answer when they answered a card (the draft's case row, whatever the verdict) or
 * a source passed in by the caller says so (a digest they opened, a weekly sample they read). A
 * source that is missing or empty counts as zero: silence is never a yes.
 */

/** Follow-up outcomes that mean a person undid, cancelled or reworked the action, or it went wrong. */
export const WRONG_OUTCOMES: readonly string[] = [
	'cancel',
	'edit_after_release',
	'bounce',
	'complaint',
]

/** What a person said on the card. Null when nobody answered. */
export type CardVerdict = 'as_is' | 'edited' | 'rejected' | null

/** The checker's verdict on the answer, when it ran. */
export type CheckerVerdict = 'pass' | 'fail' | 'unknown' | null

/** One gated action on the grant, with what the record holds around it. */
export interface AnswerFacts {
	/** The decision record's event id. */
	decisionEventId: number
	/** When the decision was written, ISO. */
	at: string
	outcome: GateOutcome
	/** The agent's model when it acted (provider and model), or null when the record has none. */
	model: string | null
	/** What the person did on the card, from the answered draft's case row. */
	cardVerdict: CardVerdict
	/** A held send of this action was cancelled by a person. */
	cancelled: boolean
	/** The checker's verdict, from the case row or the shadow follow-up. */
	checker: CheckerVerdict
	/** The outcome follow-ups of this decision, oldest first. */
	outcomes: readonly { outcome: string; done: DoneLevel }[]
}

export interface SeenAnswerOptions {
	/**
	 * Whether the grant came from a use case and so carries done-when lines. A grant set by hand has
	 * none: a clean answer is then only seen and not corrected.
	 */
	hasDoneWhen: boolean
	/**
	 * Answers seen some other way, by decision event id: a digest the person opened, one in the
	 * weekly sample they read. Empty or missing counts as zero.
	 */
	seenElsewhere?: ReadonlyMap<number, SeenBy>
	/**
	 * When a new tool tag last came onto the grant, if any. An answer before that is in an earlier
	 * epoch, so the count starts again from the first answer after it.
	 */
	toolTagsAddedAt?: Date | null
	/**
	 * When a person last tapped Mark wrong on this grant. The count restarts there: answers before
	 * it are in an earlier epoch, the same way as before a new tool tag.
	 */
	countRestartedAt?: Date | null
}

const BEFORE_TAGS = '|before-new-tag'

const DONE_RANK: Record<DoneLevel, number> = {
	unverified: 0,
	reported: 1,
	confirmed: 2,
	verified: 3,
}

/** The highest level of done any follow-up reached, or unverified when none says. */
function reachedDone(outcomes: AnswerFacts['outcomes']): DoneLevel {
	let best: DoneLevel = 'unverified'
	for (const o of outcomes) if (DONE_RANK[o.done] > DONE_RANK[best]) best = o.done
	return best
}

/** Whether the person corrected, undid or marked the answer wrong. */
export function wasWrong(a: AnswerFacts): boolean {
	return (
		a.cancelled ||
		a.cardVerdict === 'edited' ||
		a.cardVerdict === 'rejected' ||
		a.outcomes.some((o) => WRONG_OUTCOMES.includes(o.outcome))
	)
}

/**
 * Whether the checker agreed with the person: it passed an answer the person left alone, or it
 * flagged one the person corrected or stopped. A disagreement either way is not agreed, and an
 * answer the checker did not run on (or could not judge) is null.
 */
export function checkerAgreed(a: AnswerFacts): boolean | null {
	if (a.checker !== 'pass' && a.checker !== 'fail') return null
	return a.checker === 'pass' ? !wasWrong(a) : wasWrong(a)
}

/**
 * The evidence rows for one grant, oldest first, and the epoch the count is now in. A refused
 * action is not an answer and is left out. The epoch of an answer is the agent's model then, plus
 * a marker when it came before the latest new tool tag; the current epoch is the model of the
 * newest answer. The count itself, and its restarts, stay in stepUpOffer.
 */
export function buildStepUpEvidence(
	answers: readonly AnswerFacts[],
	options: SeenAnswerOptions,
): { evidence: StepUpEvidence[]; currentEpoch: string } {
	// Both a new tool tag and a Mark wrong start the count again: the later of the two is the line.
	const restartAts = [options.toolTagsAddedAt, options.countRestartedAt]
		.map((d) => d?.getTime())
		.filter((t): t is number => t !== undefined)
	const tagsAt = restartAts.length > 0 ? Math.max(...restartAts) : null
	const ordered = answers
		.filter((a) => a.outcome !== 'refuse')
		.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.decisionEventId - b.decisionEventId))
	const evidence = ordered.map((a): StepUpEvidence => {
		const wrong = wasWrong(a)
		const seenBy: SeenBy | null =
			a.cardVerdict !== null || a.cancelled
				? 'card'
				: (options.seenElsewhere?.get(a.decisionEventId) ?? null)
		const reached = reachedDone(a.outcomes)
		// With no done-when lines there is nothing to hold: seen and not corrected is the whole test.
		const doneLevel: DoneLevel = options.hasDoneWhen ? reached : 'confirmed'
		const early = tagsAt !== null && new Date(a.at).getTime() < tagsAt
		return {
			at: a.at,
			wrong,
			seenBy,
			doneLevel,
			checkerAgreed: checkerAgreed(a),
			epoch: `${a.model ?? 'unknown'}${early ? BEFORE_TAGS : ''}`,
		}
	})
	const newest = ordered[ordered.length - 1]
	return { evidence, currentEpoch: newest ? (newest.model ?? 'unknown') : 'unknown' }
}
