import { diffLines } from '@/lib/line-diff'
import { describe, expect, it } from 'vitest'

describe('diffLines', () => {
	it('marks an added and a removed line and keeps unchanged ones', () => {
		const lines = diffLines('a\nb\nc', 'a\nB\nc')
		expect(lines).toEqual([
			{ kind: 'same', text: 'a' },
			{ kind: 'remove', text: 'b' },
			{ kind: 'add', text: 'B' },
			{ kind: 'same', text: 'c' },
		])
	})

	it('folds a long unchanged run away from the change', () => {
		const before = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n')
		const after = `${before}\nlast`
		const lines = diffLines(before, after, 2)
		expect(lines[0]).toEqual({ kind: 'fold', count: 28 })
		expect(lines.at(-1)).toEqual({ kind: 'add', text: 'last' })
	})

	it('returns no lines for identical text', () => {
		expect(diffLines('same\ntext', 'same\ntext')).toEqual([])
	})
})
