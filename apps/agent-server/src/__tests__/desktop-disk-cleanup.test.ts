import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildDiskCleanupCommand } from '../lib/desktop-disk-cleanup'

const THREE_DAYS_AGO = new Date(Date.now() - 3 * 24 * 3600 * 1000)

// Each test runs the real script in a child shell and it walks every running program. On a busy
// CI runner (many test workers at once) that took 8 to 18 seconds, over the 5 second default.
const SCRIPT_TIMEOUT_MS = 30_000

describe('buildDiskCleanupCommand', { timeout: SCRIPT_TIMEOUT_MS }, () => {
	let root: string
	let home: string
	let tmp: string

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'disk-cleanup-'))
		home = join(root, 'home')
		tmp = join(root, 'tmp')
		await mkdir(join(home, '.config', 'chromium-headless'), { recursive: true })
		await mkdir(tmp, { recursive: true })
	})
	afterEach(async () => {
		await rm(root, { recursive: true, force: true })
	})

	// A folder with one file inside, both last touched `when`.
	async function folder(dir: string, when: Date | null = THREE_DAYS_AGO) {
		await mkdir(dir, { recursive: true })
		const file = join(dir, 'data')
		await writeFile(file, 'x'.repeat(1000))
		if (when) {
			await utimes(file, when, when)
			await utimes(dir, when, when)
		}
		return dir
	}
	const exists = (path: string) =>
		stat(path).then(
			() => true,
			() => false,
		)
	function run(mode: 'wake' | 'check', overrides: { lowMb?: number } = {}) {
		return spawnSync('sh', ['-c', buildDiskCleanupCommand(mode, { tmpDir: tmp, ...overrides })], {
			env: { ...process.env, HOME: home },
			encoding: 'utf8',
		})
	}

	it('removes old Chromium profiles and old folders in /tmp, and logs free space before and after', async () => {
		const profiles = join(home, '.config', 'chromium-headless')
		const oldProfile = await folder(join(profiles, 'run-1'))
		const oldRender = await folder(join(tmp, 'render-1'))
		const oldChromiumTemp = await folder(join(tmp, '.org.chromium.Chromium.abc'))

		const result = run('wake')

		expect(result.status).toBe(0)
		expect(await exists(oldProfile)).toBe(false)
		expect(await exists(oldRender)).toBe(false)
		expect(await exists(oldChromiumTemp)).toBe(false)
		expect(result.stdout).toMatch(/mode=wake free_before_mb=\d+ free_after_mb=\d+/)
		expect(await readFile(join(home, '.maskin-disk-cleanup.log'), 'utf8')).toBe(result.stdout)
	})

	it('keeps anything touched in the last day, system folders, uploads and fetched files', async () => {
		const profiles = join(home, '.config', 'chromium-headless')
		const freshProfile = await folder(join(profiles, 'run-new'), null)
		// Old folder, but one file inside was written an hour ago: still in use.
		const busyRender = await folder(join(tmp, 'render-busy'))
		await writeFile(join(busyRender, 'frame.png'), 'x')
		const system = [
			await folder(join(tmp, '.X11-unix')),
			await folder(join(tmp, 'dbus-abc')),
			await folder(join(tmp, 'maskin-keep')),
			await folder(join(tmp, 'pnpm-store')),
		]
		const upload = await folder(join(home, 'Uploads'))
		const fetched = await folder(join(tmp, 'render-fetched'))
		await writeFile(join(home, '.maskin-fetched'), `1 ${join(fetched, 'data')}\n`)

		const result = run('wake')

		expect(result.status).toBe(0)
		for (const kept of [freshProfile, busyRender, ...system, upload, fetched]) {
			expect(await exists(kept)).toBe(true)
		}
	})

	it('keeps a folder a running program has as its working folder', async () => {
		const inUse = await folder(join(tmp, 'render-running'))
		const holder = spawn('sleep', ['30'], { cwd: inUse })
		try {
			run('wake')
			expect(await exists(inUse)).toBe(true)
		} finally {
			holder.kill()
		}
	})

	it('does not follow a link out of /tmp', async () => {
		const outside = await folder(join(root, 'outside'))
		const { symlink } = await import('node:fs/promises')
		await symlink(outside, join(tmp, 'render-link'))

		run('wake')

		expect(await exists(join(outside, 'data'))).toBe(true)
	})

	it('in check mode does nothing, and prints nothing, while there is enough room', async () => {
		const oldRender = await folder(join(tmp, 'render-1'))

		const result = run('check', { lowMb: 1 })

		expect(result.status).toBe(0)
		expect(result.stdout).toBe('')
		expect(await exists(oldRender)).toBe(true)
	})

	it('in check mode cleans when free space is under the limit', async () => {
		const oldRender = await folder(join(tmp, 'render-1'))

		const result = run('check', { lowMb: 1_000_000_000 })

		expect(result.status).toBe(0)
		expect(result.stdout).toMatch(/mode=check/)
		expect(await exists(oldRender)).toBe(false)
	})
})
