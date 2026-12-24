import { describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

import {
	buildContinueContextBlock,
	stripRetryContext,
	withContinueContext,
	withRetryContext,
} from '../../lib/retry-context'
import { decideContinue, factsSignature, questionFor } from '../../services/work-continue'

const facts = { statusReached: false, producedCount: 0 }
const note = {
	done: 'Wrote the helper',
	left: 'Wire the button',
	branch: 'feat/x',
	files: ['b.ts', 'a.ts'],
}

describe('factsSignature', () => {
	it('is the same for the same facts and note, whatever the file order', () => {
		const a = factsSignature(facts, note)
		const b = factsSignature(facts, { ...note, files: ['a.ts', 'b.ts'] })
		expect(a).toBe(b)
	})

	it('changes when the note, the produced count or the status changes', () => {
		const base = factsSignature(facts, note)
		expect(factsSignature(facts, { ...note, left: 'Wire the form' })).not.toBe(base)
		expect(factsSignature({ ...facts, producedCount: 1 }, note)).not.toBe(base)
		expect(factsSignature({ ...facts, statusReached: true }, note)).not.toBe(base)
	})

	it('treats a missing note as an empty one', () => {
		expect(factsSignature(facts, null)).toBe(
			factsSignature(facts, { done: null, left: null, branch: null, files: [] }),
		)
	})
})

describe('decideContinue', () => {
	const item = { attemptCount: 1, maxAttempts: 3, continueSig: null, signature: 's1' }

	it('starts the next attempt on a first continue', () => {
		expect(decideContinue(item)).toBe('start')
	})

	it('blocks instead of starting a third run when the facts did not change', () => {
		expect(decideContinue({ ...item, attemptCount: 2, continueSig: 's1' })).toBe('no_change')
	})

	it('starts when the facts changed since the last continue', () => {
		expect(decideContinue({ ...item, attemptCount: 2, continueSig: 'older' })).toBe('start')
	})

	it('blocks at the attempt cap', () => {
		expect(decideContinue({ ...item, attemptCount: 3 })).toBe('attempts')
	})

	it('reads no change before the cap', () => {
		expect(decideContinue({ ...item, attemptCount: 3, continueSig: 's1' })).toBe('no_change')
	})
})

describe('questionFor', () => {
	const none = { progress: null, finalText: null, maxAttempts: 3 }

	it('asks what the agent said is left', () => {
		expect(questionFor('human', { ...none, progress: note })).toBe('Wire the button')
	})

	it('falls back to the last message, then to a plain default', () => {
		expect(questionFor('human', { ...none, finalText: 'I need the API key.' })).toBe(
			'I need the API key.',
		)
		expect(questionFor('human', none)).toContain('needs a person')
	})

	it('clips a long answer', () => {
		const long = 'x'.repeat(2000)
		expect(questionFor('human', { ...none, finalText: long }).length).toBeLessThanOrEqual(400)
	})

	it('names the cap and the loop in their own words', () => {
		expect(questionFor('attempts', none)).toContain('3 attempts')
		expect(questionFor('no_change', none)).toContain('changed nothing')
	})
})

describe('continue context block', () => {
	it('carries the progress note and says nothing failed', () => {
		const block = buildContinueContextBlock(note)
		expect(block).toContain('Done so far: Wrote the helper')
		expect(block).toContain('Still left: Wire the button')
		expect(block).not.toContain('What went wrong')
	})

	it('says so when the attempt wrote no note', () => {
		expect(buildContinueContextBlock(null)).toContain('left no progress note')
	})

	it('does not stack: a continue of a continue replaces the block', () => {
		const once = withContinueContext('Drive the task', note)
		const twice = withContinueContext(once, { ...note, done: 'Wired the button' })
		expect(twice.match(/Before you start/g)).toHaveLength(1)
		expect(twice).toContain('Wired the button')
		expect(twice.endsWith('Drive the task')).toBe(true)
	})

	it('replaces a retry block as well', () => {
		const retried = withRetryContext('Drive the task', { reasonCode: 'timeout', reasonLine: null })
		expect(stripRetryContext(withContinueContext(retried, note))).toBe('Drive the task')
	})
})
