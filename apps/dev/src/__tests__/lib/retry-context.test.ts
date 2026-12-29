import { describe, expect, it } from 'vitest'

import {
	buildRetryContextBlock,
	failureOf,
	stripRetryContext,
	withRetryContext,
} from '../../lib/retry-context'

describe('buildRetryContextBlock', () => {
	it('carries the failure and the progress note', () => {
		const block = buildRetryContextBlock({
			reasonCode: 'timeout',
			reasonLine: 'The run hit its time limit.',
			note: {
				done: 'Helper written',
				left: 'Wire the scheduler',
				branch: 'feat/task-1-retry',
				files: ['a.ts', 'b.ts'],
			},
		})
		expect(block).toContain('What went wrong (timeout): The run hit its time limit.')
		expect(block).toContain('Done so far: Helper written')
		expect(block).toContain('Still left: Wire the scheduler')
		expect(block).toContain('Branch: feat/task-1-retry')
		expect(block).toContain('Files touched: a.ts, b.ts')
		expect(block).not.toContain('no progress note')
	})

	it('holds the failure only when there is no note, and says so', () => {
		const block = buildRetryContextBlock({ reasonCode: 'failed', reasonLine: null, note: null })
		expect(block).toContain('What went wrong: failed')
		expect(block).toContain('The earlier attempt left no progress note.')
		expect(block).not.toContain('Done so far')
	})

	it('cuts long note fields and long file lists', () => {
		const block = buildRetryContextBlock({
			reasonCode: 'failed',
			reasonLine: null,
			note: { done: 'x'.repeat(5000), files: Array.from({ length: 30 }, (_, i) => `f${i}.ts`) },
		})
		expect(block.length).toBeLessThan(2500)
		expect(block).toContain('and more')
	})

	it('keeps a note with blank lines in one line, so the block stays one paragraph', () => {
		const block = buildRetryContextBlock({
			reasonCode: 'failed',
			reasonLine: null,
			note: { left: 'one\n\ntwo' },
		})
		expect(block).toContain('Still left: one two')
		expect(block).not.toContain('\n\n')
	})
})

describe('withRetryContext', () => {
	const context = { reasonCode: 'failed', reasonLine: 'Boom' }

	it('puts the block in front of the original prompt', () => {
		const prompt = withRetryContext('Do the thing', context)
		expect(prompt.endsWith('\n\nDo the thing')).toBe(true)
		expect(prompt).toContain('What went wrong (failed): Boom')
	})

	it('replaces the earlier block on a retry of a retry', () => {
		const first = withRetryContext('Do the thing', context)
		const second = withRetryContext(first, { reasonCode: 'timeout', reasonLine: 'Slow' })
		expect(second.match(/did not finish/g)).toHaveLength(1)
		expect(second).toContain('(timeout): Slow')
		expect(second).not.toContain('Boom')
		expect(stripRetryContext(second)).toBe('Do the thing')
	})
})

describe('failureOf', () => {
	it('reads the reason code and the short line from a stored result', () => {
		expect(
			failureOf(
				{
					failure_reason: { reason_code: 'session_limit', human_message: 'Claude limit reached.' },
				},
				'failed',
			),
		).toEqual({ reasonCode: 'session_limit', reasonLine: 'Claude limit reached.' })
	})

	it('falls back to the given code when nothing was classified', () => {
		expect(failureOf(null, 'timeout')).toEqual({ reasonCode: 'timeout', reasonLine: null })
	})
})
