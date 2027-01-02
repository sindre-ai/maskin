import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DOORS } from '../../../lib/mandates/doors'

const SRC = join(__dirname, '..', '..', '..')

/** The calls that decide an access question or hold a call. A file that makes one is a door. */
const DECIDING_CALLS =
	/\b(checkPilotHold|holdOutsideFlow|decideToolCallByRules|decideSend|decideSendWithCause|holdAgentObjectWrite|isAgentStopped|agentStopKind|resolveToolAccess)\(/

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

describe('the list of doors to the one resolver', () => {
	const found = sourceFiles(SRC)
		.filter((file) => DECIDING_CALLS.test(readFileSync(file, 'utf8')))
		.map((file) => relative(SRC, file))
		.sort()

	it('lists every file that decides or holds a call', () => {
		const missing = found.filter((file) => !DOORS[file])
		expect(missing, 'add each file to DOORS in lib/mandates/doors.ts, with how it asks').toEqual([])
	})

	it('lists no file that no longer decides or holds a call', () => {
		const gone = Object.keys(DOORS).filter((file) => !found.includes(file))
		expect(gone).toEqual([])
	})

	it('puts a refusal text on every door', () => {
		for (const [file, door] of Object.entries(DOORS)) {
			expect(door.refuses.length, file).toBeGreaterThan(0)
		}
	})
})
