import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = join(__dirname, '..', '..', '..')

function sourceFiles(dir: string): string[] {
	const out: string[] = []
	for (const name of readdirSync(dir)) {
		if (name === '__tests__' || name === 'node_modules') continue
		const full = join(dir, name)
		if (statSync(full).isDirectory()) out.push(...sourceFiles(full))
		else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) out.push(full)
	}
	return out
}

/**
 * The decision record is written by the resolver's record function and nothing else. No tool, no
 * route and no object write sets an event's action from what a caller sent, and no other file
 * writes the record's action.
 */
describe('who can write the decision record', () => {
	const files = sourceFiles(SRC).map((file) => ({
		path: relative(SRC, file),
		text: readFileSync(file, 'utf8'),
	}))

	it('writes the gate decision action from one file only', () => {
		const writers = files
			.filter((f) => /action:\s*GATE_DECISION_ACTION/.test(f.text))
			.map((f) => f.path)
		expect(writers).toEqual(['lib/mandates/record.ts'])
	})

	it('never takes an event action from what a caller sent', () => {
		const offenders = files
			.filter((f) =>
				/recordEvent(Returning)?\([^)]*action:\s*(body|input|parsed|params|payload|c\.req)/s.test(
					f.text,
				),
			)
			.map((f) => f.path)
		expect(offenders).toEqual([])
	})
})
