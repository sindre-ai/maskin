import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { StorageProvider } from '@maskin/storage'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
	SESSION_SKELETON_DIRS,
	pullSessionWorkspace,
	pushSessionWorkspace,
	sessionWorkspaceKey,
	stageSessionSkills,
} from '../services/session-workspace'

// Windows-only local-dev caveat (does not affect CI, which runs on Linux): these
// tests shell out to `tar`, and on a machine where Git for Windows' `usr\bin`
// precedes `System32` on PATH, `execFile('tar', …)` resolves to Git's MSYS-flavored
// tar.exe instead of the Windows-native bsdtar. MSYS's runtime does its own
// Windows-→POSIX argv conversion, which can mangle an absolute Windows path
// passed as a plain argument (e.g. the `-C <sessionDir>` extraction target),
// producing spurious "Cannot open: No such file or directory" failures that have
// nothing to do with the code under test. Neither `MSYS2_ARG_CONV_EXCL=*` nor
// `MSYS_NO_PATHCONV=1` fixes it. If you hit this locally, reordering PATH so
// `C:\Windows\System32` comes before Git's `usr\bin` (or running under WSL) works
// around it. A separate, real bug — GNU tar's remote-archive heuristic misreading
// an absolute `C:\...` archive-file argument as a `host:path` remote spec — was
// fixed for good in `session-workspace.ts` by passing the archive as a relative
// filename with `cwd` set to the staging dir.

class InMemoryStorage implements StorageProvider {
	private objects = new Map<string, Buffer>()

	async put(key: string, data: Buffer | Uint8Array | Readable): Promise<void> {
		if (data instanceof Readable) {
			throw new Error('Readable not exercised by this test')
		}
		this.objects.set(key, Buffer.from(data))
	}

	async get(key: string): Promise<Buffer> {
		const value = this.objects.get(key)
		if (!value) throw new Error(`Missing key: ${key}`)
		return value
	}

	async getStream(key: string): Promise<Readable> {
		return Readable.from(await this.get(key))
	}

	async copy(sourceKey: string, destinationKey: string): Promise<void> {
		this.objects.set(destinationKey, await this.get(sourceKey))
	}

	async list(prefix: string): Promise<string[]> {
		return Array.from(this.objects.keys()).filter((k) => k.startsWith(prefix))
	}

	async listWithMetadata(prefix: string): Promise<{ key: string; size: number }[]> {
		return Array.from(this.objects.entries())
			.filter(([k]) => k.startsWith(prefix))
			.map(([key, value]) => ({ key, size: value.byteLength }))
	}

	async delete(key: string): Promise<void> {
		this.objects.delete(key)
	}

	async exists(key: string): Promise<boolean> {
		return this.objects.has(key)
	}

	async ensureBucket(): Promise<void> {}

	// Large-object methods are not exercised by this test.
	async createMultipartUpload(): Promise<string> {
		throw new Error('Multipart not exercised by this test')
	}
	async presignUploadPart(): Promise<string> {
		throw new Error('Multipart not exercised by this test')
	}
	async completeMultipartUpload(): Promise<void> {
		throw new Error('Multipart not exercised by this test')
	}
	async abortMultipartUpload(): Promise<void> {
		throw new Error('Multipart not exercised by this test')
	}
	async headObject(key: string): Promise<{ size: number } | null> {
		const value = this.objects.get(key)
		return value ? { size: value.byteLength } : null
	}
	async headBucket(): Promise<boolean> {
		return true
	}
	async presignDownload(): Promise<string> {
		throw new Error('Presign not exercised by this test')
	}
	async presignUpload(): Promise<string> {
		throw new Error('Presign not exercised by this test')
	}

	keys(): string[] {
		return Array.from(this.objects.keys())
	}
}

let tmpRoot: string

beforeEach(async () => {
	tmpRoot = await mkdtemp(join(tmpdir(), 'maskin-agent-test-'))
})

afterEach(async () => {
	await rm(tmpRoot, { recursive: true, force: true })
})

async function fileExists(path: string): Promise<boolean> {
	try {
		await readFile(path)
		return true
	} catch {
		return false
	}
}

describe('sessionWorkspaceKey', () => {
	it('produces a stable tar.gz key per session id', () => {
		expect(sessionWorkspaceKey('abc-123')).toBe('session-workspaces/abc-123.tar.gz')
	})

	it('rejects path-traversal-shaped session ids', () => {
		expect(() => sessionWorkspaceKey('../etc/passwd')).toThrow(/Invalid session id/)
		expect(() => sessionWorkspaceKey('a/b')).toThrow(/Invalid session id/)
		expect(() => sessionWorkspaceKey('')).toThrow(/Invalid session id/)
	})

	it('rejects shell-metacharacter session ids', () => {
		expect(() => sessionWorkspaceKey('foo;rm -rf /')).toThrow(/Invalid session id/)
		expect(() => sessionWorkspaceKey('$(whoami)')).toThrow(/Invalid session id/)
	})
})

describe('pullSessionWorkspace — first boot (no archive in S3)', () => {
	it('creates the skeleton dirs and reports restored=false', async () => {
		const storage = new InMemoryStorage()
		const sessionDir = join(tmpRoot, 'session-fresh')

		const result = await pullSessionWorkspace(storage, 'session-fresh', sessionDir)

		expect(result.restored).toBe(false)
		expect(result.archiveBytes).toBe(0)
		for (const sub of SESSION_SKELETON_DIRS) {
			expect(await fileExists(join(sessionDir, sub, '.placeholder')).catch(() => false)).toBe(false)
			// The directory itself must exist for the bind-mount to land cleanly.
			const stat = await import('node:fs/promises').then((fs) => fs.stat(join(sessionDir, sub)))
			expect(stat.isDirectory()).toBe(true)
		}
	})
})

describe('pull → push → pull round-trip', () => {
	it('restores byte-identical file contents into a fresh sessionDir', async () => {
		const storage = new InMemoryStorage()
		const sessionId = 'round-trip-1'

		// First boot.
		const original = join(tmpRoot, 'original')
		await pullSessionWorkspace(storage, sessionId, original)

		// Agent writes files into the workspace and memory.
		await writeFile(join(original, 'workspace', 'plan.md'), '# the plan\n\nstep 1')
		await mkdir(join(original, 'memory', 'sub'), { recursive: true })
		await writeFile(join(original, 'memory', 'sub', 'note.txt'), 'remember this')
		await writeFile(join(original, 'learnings', 'session.md'), 'learned: tar trumps zip')

		// Session pauses — push.
		const push = await pushSessionWorkspace(storage, sessionId, original)
		expect(push.archiveBytes).toBeGreaterThan(0)
		expect(storage.keys()).toContain(`session-workspaces/${sessionId}.tar.gz`)

		// Session resumes on a fresh host path — pull into a new dir.
		const restored = join(tmpRoot, 'restored')
		const pullResult = await pullSessionWorkspace(storage, sessionId, restored)
		expect(pullResult.restored).toBe(true)
		expect(pullResult.archiveBytes).toBe(push.archiveBytes)

		expect((await readFile(join(restored, 'workspace', 'plan.md'))).toString()).toBe(
			'# the plan\n\nstep 1',
		)
		expect((await readFile(join(restored, 'memory', 'sub', 'note.txt'))).toString()).toBe(
			'remember this',
		)
		expect((await readFile(join(restored, 'learnings', 'session.md'))).toString()).toBe(
			'learned: tar trumps zip',
		)
	})

	it('excludes the /agent/tmp scratch dir from the snapshot', async () => {
		// agent-run.sh points TMPDIR and the npm/pnpm/yarn caches at /agent/tmp so
		// temp files land on the big virtiofs mount instead of the 512 MB RAM-backed
		// /tmp (incident 2026-09-16). That scratch is per-run and can be many GB, so
		// it must never enter the workspace tarball — otherwise every pause/resume
		// round-trips a dependency cache through S3 and restores it stale.
		const storage = new InMemoryStorage()
		const sessionId = 'scratch-excluded'

		const original = join(tmpRoot, 'scratch-original')
		await pullSessionWorkspace(storage, sessionId, original)

		await writeFile(join(original, 'workspace', 'keep.md'), 'real work')
		// Stand in for a pnpm store: big enough that its absence is unambiguous.
		await mkdir(join(original, 'tmp', 'pnpm-store'), { recursive: true })
		await writeFile(
			join(original, 'tmp', 'pnpm-store', 'junk.bin'),
			Buffer.alloc(2 * 1024 * 1024, 7),
		)
		await writeFile(join(original, 'tmp', 'agent-out.abc123'), 'fifo leftovers')

		await pushSessionWorkspace(storage, sessionId, original)

		const restored = join(tmpRoot, 'scratch-restored')
		await pullSessionWorkspace(storage, sessionId, restored)

		// Real work survives.
		expect((await readFile(join(restored, 'workspace', 'keep.md'))).toString()).toBe('real work')
		// Scratch does not. pullSessionWorkspace only recreates the four skeleton
		// dirs, and `tmp` is deliberately not one of them.
		await expect(stat(join(restored, 'tmp'))).rejects.toThrow()
		expect(SESSION_SKELETON_DIRS).not.toContain('tmp')
	})

	it('reconstructs the skeleton dirs even if the prior archive omitted them', async () => {
		const storage = new InMemoryStorage()
		const sessionId = 'skeleton-rebuild'

		// Build an archive that only has `workspace/` populated — no skills/
		// learnings/memory dirs.
		const sparse = join(tmpRoot, 'sparse')
		await mkdir(join(sparse, 'workspace'), { recursive: true })
		await writeFile(join(sparse, 'workspace', 'only.txt'), 'just workspace')
		await pushSessionWorkspace(storage, sessionId, sparse)

		// Pull into a fresh dir — ensureSkeleton MUST re-create the missing dirs.
		const fresh = join(tmpRoot, 'fresh')
		await pullSessionWorkspace(storage, sessionId, fresh)

		for (const sub of SESSION_SKELETON_DIRS) {
			const stat = await import('node:fs/promises').then((fs) => fs.stat(join(fresh, sub)))
			expect(stat.isDirectory()).toBe(true)
		}
		expect((await readFile(join(fresh, 'workspace', 'only.txt'))).toString()).toBe('just workspace')
	})
})

describe('pullSessionWorkspace — sourceSessionId continuation', () => {
	it('restores from source session workspace when sourceSessionId is given', async () => {
		const storage = new InMemoryStorage()
		const sourceId = 'source-session-1'
		const newId = 'new-session-1'

		// Push a workspace as the "source" session.
		const sourceDir = join(tmpRoot, 'source')
		await pullSessionWorkspace(storage, sourceId, sourceDir)
		await writeFile(join(sourceDir, 'workspace', 'work.txt'), 'source work')
		await pushSessionWorkspace(storage, sourceId, sourceDir)

		// Pull as the new session with sourceSessionId pointing to the source.
		const newDir = join(tmpRoot, 'new')
		const result = await pullSessionWorkspace(storage, newId, newDir, sourceId)

		expect(result.restored).toBe(true)
		expect((await readFile(join(newDir, 'workspace', 'work.txt'))).toString()).toBe('source work')
	})

	it('falls back to own session key when source session has no snapshot', async () => {
		const storage = new InMemoryStorage()
		const sourceId = 'source-missing'
		const ownId = 'own-session-1'

		// Push a workspace under the own session key.
		const ownDir = join(tmpRoot, 'own')
		await pullSessionWorkspace(storage, ownId, ownDir)
		await writeFile(join(ownDir, 'workspace', 'own.txt'), 'own work')
		await pushSessionWorkspace(storage, ownId, ownDir)

		// Pull with a sourceSessionId that doesn't exist — should fall back to own.
		const restored = join(tmpRoot, 'restored')
		const result = await pullSessionWorkspace(storage, ownId, restored, sourceId)

		expect(result.restored).toBe(true)
		expect((await readFile(join(restored, 'workspace', 'own.txt'))).toString()).toBe('own work')
	})

	it('falls back to legacy agent-workspaces key', async () => {
		const storage = new InMemoryStorage()
		const sessionId = 'legacy-session-1'

		// Manually put under the legacy prefix (simulating an old deployment).
		const legacyDir = join(tmpRoot, 'legacy')
		await pullSessionWorkspace(storage, sessionId, legacyDir)
		await writeFile(join(legacyDir, 'workspace', 'legacy.txt'), 'legacy work')
		// Push normally (now goes to session-workspaces/) then rename key to simulate legacy.
		await pushSessionWorkspace(storage, sessionId, legacyDir)
		const newKey = `session-workspaces/${sessionId}.tar.gz`
		const legacyKey = `agent-workspaces/${sessionId}.tar.gz`
		const buf = await storage.get(newKey)
		await storage.delete(newKey)
		await storage.put(legacyKey, buf)

		const restored = join(tmpRoot, 'restored-legacy')
		const result = await pullSessionWorkspace(storage, sessionId, restored)

		expect(result.restored).toBe(true)
		expect((await readFile(join(restored, 'workspace', 'legacy.txt'))).toString()).toBe(
			'legacy work',
		)
	})
})

describe('pushSessionWorkspace — error cases', () => {
	it('throws when sessionDir does not exist', async () => {
		const storage = new InMemoryStorage()
		await expect(
			pushSessionWorkspace(storage, 'missing', join(tmpRoot, 'does-not-exist')),
		).rejects.toThrow(/not a directory/)
	})

	it('rejects invalid session ids before touching the filesystem', async () => {
		const storage = new InMemoryStorage()
		const sessionDir = join(tmpRoot, 'whatever')
		await mkdir(sessionDir, { recursive: true })
		await expect(pushSessionWorkspace(storage, '../escape', sessionDir)).rejects.toThrow(
			/Invalid session id/,
		)
	})
})

describe('pushSessionWorkspace — transient storage failures', () => {
	// Wraps InMemoryStorage but fails `put` the first N times with a
	// SlowDown-shaped error, then succeeds — simulates an S3 throttle response.
	class FlakyStorage extends InMemoryStorage {
		private failuresLeft: number
		attempts = 0

		constructor(failuresLeft: number) {
			super()
			this.failuresLeft = failuresLeft
		}

		override async put(key: string, data: Buffer | Uint8Array): Promise<void> {
			this.attempts++
			if (this.failuresLeft > 0) {
				this.failuresLeft--
				throw new Error('SlowDown: UnknownError')
			}
			await super.put(key, data)
		}
	}

	it('retries a throttled upload and succeeds once storage recovers', async () => {
		const storage = new FlakyStorage(2)
		const sessionDir = join(tmpRoot, 'flaky-recovers')
		await mkdir(join(sessionDir, 'workspace'), { recursive: true })
		await writeFile(join(sessionDir, 'workspace', 'file.txt'), 'hello')

		const sleeps: number[] = []
		const result = await pushSessionWorkspace(storage, 'flaky-session', sessionDir, {
			sleep: async (ms) => {
				sleeps.push(ms)
			},
		})

		expect(result.archiveBytes).toBeGreaterThan(0)
		expect(storage.attempts).toBe(3)
		// Note: linear (retryDelayMs * attempt) and exponential
		// (retryDelayMs * 2 ** (attempt - 1)) agree on the first two delays, so
		// these values alone do NOT pin the backoff shape. The shape is pinned by
		// the four-failure test below, where the two formulas diverge
		// ([…,8000,16000] vs […,6000,8000]). Asserted here anyway so a change to
		// the base delay is caught at the cheapest test.
		expect(sleeps).toEqual([2000, 4000])
		expect(storage.keys()).toContain('session-workspaces/flaky-session.tar.gz')
	})

	it('survives a four-failure outage on the default retry budget', async () => {
		// Four consecutive failures need a 5th attempt, so this succeeds only
		// under DEFAULT_PUSH_RETRIES = 5. Reverting to the previous 3-attempt
		// budget makes it throw. Deliberately does NOT pass `retries`, so the
		// default is what is under test (Sentry MASKIN-AGENT-SERVER-3).
		const storage = new FlakyStorage(4)
		const sessionDir = join(tmpRoot, 'flaky-long-outage')
		await mkdir(join(sessionDir, 'workspace'), { recursive: true })
		await writeFile(join(sessionDir, 'workspace', 'file.txt'), 'hello')

		const sleeps: number[] = []
		const result = await pushSessionWorkspace(storage, 'flaky-session-3', sessionDir, {
			sleep: async (ms) => {
				sleeps.push(ms)
			},
		})

		expect(result.archiveBytes).toBeGreaterThan(0)
		expect(storage.attempts).toBe(5)
		// 2 + 4 + 8 + 16 = 30s of backoff, and the 16s cap is exercised.
		expect(sleeps).toEqual([2000, 4000, 8000, 16000])
		expect(storage.keys()).toContain('session-workspaces/flaky-session-3.tar.gz')
	})

	it('surfaces the error (and forces the caller to notice) once retries are exhausted', async () => {
		const storage = new FlakyStorage(5)
		const sessionDir = join(tmpRoot, 'flaky-exhausted')
		await mkdir(join(sessionDir, 'workspace'), { recursive: true })
		await writeFile(join(sessionDir, 'workspace', 'file.txt'), 'hello')

		await expect(
			pushSessionWorkspace(storage, 'flaky-session-2', sessionDir, {
				retries: 3,
				sleep: async () => {},
			}),
		).rejects.toThrow(/SlowDown/)
		expect(storage.attempts).toBe(3)
	})
})

describe('pullSessionWorkspace — transient storage failures', () => {
	// Fails `get` the first N times, so `exists` finds the archive but the read is refused.
	class FlakyReadStorage extends InMemoryStorage {
		private failuresLeft = 0
		attempts = 0

		failNextReads(n: number) {
			this.failuresLeft = n
		}

		override async get(key: string): Promise<Buffer> {
			this.attempts++
			if (this.failuresLeft > 0) {
				this.failuresLeft--
				throw new Error('ServiceUnavailable')
			}
			return super.get(key)
		}
	}

	async function seededStorage(sessionId: string) {
		const storage = new FlakyReadStorage()
		const sessionDir = join(tmpRoot, `${sessionId}-src`)
		await mkdir(join(sessionDir, 'workspace'), { recursive: true })
		await writeFile(join(sessionDir, 'workspace', 'file.txt'), 'saved')
		await pushSessionWorkspace(storage, sessionId, sessionDir)
		return storage
	}

	it('succeeds on the 2nd try after a refused read', async () => {
		const storage = await seededStorage('pull-flaky')
		storage.failNextReads(1)

		const sleeps: number[] = []
		const restored = join(tmpRoot, 'pull-flaky-restored')
		const result = await pullSessionWorkspace(storage, 'pull-flaky', restored, undefined, {
			sleep: async (ms) => {
				sleeps.push(ms)
			},
		})

		expect(result.restored).toBe(true)
		expect(storage.attempts).toBe(2)
		expect(sleeps).toEqual([2000])
		expect((await readFile(join(restored, 'workspace', 'file.txt'))).toString()).toBe('saved')
	})

	it('throws once every try is used up', async () => {
		const storage = await seededStorage('pull-down')
		storage.failNextReads(10)

		const sleeps: number[] = []
		await expect(
			pullSessionWorkspace(storage, 'pull-down', join(tmpRoot, 'pull-down-restored'), undefined, {
				sleep: async (ms) => {
					sleeps.push(ms)
				},
			}),
		).rejects.toThrow(/ServiceUnavailable/)
		expect(storage.attempts).toBe(4)
		expect(sleeps).toEqual([2000, 4000, 8000])
	})
})

// The discriminating assertion from the bet's test approach (tech spec §9):
// a session dispatched with an attached workspace skill AND no prior S3
// snapshot must end with the skill's SKILL.md present under
// `<sessionDir>/skills/<name>/`. Today, before this bet lands, that state is
// unreachable: `pullSessionWorkspace` restores `/agent/` only from the
// snapshot, then `ensureSkeleton` mkdirs an empty `skills/`. Anyone who
// reverts the staging call must fail this test.
describe('stageSessionSkills — empty-snapshot Layer 1 fix', () => {
	it('materialises an attached single-file skill into /agent/skills/<name>/SKILL.md when the snapshot is empty', async () => {
		const storage = new InMemoryStorage()
		const sessionId = 'empty-snapshot-single'
		const sessionDir = join(tmpRoot, 'empty-snapshot-single')

		// First-boot: no snapshot in S3, `pullSessionWorkspace` creates the four
		// skeleton dirs with an empty `skills/` — the exact broken state a
		// dispatch-created session lands in today.
		const pullResult = await pullSessionWorkspace(storage, sessionId, sessionDir)
		expect(pullResult.restored).toBe(false)
		const skillsDir = join(sessionDir, 'skills')
		expect((await import('node:fs/promises').then((fs) => fs.readdir(skillsDir))).length).toBe(0)

		// The dispatch payload's manifest names one attached workspace skill.
		const storageKey = 'workspaces/ws-1/skills/skill-uuid/SKILL.md'
		const skillBody = '---\nname: rune-voice\n---\n\nRune voice guardrails.\n'
		await storage.put(storageKey, Buffer.from(skillBody, 'utf8'))

		const result = await stageSessionSkills(storage, sessionDir, [
			{ name: 'rune-voice', files: [{ relativePath: 'SKILL.md', storageKey }] },
		])
		expect(result.staged).toBe(1)
		expect(result.failures).toEqual([])

		// The bet's actual claim: `<sessionDir>/skills/<name>/SKILL.md` exists
		// and carries the exact bytes agent-server fetched from S3. If this
		// assertion regresses, the guest boots with an empty `/agent/skills/`
		// and the `Skill` tool returns `Unknown skill` again — the defect this
		// bet exists to fix.
		expect((await readFile(join(skillsDir, 'rune-voice', 'SKILL.md'))).toString()).toBe(skillBody)
	})

	it('materialises a multi-file folder skill preserving relative paths', async () => {
		const storage = new InMemoryStorage()
		const sessionId = 'empty-snapshot-folder'
		const sessionDir = join(tmpRoot, 'empty-snapshot-folder')
		await pullSessionWorkspace(storage, sessionId, sessionDir)

		const base = 'workspaces/ws-1/skills/folder-uuid'
		await storage.put(`${base}/SKILL.md`, Buffer.from('folder skill body', 'utf8'))
		await storage.put(`${base}/reference/style.md`, Buffer.from('style ref', 'utf8'))
		await storage.put(`${base}/examples/example1.md`, Buffer.from('example one', 'utf8'))

		const result = await stageSessionSkills(storage, sessionDir, [
			{
				name: 'magnus-voice',
				files: [
					{ relativePath: 'SKILL.md', storageKey: `${base}/SKILL.md` },
					{ relativePath: 'reference/style.md', storageKey: `${base}/reference/style.md` },
					{ relativePath: 'examples/example1.md', storageKey: `${base}/examples/example1.md` },
				],
			},
		])
		expect(result.staged).toBe(1)
		expect(result.failures).toEqual([])

		const skillsDir = join(sessionDir, 'skills')
		expect((await readFile(join(skillsDir, 'magnus-voice', 'SKILL.md'))).toString()).toBe(
			'folder skill body',
		)
		expect(
			(await readFile(join(skillsDir, 'magnus-voice', 'reference', 'style.md'))).toString(),
		).toBe('style ref')
		expect(
			(await readFile(join(skillsDir, 'magnus-voice', 'examples', 'example1.md'))).toString(),
		).toBe('example one')
	})

	it('reports a per-skill failure but still stages every other skill (degraded-start)', async () => {
		// Manifest carries two skills; one's S3 object is missing. The session
		// must still boot with the working skill present — this is the tech
		// spec §6 "start degraded, do not fail the session" invariant. A
		// throwing implementation here would take down the whole agent on a
		// single missing skill.
		const storage = new InMemoryStorage()
		const sessionDir = join(tmpRoot, 'degraded-boot')
		await pullSessionWorkspace(storage, 'degraded-boot', sessionDir)

		const goodKey = 'workspaces/ws-1/skills/good-uuid/SKILL.md'
		const missingKey = 'workspaces/ws-1/skills/missing-uuid/SKILL.md'
		await storage.put(goodKey, Buffer.from('# good skill', 'utf8'))

		const result = await stageSessionSkills(storage, sessionDir, [
			{ name: 'good-skill', files: [{ relativePath: 'SKILL.md', storageKey: goodKey }] },
			{ name: 'broken-skill', files: [{ relativePath: 'SKILL.md', storageKey: missingKey }] },
		])
		expect(result.staged).toBe(1)
		expect(result.failures).toHaveLength(1)
		expect(result.failures[0]?.name).toBe('broken-skill')

		const skillsDir = join(sessionDir, 'skills')
		expect((await readFile(join(skillsDir, 'good-skill', 'SKILL.md'))).toString()).toBe(
			'# good skill',
		)
		// The failed skill must not have left a partial folder that would read
		// as a complete skill on the next resume (see stageSessionSkills's own
		// all-or-nothing comment). No `broken-skill/` should exist.
		await expect(
			import('node:fs/promises').then((fs) => fs.stat(join(skillsDir, 'broken-skill'))),
		).rejects.toThrow()
	})

	it('is a no-op with an empty manifest and never touches the skills dir', async () => {
		const storage = new InMemoryStorage()
		const sessionDir = join(tmpRoot, 'empty-manifest')
		await pullSessionWorkspace(storage, 'empty-manifest', sessionDir)

		const result = await stageSessionSkills(storage, sessionDir, [])
		expect(result).toEqual({ staged: 0, failures: [] })
	})

	it('overwrites a stale skill folder inherited from a restored snapshot', async () => {
		// Resumed session: the S3 snapshot restore may have carried a stale
		// copy of a skill under the same name. stageSessionSkills's overwrite
		// semantics must replace it — the dispatch manifest is the source of
		// truth. A regression here would boot the session with edits from the
		// prior segment invisible to the agent.
		const storage = new InMemoryStorage()
		const sessionDir = join(tmpRoot, 'stale-overwrite')
		await pullSessionWorkspace(storage, 'stale-overwrite', sessionDir)

		// Simulate a stale skill folder left by a snapshot restore.
		const skillsDir = join(sessionDir, 'skills')
		await mkdir(join(skillsDir, 'rune-voice'), { recursive: true })
		await writeFile(join(skillsDir, 'rune-voice', 'SKILL.md'), 'STALE from snapshot')
		// A file the fresh manifest does NOT reference — must be gone after
		// staging so a deleted-from-manifest attribute doesn't linger.
		await writeFile(join(skillsDir, 'rune-voice', 'stale-side-file.md'), 'leftover')

		const storageKey = 'workspaces/ws-1/skills/skill-uuid/SKILL.md'
		await storage.put(storageKey, Buffer.from('FRESH from dispatch', 'utf8'))
		const result = await stageSessionSkills(storage, sessionDir, [
			{ name: 'rune-voice', files: [{ relativePath: 'SKILL.md', storageKey }] },
		])
		expect(result.staged).toBe(1)
		expect((await readFile(join(skillsDir, 'rune-voice', 'SKILL.md'))).toString()).toBe(
			'FRESH from dispatch',
		)
		await expect(
			import('node:fs/promises').then((fs) =>
				fs.stat(join(skillsDir, 'rune-voice', 'stale-side-file.md')),
			),
		).rejects.toThrow()
	})

	it('rejects a path-traversal-shaped skill name without touching disk', async () => {
		// Defence-in-depth: the SESSION_REQUEST_SCHEMA validator upstream is
		// meant to catch this, but stageSessionSkills's own regex must also
		// reject a poisoned manifest so a caller that bypasses the schema
		// (or a future in-process invocation) can't escape the mount.
		const storage = new InMemoryStorage()
		const sessionDir = join(tmpRoot, 'traversal-defence')
		await pullSessionWorkspace(storage, 'traversal-defence', sessionDir)

		const storageKey = 'workspaces/ws-1/skills/skill-uuid/SKILL.md'
		await storage.put(storageKey, Buffer.from('body', 'utf8'))

		const result = await stageSessionSkills(storage, sessionDir, [
			{ name: '../etc', files: [{ relativePath: 'SKILL.md', storageKey }] },
		])
		expect(result.staged).toBe(0)
		expect(result.failures).toHaveLength(1)
		expect(result.failures[0]?.error).toBe('invalid_skill_name')
	})
})
