/**
 * A line by line difference between two texts, for showing what a change to a long text would do
 * (a skill's SKILL.md) without two walls of text. Unchanged runs far from a change are folded.
 */

export type DiffLine =
	| { kind: 'same' | 'add' | 'remove'; text: string }
	| { kind: 'fold'; count: number }

/** Above this many cells the exact diff is skipped and the middle shows as removed then added. */
const MAX_CELLS = 4_000_000

function lcsDiff(a: string[], b: string[]): DiffLine[] {
	const n = a.length
	const m = b.length
	if (n * m > MAX_CELLS) {
		return [
			...a.map((text) => ({ kind: 'remove' as const, text })),
			...b.map((text) => ({ kind: 'add' as const, text })),
		]
	}
	// lengths[i][j] = length of the longest common run of a[i..] and b[j..]
	const lengths: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
	const at = (i: number, j: number) => (lengths[i] as Uint32Array)[j] as number
	for (let i = n - 1; i >= 0; i--) {
		const row = lengths[i] as Uint32Array
		for (let j = m - 1; j >= 0; j--) {
			row[j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1))
		}
	}
	const out: DiffLine[] = []
	let i = 0
	let j = 0
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			out.push({ kind: 'same', text: a[i] as string })
			i++
			j++
		} else if (at(i + 1, j) >= at(i, j + 1)) {
			out.push({ kind: 'remove', text: a[i] as string })
			i++
		} else {
			out.push({ kind: 'add', text: b[j] as string })
			j++
		}
	}
	while (i < n) out.push({ kind: 'remove', text: a[i++] as string })
	while (j < m) out.push({ kind: 'add', text: b[j++] as string })
	return out
}

/** The lines of `after` against `before`, with runs of more than 2 * context unchanged lines folded. */
export function diffLines(before: string, after: string, context = 3): DiffLine[] {
	const a = before.split('\n')
	const b = after.split('\n')
	let start = 0
	while (start < a.length && start < b.length && a[start] === b[start]) start++
	let endA = a.length
	let endB = b.length
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
		endA--
		endB--
	}
	const lines: DiffLine[] = [
		...a.slice(0, start).map((text) => ({ kind: 'same' as const, text })),
		...lcsDiff(a.slice(start, endA), b.slice(start, endB)),
		...a.slice(endA).map((text) => ({ kind: 'same' as const, text })),
	]
	return fold(lines, context)
}

function fold(lines: DiffLine[], context: number): DiffLine[] {
	if (lines.every((line) => line.kind === 'same')) return []
	const keep = new Array<boolean>(lines.length).fill(false)
	lines.forEach((line, idx) => {
		if (line.kind === 'same') return
		for (let k = Math.max(0, idx - context); k <= Math.min(lines.length - 1, idx + context); k++) {
			keep[k] = true
		}
	})
	const out: DiffLine[] = []
	let hidden = 0
	lines.forEach((line, idx) => {
		if (keep[idx]) {
			if (hidden > 0) out.push({ kind: 'fold', count: hidden })
			hidden = 0
			out.push(line)
		} else {
			hidden++
		}
	})
	if (hidden > 0) out.push({ kind: 'fold', count: hidden })
	return out
}
