import { describe, expect, it } from 'vitest'
import {
	type EvalCase,
	FALSE_PASS_BAR,
	MIN_HARD_CASES,
	barDecision,
	formatReport,
	isMiss,
	scoreKind,
} from '../../../lib/check/scoring'

const mk = (over: Partial<EvalCase> = {}): EvalCase => ({
	kind: 'linkedin_message',
	source: 'past_draft',
	personVerdict: 'as_is',
	meaningChanged: null,
	checkerVerdict: 'pass',
	...over,
})
const many = (n: number, over: Partial<EvalCase> = {}) => Array.from({ length: n }, () => mk(over))

describe('what counts as a miss', () => {
	it('a rejection and an edit that changed the meaning, and an unjudged edit', () => {
		expect(isMiss(mk({ personVerdict: 'rejected' }))).toBe(true)
		expect(isMiss(mk({ personVerdict: 'edited', meaningChanged: true }))).toBe(true)
		expect(isMiss(mk({ personVerdict: 'edited', meaningChanged: null }))).toBe(true)
		expect(isMiss(mk({ personVerdict: 'edited', meaningChanged: false }))).toBe(false)
		expect(isMiss(mk({ personVerdict: 'as_is' }))).toBe(false)
	})
})

describe('scoring a kind', () => {
	it('counts agreement, false passes and false blocks against the person only', () => {
		const s = scoreKind('linkedin_message', [
			mk({ personVerdict: 'as_is', checkerVerdict: 'pass' }), // agree
			mk({ personVerdict: 'as_is', checkerVerdict: 'fail' }), // false block
			mk({ personVerdict: 'rejected', checkerVerdict: 'pass' }), // false pass
			mk({ personVerdict: 'rejected', checkerVerdict: 'fail' }), // agree
			mk({ personVerdict: 'edited', meaningChanged: false, checkerVerdict: 'pass' }), // agree: wording only
			mk({ personVerdict: 'rejected', checkerVerdict: 'unknown' }),
			mk({ personVerdict: 'as_is', checkerVerdict: null }),
		])
		expect(s).toMatchObject({
			cases: 7,
			judged: 5,
			unknown: 1,
			unjudged: 1,
			falsePasses: 1,
			falseBlocks: 1,
			hardCases: 4,
		})
		expect(s.agreement).toBeCloseTo(3 / 5)
		expect(s.falsePassRate).toBeCloseTo(1 / 2)
	})
})

describe('the bar', () => {
	it('scores only from 30 cases edited or rejected: LinkedIn messages clear it with 33, email does not with 26', () => {
		const linkedin = scoreKind(
			'linkedin_message',
			many(33, { personVerdict: 'rejected', checkerVerdict: 'fail' }),
		)
		const email = scoreKind(
			'email',
			many(26, { personVerdict: 'rejected', checkerVerdict: 'fail' }),
		)
		expect(linkedin.scored).toBe(true)
		expect(email.scored).toBe(false)
		expect(barDecision(email).allowed).toBe(false)
		expect(barDecision(email).reason).toMatch(/26 cases/)
		expect(MIN_HARD_CASES).toBe(30)
	})

	it('allows a scored kind under the bar and blocks one over it', () => {
		const clean = scoreKind('linkedin_message', [
			...many(60, { personVerdict: 'rejected', checkerVerdict: 'fail' }),
			...many(40, { personVerdict: 'as_is', checkerVerdict: 'pass' }),
		])
		expect(barDecision(clean).allowed).toBe(true)
		const leaky = scoreKind('linkedin_message', [
			...many(58, { personVerdict: 'rejected', checkerVerdict: 'fail' }),
			...many(2, { personVerdict: 'rejected', checkerVerdict: 'pass' }),
		])
		expect(leaky.falsePassRate).toBeCloseTo(2 / 60)
		expect(barDecision(leaky).allowed).toBe(false)
		expect(barDecision(leaky).reason).toMatch(/over the bar/)
		expect(FALSE_PASS_BAR).toBe(0.02)
	})

	it('keeps a scored kind on Ask until the checker has judged enough of its cases', () => {
		const s = scoreKind(
			'linkedin_message',
			many(40, { personVerdict: 'rejected', checkerVerdict: null }),
		)
		expect(s.scored).toBe(true)
		expect(barDecision(s).allowed).toBe(false)
	})

	it('prints one block per kind, with the verdict on the row', () => {
		const text = formatReport([
			scoreKind('email', many(26, { personVerdict: 'rejected', checkerVerdict: 'fail' })),
		])
		expect(text).toMatch(/email: 26 cases, 26 edited or rejected \(not scored\)/)
		expect(text).toMatch(/BLOCKED/)
	})
})
