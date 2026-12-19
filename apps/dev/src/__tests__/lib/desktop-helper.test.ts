import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
	CHROMIUM_FLAGS_LINE,
	buildRefreshHelperCommands,
	helperSha256,
} from '../../lib/desktop-helper'
import { DESKTOP_HELPER_SOURCE } from '../../lib/desktop-helper-source'
import { parseKeyValueLines } from '../../lib/desktop-settings'

// The commands run on the computer under sh and python3. Run them here for real against a
// throwaway folder (no sudo, no restart), so "writes only when different" and "a bad copy is
// refused" are checked on the actual script.
let dir: string
const targets = () => ({
	helperPath: join(dir, 'desktopd.py'),
	flagsPath: join(dir, 'desktop-flags'),
	stagingPath: join(dir, 'staging.b64'),
	sudo: false,
	restart: false,
	debugPort: 1, // nothing listens here
})
const run = (commands: string[]) => {
	let out = ''
	for (const command of commands) {
		out = execFileSync('sh', ['-c', command], { encoding: 'utf8' })
	}
	return parseKeyValueLines(out)
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'desktop-helper-'))
})
afterEach(() => {
	rmSync(dir, { recursive: true, force: true })
})

describe('desktop helper source', () => {
	// docker/desktop/desktopd.py is what new computers get; the server sends the same file to old ones.
	it('is the same file the image carries', () => {
		const onDisk = readFileSync(
			new URL('../../../../../docker/desktop/desktopd.py', import.meta.url),
			'utf8',
		)
		expect(DESKTOP_HELPER_SOURCE, 'run: node apps/dev/scripts/sync-desktop-helper.mjs').toBe(onDisk)
	})

	it('knows the action an old computer lacks', () => {
		expect(DESKTOP_HELPER_SOURCE).toContain('type_secret')
	})
})

// The focus check runs inside the page. Run the same probe against fake documents, so the
// words it answers with (and so which fields a saved password may go into) are checked
// without a browser: a password field is accepted, an unfocused document, a plain text field
// and a frame from another site are not.
describe('desktop focus probe', () => {
	const probe = () => {
		const source = readFileSync(
			new URL('../../../../../docker/desktop/desktopd.py', import.meta.url),
			'utf8',
		)
		const match = source.match(/FOCUS_PROBE = """([\s\S]*?)"""/)
		if (!match) throw new Error('FOCUS_PROBE not found in desktopd.py')
		return match[1]
	}
	const run = (document: unknown) => {
		const fn = new Function('document', `return ${probe()}`) as (d: unknown) => string
		return fn(document)
	}
	const input = (fields: Record<string, unknown>) => ({ tagName: 'INPUT', ...fields })

	it('accepts an input of type password', () => {
		expect(run({ hasFocus: () => true, activeElement: input({ type: 'password' }) })).toBe(
			'password',
		)
	})

	it('accepts a field the page declares as a password field by autocomplete', () => {
		const current = input({ type: 'text', autocomplete: 'current-password' })
		const newOne = input({ type: 'text', autocomplete: 'new-password' })
		expect(run({ hasFocus: () => true, activeElement: current })).toBe('password')
		expect(run({ hasFocus: () => true, activeElement: newOne })).toBe('password')
	})

	it('refuses a plain text field, even one that only looks masked', () => {
		expect(run({ hasFocus: () => true, activeElement: input({ type: 'text' }) })).toBe('other')
		expect(
			run({ hasFocus: () => true, activeElement: input({ type: 'text', autocomplete: 'off' }) }),
		).toBe('other')
	})

	it('refuses an unfocused document', () => {
		expect(run({ hasFocus: () => false, activeElement: input({ type: 'password' }) })).toBe(
			'unfocused',
		)
	})

	it('refuses a frame from another site it cannot read', () => {
		expect(
			run({ hasFocus: () => true, activeElement: { tagName: 'IFRAME', contentDocument: null } }),
		).toBe('frame')
	})

	it('follows focus into a same-origin frame and a shadow root', () => {
		const inFrame = {
			tagName: 'IFRAME',
			contentDocument: { activeElement: input({ type: 'password' }) },
		}
		const inShadow = { tagName: 'DIV', shadowRoot: { activeElement: input({ type: 'password' }) } }
		expect(run({ hasFocus: () => true, activeElement: inFrame })).toBe('password')
		expect(run({ hasFocus: () => true, activeElement: inShadow })).toBe('password')
	})
})

// Which page a saved password may go into. The decision runs in the helper under python3, so
// run it here for real. Two pages answering focused where only one holds the password is the
// case that refused a saved Facebook password on 18 Dec and hid the real field behind a
// several-pages refusal; everything that is not one on-screen password field still refuses.
describe('desktop saved-password page choice', () => {
	const choose = (answers: [string, boolean][]) => {
		const helper = join(dir, 'desktopd.py')
		copyFileSync(new URL('../../../../../docker/desktop/desktopd.py', import.meta.url), helper)
		const script = [
			'import json, sys',
			`sys.path.insert(0, ${JSON.stringify(dir)})`,
			'import desktopd',
			'print(json.dumps(desktopd.choose_secret_page(json.loads(sys.argv[1]))))',
		].join('\n')
		const out = execFileSync('python3', ['-I', '-c', script, JSON.stringify(answers)], {
			encoding: 'utf8',
		})
		return JSON.parse(out)
	}

	it('picks the on-screen page holding the password when two pages answer focused', () => {
		expect(
			choose([
				['password', true],
				['other', true],
			]),
		).toEqual([0, null])
		expect(
			choose([
				['other', true],
				['password', true],
			]),
		).toEqual([1, null])
	})

	it('refuses when two pages on screen both hold a focused password field', () => {
		expect(
			choose([
				['password', true],
				['password', true],
			]),
		).toEqual([null, 'several_pages'])
	})

	it('refuses a password field on a page that is not on screen', () => {
		expect(
			choose([
				['password', false],
				['other', true],
			]),
		).toEqual([null, 'not_visible'])
	})

	it('refuses a focused text field, an unfocused page and a frame it cannot read', () => {
		expect(choose([['other', true]])).toEqual([null, 'not_password'])
		expect(choose([['unfocused', true]])).toEqual([null, 'no_page'])
		expect(choose([['frame', true]])).toEqual([null, 'frame'])
		expect(choose([['unreadable', true]])).toEqual([null, 'unreadable'])
		expect(choose([])).toEqual([null, 'no_page'])
	})
})

describe('buildRefreshHelperCommands', () => {
	it('keeps every command under the 10,000 character exec limit, with room to grow', () => {
		for (const command of buildRefreshHelperCommands()) {
			expect(command.length).toBeLessThan(9_000)
		}
	})

	it('installs the helper on an old computer and says so', () => {
		writeFileSync(targets().helperPath, 'old helper without type_secret\n')

		const out = run(buildRefreshHelperCommands(targets()))

		expect(out).toMatchObject({ helper_changed: '1', helper_restarting: '0', debug_port_open: '0' })
		expect(readFileSync(targets().helperPath, 'utf8')).toBe(DESKTOP_HELPER_SOURCE)
	})

	it('changes nothing on a second run', () => {
		run(buildRefreshHelperCommands(targets()))
		const first = readFileSync(targets().helperPath)

		const out = run(buildRefreshHelperCommands(targets()))

		expect(out).toMatchObject({ helper_changed: '0', flags_changed: '0' })
		expect(readFileSync(targets().helperPath).equals(first)).toBe(true)
	})

	it('adds the browser debugging port to the flags file only when it is missing', () => {
		writeFileSync(targets().flagsPath, 'export CHROMIUM_FLAGS="$CHROMIUM_FLAGS --disable-gpu"\n')

		expect(run(buildRefreshHelperCommands(targets()))).toMatchObject({ flags_changed: '1' })
		expect(readFileSync(targets().flagsPath, 'utf8')).toBe(`${CHROMIUM_FLAGS_LINE}\n`)
		expect(run(buildRefreshHelperCommands(targets()))).toMatchObject({ flags_changed: '0' })
	})

	it('refuses a copy that does not match its hash and installs nothing', () => {
		const commands = buildRefreshHelperCommands(targets())
		// Corrupt the last piece of the payload on its way to the computer.
		const piece = commands.length - 2
		commands[piece] = commands[piece]?.replace(/'([^']*)'/, (_m, b64: string) => {
			return `'${b64.slice(0, -8)}AAAAAAAA'`
		}) as string

		expect(() => run(commands)).toThrow()
		expect(() => readFileSync(targets().helperPath)).toThrow()
	})

	it('hashes the source it sends', () => {
		expect(helperSha256('abc')).toBe(
			'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
		)
	})
})
