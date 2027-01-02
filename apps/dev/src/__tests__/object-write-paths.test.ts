import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { OBJECT_UPDATE_CALLERS, OBJECT_WRITE_PATHS } from '../lib/object-write-paths'

/**
 * The list of every place that writes an object row (lib/object-write-paths.ts), kept true. A new
 * writer fails here until it is listed with its reason, and a writer that says it calls the
 * object write check has to call it. This is how "a path that skips the shared place" becomes a
 * failing test.
 */

const devSrc = new URL('..', import.meta.url).pathname

function sourceFiles(dir: string): string[] {
	const out: string[] = []
	for (const name of readdirSync(dir)) {
		const path = join(dir, name)
		if (name === '__tests__' || name === 'node_modules') continue
		if (statSync(path).isDirectory()) out.push(...sourceFiles(path))
		else if (/\.tsx?$/.test(path)) out.push(path)
	}
	return out
}

/** "file :: op" to the number of writes of that kind on the objects table in that file. */
function writesFound(): Map<string, number> {
	const found = new Map<string, number>()
	for (const file of sourceFiles(devSrc)) {
		const source = readFileSync(file, 'utf8')
		const call = /\.(insert|update|delete)\(\s*objects\s*\)/g
		for (let m = call.exec(source); m; m = call.exec(source)) {
			const key = `${relative(devSrc, file)} :: ${m[1]}`
			found.set(key, (found.get(key) ?? 0) + 1)
		}
	}
	return found
}

function callersOfApplyObjectUpdate(): string[] {
	const files: string[] = []
	for (const file of sourceFiles(devSrc)) {
		const rel = relative(devSrc, file)
		if (rel === 'lib/object-update.ts') continue
		if (/\bapplyObjectUpdate\(/.test(readFileSync(file, 'utf8'))) files.push(rel)
	}
	return files.sort()
}

describe('every server write of an object row is accounted for', () => {
	const found = writesFound()

	it('has no writer that is missing from the list', () => {
		const unknown = [...found.keys()].filter((key) => !(key in OBJECT_WRITE_PATHS))
		expect(
			unknown,
			'A new place writes an object row. Add it to OBJECT_WRITE_PATHS in lib/object-write-paths.ts with the reason, and if an agent can reach it with its own key, call holdAgentObjectWrite before its transaction.',
		).toEqual([])
	})

	it('has no entry in the list that no longer exists', () => {
		const gone = Object.keys(OBJECT_WRITE_PATHS).filter((key) => !found.has(key))
		expect(gone).toEqual([])
	})

	it('lists every place in a file, no more and no fewer', () => {
		const wrong = Object.entries(OBJECT_WRITE_PATHS)
			.filter(([key, paths]) => found.get(key) !== paths.length)
			.map(([key, paths]) => `${key}: ${paths.length} listed, ${found.get(key) ?? 0} in the code`)
		expect(wrong).toEqual([])
	})

	it('calls the check from every file that says it does', () => {
		const files = new Set(
			Object.entries(OBJECT_WRITE_PATHS)
				.filter(([, paths]) => paths.some((p) => p.via === 'checked'))
				.map(([key]) => key.split(' :: ')[0] as string),
		)
		expect(files.size).toBeGreaterThan(0)
		for (const file of files) {
			expect(readFileSync(join(devSrc, file), 'utf8'), file).toContain('holdAgentObjectWrite(')
		}
	})
})

describe('every caller of the shared object update is accounted for', () => {
	it('lists exactly the files that call applyObjectUpdate', () => {
		expect(callersOfApplyObjectUpdate()).toEqual(Object.keys(OBJECT_UPDATE_CALLERS).sort())
	})

	it('calls the check from the caller that says it does', () => {
		for (const [file, caller] of Object.entries(OBJECT_UPDATE_CALLERS)) {
			if (caller.via !== 'checked') continue
			expect(readFileSync(join(devSrc, file), 'utf8'), file).toContain('holdAgentObjectWrite(')
		}
	})
})
