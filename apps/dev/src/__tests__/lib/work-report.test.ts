import { describe, expect, it } from 'vitest'
import { cleanNoteText, mergeProgress } from '../../lib/work-report'

const NOW = new Date('2026-12-23T10:00:00.000Z')

describe('cleanNoteText', () => {
	it('cuts key and token shapes out of a note', () => {
		const out = cleanNoteText(
			'used sk-abcdefghijklmnopqrstuv and ghp_abcdefghijklmnopqrstuvwxyz',
			500,
		)
		expect(out).toBe('used [redacted] and [redacted]')
	})
	it('caps the length', () => {
		expect(cleanNoteText('a'.repeat(50), 10)).toHaveLength(10)
	})
})

describe('mergeProgress', () => {
	it('starts a note from the first report', () => {
		const note = mergeProgress(
			null,
			{
				done: 'wrote the route',
				left: 'tests',
				branch: 'feat/x',
				files: ['a.ts'],
				self_report: 'continue',
			},
			NOW,
		)
		expect(note).toEqual({
			done: 'wrote the route',
			left: 'tests',
			branch: 'feat/x',
			files: ['a.ts'],
			self_report: 'continue',
			updated_at: NOW.toISOString(),
		})
	})

	it('changes only the fields a later call sends', () => {
		const first = mergeProgress(
			null,
			{ done: 'a', left: 'b', branch: 'feat/x', files: ['a.ts'] },
			NOW,
		)
		const second = mergeProgress(first, { left: '', self_report: 'done' }, NOW)
		expect(second.done).toBe('a')
		expect(second.left).toBeNull()
		expect(second.branch).toBe('feat/x')
		expect(second.files).toEqual(['a.ts'])
		expect(second.self_report).toBe('done')
	})

	it('keeps at most 20 files', () => {
		const files = Array.from({ length: 30 }, (_, i) => `f${i}.ts`)
		expect(mergeProgress(null, { files }, NOW).files).toHaveLength(20)
	})
})
