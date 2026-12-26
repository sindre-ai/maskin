import {
	type AnswerFacts,
	buildStepUpEvidence,
	checkerAgreed,
	stepUpOffer,
	wasWrong,
} from '@mandat/api'
import { describe, expect, it } from 'vitest'

const MODEL = 'anthropic:model-a'

let n = 0
/** One answer a person saw on a card and left alone, with its job confirmed done. */
function clean(overrides: Partial<AnswerFacts> = {}): AnswerFacts {
	n++
	return {
		decisionEventId: n,
		at: new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString(),
		outcome: 'ask',
		model: MODEL,
		cardVerdict: 'as_is',
		cancelled: false,
		checker: null,
		outcomes: [{ outcome: 'sent', done: 'confirmed' }],
		...overrides,
	}
}

const many = (count: number, overrides: Partial<AnswerFacts> = {}) =>
	Array.from({ length: count }, () => clean(overrides))

function offerFor(answers: AnswerFacts[], options: Parameters<typeof buildStepUpEvidence>[1]) {
	const { evidence, currentEpoch } = buildStepUpEvidence(answers, options)
	return stepUpOffer({ rung: 'ask', evidence, currentEpoch })
}

describe('buildStepUpEvidence', () => {
	it('returns nothing, and no offer, when no decision exists (the empty case)', () => {
		const { evidence, currentEpoch } = buildStepUpEvidence([], { hasDoneWhen: true })
		expect(evidence).toEqual([])
		expect(currentEpoch).toBe('unknown')
		expect(stepUpOffer({ rung: 'ask', evidence, currentEpoch })).toBeNull()
	})

	it('counts an answered card as seen by card', () => {
		const { evidence } = buildStepUpEvidence([clean()], { hasDoneWhen: true })
		expect(evidence[0]?.seenBy).toBe('card')
		expect(evidence[0]?.wrong).toBe(false)
	})

	it('does not count an answer nobody saw: an automatic action with no card is silence', () => {
		const answers = many(25, { outcome: 'allow', cardVerdict: null })
		const { evidence } = buildStepUpEvidence(answers, { hasDoneWhen: true })
		expect(evidence.every((e) => e.seenBy === null)).toBe(true)
		expect(offerFor(answers, { hasDoneWhen: true })).toBeNull()
	})

	it('counts an automatic action once a digest or the weekly sample shows it was seen', () => {
		const answers = many(20, { outcome: 'allow', cardVerdict: null })
		const seen = new Map(
			answers.map((a, i) => [a.decisionEventId, i % 2 ? 'digest' : 'sample'] as const),
		)
		const offer = offerFor(answers, { hasDoneWhen: true, seenElsewhere: seen })
		expect(offer?.clean).toBe(20)
	})

	it('treats a missing or empty extra source as zero, never as seen', () => {
		const answers = many(20, { outcome: 'allow', cardVerdict: null })
		expect(offerFor(answers, { hasDoneWhen: true })).toBeNull()
		expect(offerFor(answers, { hasDoneWhen: true, seenElsewhere: new Map() })).toBeNull()
	})

	it('leaves a refused action out: it is not an answer', () => {
		const { evidence } = buildStepUpEvidence([clean({ outcome: 'refuse' })], { hasDoneWhen: true })
		expect(evidence).toEqual([])
	})

	it('reads an edit, a rejection, a cancel and a person undo as wrong', () => {
		expect(wasWrong(clean({ cardVerdict: 'edited' }))).toBe(true)
		expect(wasWrong(clean({ cardVerdict: 'rejected' }))).toBe(true)
		expect(wasWrong(clean({ cancelled: true, cardVerdict: null }))).toBe(true)
		expect(
			wasWrong(clean({ outcomes: [{ outcome: 'edit_after_release', done: 'reported' }] })),
		).toBe(true)
		expect(wasWrong(clean({ outcomes: [{ outcome: 'bounce', done: 'unverified' }] }))).toBe(true)
		expect(wasWrong(clean())).toBe(false)
	})

	it('restarts the count after a wrong answer', () => {
		const answers = [...many(19), clean({ cardVerdict: 'edited' }), ...many(5)]
		expect(offerFor(answers, { hasDoneWhen: true })).toBeNull()
		const enough = [...many(19), clean({ cardVerdict: 'edited' }), ...many(20)]
		expect(offerFor(enough, { hasDoneWhen: true })?.clean).toBe(20)
	})

	it('restarts the count after a model change', () => {
		const answers = [
			...many(30, { model: 'anthropic:model-a' }),
			...many(5, { model: 'anthropic:model-b' }),
		]
		expect(offerFor(answers, { hasDoneWhen: true })).toBeNull()
		const later = [...answers, ...many(15, { model: 'anthropic:model-b' })]
		expect(offerFor(later, { hasDoneWhen: true })?.clean).toBe(20)
	})

	it('restarts the count after a new tool tag came onto the grant', () => {
		const before = many(30)
		const tagAddedAt = new Date(Date.UTC(2026, 11, 2))
		const after = many(5, { at: new Date(Date.UTC(2026, 11, 3)).toISOString() })
		expect(
			offerFor([...before, ...after], { hasDoneWhen: true, toolTagsAddedAt: tagAddedAt }),
		).toBeNull()
		expect(offerFor(before, { hasDoneWhen: true })?.clean).toBe(30)
	})

	it('holds an answer to its done-when lines when the grant has them', () => {
		const unverified = many(25, { outcomes: [] })
		expect(offerFor(unverified, { hasDoneWhen: true })).toBeNull()
		const reportedOnly = many(25, { outcomes: [{ outcome: 'sent', done: 'reported' }] })
		expect(offerFor(reportedOnly, { hasDoneWhen: true })).toBeNull()
	})

	it('counts a seen answer that nobody corrected when the grant has no done-when lines', () => {
		const answers = many(20, { outcomes: [] })
		expect(offerFor(answers, { hasDoneWhen: false })?.clean).toBe(20)
		expect(offerFor(answers, { hasDoneWhen: true })).toBeNull()
	})

	it('uses the highest level of done any follow-up reached', () => {
		const answers = many(20, {
			outcomes: [
				{ outcome: 'sent', done: 'reported' },
				{ outcome: 'reply', done: 'verified' },
			],
		})
		expect(offerFor(answers, { hasDoneWhen: true })?.clean).toBe(20)
	})
})

describe('checkerAgreed', () => {
	it('agrees when the checker passed and the person left it alone', () => {
		expect(checkerAgreed(clean({ checker: 'pass' }))).toBe(true)
	})

	it('agrees when the checker flagged it and the person corrected or stopped it', () => {
		expect(checkerAgreed(clean({ checker: 'fail', cardVerdict: 'edited' }))).toBe(true)
		expect(checkerAgreed(clean({ checker: 'fail', cardVerdict: null, cancelled: true }))).toBe(true)
	})

	it('does not agree on a disagreement either way', () => {
		expect(checkerAgreed(clean({ checker: 'pass', cardVerdict: 'rejected' }))).toBe(false)
		expect(checkerAgreed(clean({ checker: 'fail' }))).toBe(false)
	})

	it('is null when the checker did not run or could not judge', () => {
		expect(checkerAgreed(clean({ checker: null }))).toBeNull()
		expect(checkerAgreed(clean({ checker: 'unknown' }))).toBeNull()
	})

	it('feeds the offer: the tile counts agreement only over clean answers', () => {
		const answers = [...many(12, { checker: 'pass' }), ...many(8, { checker: null })]
		const offer = offerFor(answers, { hasDoneWhen: true })
		expect(offer?.clean).toBe(20)
		expect(offer?.checkerAgreed).toBe(12)
	})
})
