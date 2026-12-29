import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
	assertValidSecrets,
	assertValidSessionId,
	buildMsbCreateArgs,
	ensureSessionSkeleton,
	formatOverflowEnvFile,
	launchSessionExec,
	listSandboxNames,
	removeSandbox,
	sanitizeEnvForMicroVM,
	secretFlagValue,
	spawnSession,
	stopSandbox,
	waitForCompletion,
} from '../services/microsandbox'

describe('assertValidSessionId', () => {
	it.each(['sess-123', 'a', 'Z9_-aB', 'a'.repeat(128)])('accepts %s', (id) => {
		expect(() => assertValidSessionId(id)).not.toThrow()
	})

	it.each([
		'',
		'-leading-dash',
		'has space',
		'has/slash',
		'../etc/passwd',
		'$(whoami)',
		'foo;rm -rf /',
		'a'.repeat(129),
	])('rejects %s', (id) => {
		expect(() => assertValidSessionId(id)).toThrow(/Invalid session id/)
	})
})

describe('sanitizeEnvForMicroVM', () => {
	it('strips non-printable ASCII (bet constraint #1)', () => {
		const { inline, overflow, sanitizedCount } = sanitizeEnvForMicroVM({
			NORWEGIAN: 'pølse-æøå',
			ASCII: 'plain',
		})
		expect(inline.NORWEGIAN).toBe('plse-')
		expect(inline.ASCII).toBe('plain')
		expect(sanitizedCount).toBe(1)
		expect(overflow).toEqual([])
	})

	it('spills values over the 1500-char threshold (bet constraint #2)', () => {
		const big = 'a'.repeat(1600)
		const { inline, overflow } = sanitizeEnvForMicroVM({
			SMALL: 'ok',
			HUGE: big,
		})
		expect(inline).toEqual({ SMALL: 'ok' })
		expect(overflow).toEqual([{ key: 'HUGE', value: big }])
	})

	it('counts sanitization once per value, regardless of how many bytes were stripped', () => {
		const { sanitizedCount } = sanitizeEnvForMicroVM({ X: 'æøåæøå' })
		expect(sanitizedCount).toBe(1)
	})

	describe('with MASKIN_READABLE_PROMPT on', () => {
		const ON = { MASKIN_READABLE_PROMPT: 'on' }

		it('keeps non-ASCII values out of the inline env without stripping them', () => {
			const { inline, overflow, sanitizedCount } = sanitizeEnvForMicroVM({
				...ON,
				NORWEGIAN: 'pølse-æøå',
				ASCII: 'plain',
			})
			expect(inline).toEqual({ ...ON, ASCII: 'plain' })
			expect(overflow).toEqual([{ key: 'NORWEGIAN', value: 'pølse-æøå' }])
			expect(sanitizedCount).toBe(0)
		})

		it('keeps newlines, tabs and em dashes of a multi-line prompt intact', () => {
			const prompt = '## Title\n\n- one\n- two\tcol — dash'
			const { inline, overflow } = sanitizeEnvForMicroVM({ ...ON, SYSTEM_PROMPT: prompt })
			expect(inline).toEqual(ON)
			expect(overflow).toEqual([{ key: 'SYSTEM_PROMPT', value: prompt }])
		})

		it('drops NUL and other control characters, counting the value once', () => {
			const { overflow, sanitizedCount } = sanitizeEnvForMicroVM({
				...ON,
				X: 'a\u0000b\r\nc\u001bd',
			})
			expect(overflow).toEqual([{ key: 'X', value: 'ab\ncd' }])
			expect(sanitizedCount).toBe(1)
		})
	})

	it('treats the switch as off unless it is exactly on, so the old stripping stays', () => {
		const { inline, overflow } = sanitizeEnvForMicroVM({
			MASKIN_READABLE_PROMPT: 'off',
			SYSTEM_PROMPT: 'a\nb — c',
		})
		expect(inline.SYSTEM_PROMPT).toBe('ab  c')
		expect(overflow).toEqual([])
	})

	it('throws on an invalid env var key (shell injection guard)', () => {
		expect(() => sanitizeEnvForMicroVM({ 'FOO=BAR': 'v' })).toThrow(/Invalid env var key/)
		expect(() => sanitizeEnvForMicroVM({ 'A;rm -rf /': 'v' })).toThrow(/Invalid env var key/)
		expect(() => sanitizeEnvForMicroVM({ '1STARTS_WITH_DIGIT': 'v' })).toThrow(
			/Invalid env var key/,
		)
	})
})

describe('formatOverflowEnvFile', () => {
	it('produces bash export lines with single quotes escaped', () => {
		const out = formatOverflowEnvFile([
			{ key: 'A', value: 'simple' },
			{ key: 'B', value: "with 'quote'" },
		])
		expect(out).toBe("export A='simple'\nexport B='with '\\''quote'\\'''\n")
	})

	it('ends with a trailing newline so source-ing concatenates cleanly', () => {
		expect(formatOverflowEnvFile([{ key: 'A', value: 'x' }]).endsWith('\n')).toBe(true)
	})
})

describe('ensureSessionSkeleton', () => {
	it('creates the four agent-harness subdirs (bet constraint #3)', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'maskin-msb-skel-'))
		try {
			await ensureSessionSkeleton(dir)
			for (const sub of ['workspace', 'skills', 'learnings', 'memory']) {
				const s = await stat(join(dir, sub))
				expect(s.isDirectory()).toBe(true)
			}
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})
})

describe('buildMsbCreateArgs', () => {
	it('includes --net-rule allow@host:tcp:<port> and allow@public (bet constraint #7, v0.5.4 fix)', () => {
		const args = buildMsbCreateArgs({
			sessionId: 'sess-1',
			image: 'maskin/agent-base:latest',
			memoryMib: 1024,
			cpus: 2,
			hostPort: 3001,
			env: {},
			sessionDir: '/agent/sessions/sess-1',
		})
		// Collect all --net-rule values
		const netRules: string[] = []
		for (let i = 0; i < args.length - 1; i++) {
			if (args[i] === '--net-rule') netRules.push(args[i + 1] as string)
		}
		expect(netRules).toContain('allow@host:tcp:3001')
		expect(netRules).toContain('allow@public')
	})

	it('bind-mounts sessionDir at /agent', () => {
		const args = buildMsbCreateArgs({
			sessionId: 'sess-2',
			image: 'i',
			memoryMib: 512,
			cpus: 1,
			hostPort: 3001,
			env: {},
			sessionDir: '/agent/sessions/sess-2',
		})
		const vIdx = args.indexOf('-v')
		expect(vIdx).toBeGreaterThan(-1)
		expect(args[vIdx + 1]).toBe('/agent/sessions/sess-2:/agent')
	})

	it('passes inline env as repeated -e key=value', () => {
		const args = buildMsbCreateArgs({
			sessionId: 's',
			image: 'i',
			memoryMib: 512,
			cpus: 1,
			hostPort: 3001,
			env: { FOO: 'bar', BAZ: 'qux' },
			sessionDir: '/d',
		})
		const eIndices = args.map((a, i) => (a === '-e' ? i : -1)).filter((i) => i >= 0)
		expect(eIndices.length).toBe(2)
		const values = eIndices.map((i) => args[i + 1])
		expect(values).toContain('FOO=bar')
		expect(values).toContain('BAZ=qux')
	})

	it('puts the image argument last so msb does not parse it as a flag', () => {
		const args = buildMsbCreateArgs({
			sessionId: 's',
			image: 'alpine:3.20',
			memoryMib: 512,
			cpus: 1,
			hostPort: 3001,
			env: {},
			sessionDir: '/d',
		})
		expect(args.at(-1)).toBe('alpine:3.20')
	})

	it("defaults --pull to 'always' when no pullPolicy is provided", () => {
		const args = buildMsbCreateArgs({
			sessionId: 's',
			image: 'i',
			memoryMib: 512,
			cpus: 1,
			hostPort: 3001,
			env: {},
			sessionDir: '/d',
		})
		const idx = args.indexOf('--pull')
		expect(idx).toBeGreaterThan(-1)
		expect(args[idx + 1]).toBe('always')
	})

	it("respects pullPolicy='missing' (warmer hits use this)", () => {
		const args = buildMsbCreateArgs({
			sessionId: 's',
			image: 'i',
			memoryMib: 512,
			cpus: 1,
			hostPort: 3001,
			env: {},
			sessionDir: '/d',
			pullPolicy: 'if-missing',
		})
		const idx = args.indexOf('--pull')
		expect(args[idx + 1]).toBe('if-missing')
	})

	it('adds --max-duration <value> as the persistent-VM backstop when provided', () => {
		const args = buildMsbCreateArgs({
			sessionId: 's',
			image: 'i',
			memoryMib: 512,
			cpus: 1,
			hostPort: 3001,
			env: {},
			sessionDir: '/d',
			maxDuration: '8h',
		})
		const idx = args.indexOf('--max-duration')
		expect(idx).toBeGreaterThan(-1)
		expect(args[idx + 1]).toBe('8h')
	})

	it.each([undefined, '0'])('omits --max-duration when maxDuration is %s', (maxDuration) => {
		const args = buildMsbCreateArgs({
			sessionId: 's',
			image: 'i',
			memoryMib: 512,
			cpus: 1,
			hostPort: 3001,
			env: {},
			sessionDir: '/d',
			...(maxDuration !== undefined && { maxDuration }),
		})
		expect(args).not.toContain('--max-duration')
	})

	it('grants only the host, public egress and DNS net-rules', () => {
		const args = buildMsbCreateArgs({
			sessionId: 's',
			image: 'i',
			memoryMib: 512,
			cpus: 1,
			hostPort: 3001,
			env: {},
			sessionDir: '/d',
		})
		const netRules: string[] = []
		for (let i = 0; i < args.length - 1; i++) {
			if (args[i] === '--net-rule') netRules.push(args[i + 1] as string)
		}
		expect(netRules).toEqual([
			'deny@[fd42:6d73:62::/48]',
			'allow@host:tcp:3001',
			'allow@public',
			'allow@any:udp:53',
			'allow@any:tcp:53',
		])
	})

	it('lists the IPv6 host-alias deny rule before allow@host:tcp:<port> (first-match-wins)', () => {
		const args = buildMsbCreateArgs({
			sessionId: 's',
			image: 'i',
			memoryMib: 512,
			cpus: 1,
			hostPort: 3001,
			env: {},
			sessionDir: '/d',
		})
		const netRules: string[] = []
		for (let i = 0; i < args.length - 1; i++) {
			if (args[i] === '--net-rule') netRules.push(args[i + 1] as string)
		}
		const denyIdx = netRules.indexOf('deny@[fd42:6d73:62::/48]')
		expect(denyIdx).toBe(0)
		expect(denyIdx).toBeLessThan(netRules.indexOf('allow@host:tcp:3001'))
	})
})

describe('removeSandbox', () => {
	it('shells out msb remove -f --quiet <name>', async () => {
		const calls: Array<readonly string[]> = []
		const run = async (
			_bin: string,
			args: readonly string[],
		): Promise<{ stdout: string; stderr: string }> => {
			calls.push(args)
			return { stdout: '', stderr: '' }
		}
		await removeSandbox('image-warmer-abc', { msbBin: '/usr/local/bin/msb', run })
		expect(calls.length).toBe(1)
		expect(calls[0]).toEqual(['remove', '-f', '--quiet', 'image-warmer-abc'])
	})

	it('rejects an invalid sandbox name before shelling out', async () => {
		const run = async (): Promise<{ stdout: string; stderr: string }> => ({
			stdout: '',
			stderr: '',
		})
		await expect(
			removeSandbox('../etc/passwd', { msbBin: '/usr/local/bin/msb', run }),
		).rejects.toThrow(/Invalid session id/)
	})
})

describe('stopSandbox', () => {
	it('shells out msb stop <name> (graceful, so the /agent mount flushes)', async () => {
		const calls: Array<readonly string[]> = []
		const run = async (
			_bin: string,
			args: readonly string[],
		): Promise<{ stdout: string; stderr: string }> => {
			calls.push(args)
			return { stdout: '', stderr: '' }
		}
		await stopSandbox('sess-done', { msbBin: '/usr/local/bin/msb', run })
		expect(calls.length).toBe(1)
		expect(calls[0]).toEqual(['stop', 'sess-done'])
	})

	it('rejects an invalid sandbox name before shelling out', async () => {
		const run = async (): Promise<{ stdout: string; stderr: string }> => ({
			stdout: '',
			stderr: '',
		})
		await expect(
			stopSandbox('foo;rm -rf /', { msbBin: '/usr/local/bin/msb', run }),
		).rejects.toThrow(/Invalid session id/)
	})
})

describe('spawnSession (orchestration)', () => {
	const baseInput = {
		sessionId: 'orch-1',
		image: 'alpine:3.20',
		env: { OK: 'value' },
		hostPort: 3001,
	}

	function makeRunner(
		reply: Record<string, { stdout?: string; stderr?: string; throwError?: Error }>,
	) {
		const calls: Array<{ bin: string; args: readonly string[] }> = []
		const run = async (
			bin: string,
			args: readonly string[],
		): Promise<{ stdout: string; stderr: string }> => {
			calls.push({ bin, args })
			const verb = args[0] ?? ''
			const r = reply[verb]
			if (!r) return { stdout: '', stderr: '' }
			if (r.throwError) throw r.throwError
			return { stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
		}
		return { run, calls }
	}

	it('spawns end-to-end and returns connection info on the host port', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'maskin-msb-spawn-'))
		try {
			const { run, calls } = makeRunner({
				create: { stdout: '' },
				list: { stdout: JSON.stringify([{ name: 'orch-1', status: 'Running' }]) },
			})
			const result = await spawnSession(
				{ ...baseInput, sessionDir: dir, publicHost: 'agent.example.com' },
				{ msbBin: '/usr/local/bin/msb', run, sleep: async () => {}, now: () => 0 },
			)
			expect(result.sandboxName).toBe('orch-1')
			expect(result.connection).toEqual({ host: 'agent.example.com', port: 3001 })
			expect(calls[0]?.args[0]).toBe('create')
			expect(calls.at(-1)?.args[0]).toBe('list')
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it('writes .env-overflow.sh inside sessionDir when a value exceeds 1500 chars', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'maskin-msb-overflow-'))
		try {
			const { run } = makeRunner({
				create: { stdout: '' },
				list: { stdout: JSON.stringify([{ name: 'orch-2', status: 'Running' }]) },
			})
			const big = 'b'.repeat(1600)
			const result = await spawnSession(
				{
					...baseInput,
					sessionId: 'orch-2',
					env: { SMALL: 'ok', HUGE: big },
					sessionDir: dir,
				},
				{ msbBin: '/usr/local/bin/msb', run, sleep: async () => {}, now: () => 0 },
			)
			expect(result.envOverflowSpilled).toBe(1)
			const spilled = await readFile(join(dir, '.env-overflow.sh'), 'utf8')
			expect(spilled).toContain("export HUGE='")
			expect(spilled).toContain(big)
			expect(spilled).not.toContain('SMALL')
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it('redacts AGENT_SECRET_ env values from the msb create failure message', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'maskin-msb-create-redact-'))
		try {
			// execFile puts the whole command line, env args included, in err.message.
			const createErr = Object.assign(
				new Error('Command failed: msb create -e AGENT_SECRET_X=fake-secret-value-for-test img'),
				{ stderr: '' },
			)
			const { run } = makeRunner({
				create: { throwError: createErr },
				remove: { stdout: '' },
			})
			const thrown = await spawnSession(
				{ ...baseInput, sessionId: 'orch-4', sessionDir: dir },
				{ msbBin: '/usr/local/bin/msb', run, sleep: async () => {}, now: () => 0 },
			).catch((e: Error) => e)
			expect((thrown as Error).message).toMatch(/msb create failed/)
			expect((thrown as Error).message).not.toContain('fake-secret-value-for-test')
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it('throws and best-effort removes the sandbox when msb create fails', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'maskin-msb-create-fail-'))
		try {
			const createErr = Object.assign(new Error('boom'), {
				stderr: 'libkrun: handshake failed',
			})
			const { run, calls } = makeRunner({
				create: { throwError: createErr },
				remove: { stdout: '' },
			})
			await expect(
				spawnSession(
					{ ...baseInput, sessionId: 'orch-3', sessionDir: dir },
					{ msbBin: '/usr/local/bin/msb', run, sleep: async () => {}, now: () => 0 },
				),
			).rejects.toThrow(/msb create failed/)
			expect(calls.map((c) => c.args[0])).toEqual(['create', 'remove'])
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	describe('stale sandbox name on create', () => {
		const nameTaken = Object.assign(new Error('boom'), {
			stderr: 'Error: sandbox name already exists: orch-5 (UNIQUE constraint failed)',
		})

		// Scripted runner: create fails once with nameTaken, then succeeds. The name
		// stays listed (with listedAs status) until remove has run and `goneAfterPolls`
		// further list calls have gone by.
		function makeStaleRunner(listedAs: string, goneAfterPolls = 0) {
			const calls: string[] = []
			let creates = 0
			let removed = false
			let polls = 0
			const run = async (_bin: string, args: readonly string[]) => {
				const verb = args[0] ?? ''
				calls.push(verb)
				if (verb === 'create') {
					creates++
					if (creates === 1) throw nameTaken
					removed = false
					return { stdout: '', stderr: '' }
				}
				if (verb === 'remove') {
					removed = true
					return { stdout: '', stderr: '' }
				}
				if (verb === 'list') {
					if (creates >= 2) {
						return { stdout: JSON.stringify([{ name: 'orch-5', status: 'Running' }]), stderr: '' }
					}
					if (removed && polls++ >= goneAfterPolls) return { stdout: '[]', stderr: '' }
					return { stdout: JSON.stringify([{ name: 'orch-5', status: listedAs }]), stderr: '' }
				}
				return { stdout: '', stderr: '' }
			}
			return { run, calls }
		}

		it('removes a leftover stopped sandbox and retries create once', async () => {
			const dir = await mkdtemp(join(tmpdir(), 'maskin-msb-stale-'))
			try {
				const { run, calls } = makeStaleRunner('Stopped')
				const result = await spawnSession(
					{ ...baseInput, sessionId: 'orch-5', sessionDir: dir },
					{ msbBin: '/usr/local/bin/msb', run, sleep: async () => {}, now: () => 0 },
				)
				expect(result.sandboxName).toBe('orch-5')
				expect(calls.filter((c) => c === 'create')).toHaveLength(2)
				expect(calls).toContain('remove')
			} finally {
				await rm(dir, { recursive: true, force: true })
			}
		})

		it('waits for the name to be released before retrying create', async () => {
			const dir = await mkdtemp(join(tmpdir(), 'maskin-msb-stale-wait-'))
			try {
				const { run, calls } = makeStaleRunner('Stopped', 3)
				await spawnSession(
					{ ...baseInput, sessionId: 'orch-5', sessionDir: dir },
					{ msbBin: '/usr/local/bin/msb', run, sleep: async () => {}, now: () => 0 },
				)
				const removeAt = calls.indexOf('remove')
				const secondCreateAt = calls.lastIndexOf('create')
				const listsBetween = calls.slice(removeAt, secondCreateAt).filter((c) => c === 'list')
				expect(listsBetween.length).toBeGreaterThan(1)
			} finally {
				await rm(dir, { recursive: true, force: true })
			}
		})

		it('does not touch a Running sandbox with the same name', async () => {
			const dir = await mkdtemp(join(tmpdir(), 'maskin-msb-stale-running-'))
			try {
				const { run, calls } = makeStaleRunner('Running')
				await expect(
					spawnSession(
						{ ...baseInput, sessionId: 'orch-5', sessionDir: dir },
						{ msbBin: '/usr/local/bin/msb', run, sleep: async () => {}, now: () => 0 },
					),
				).rejects.toThrow(/msb create failed.*already exists/)
				expect(calls.filter((c) => c === 'create')).toHaveLength(1)
				// A live session must survive a duplicate spawn request.
				expect(calls).not.toContain('remove')
			} finally {
				await rm(dir, { recursive: true, force: true })
			}
		})
	})

	it('throws and best-effort removes the sandbox when the polling deadline expires', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'maskin-msb-stuck-'))
		try {
			const { run, calls } = makeRunner({
				create: { stdout: '' },
				list: { stdout: JSON.stringify([{ name: 'orch-4', status: 'Starting' }]) },
				remove: { stdout: '' },
			})
			let t = 0
			await expect(
				spawnSession(
					{ ...baseInput, sessionId: 'orch-4', sessionDir: dir },
					{
						msbBin: '/usr/local/bin/msb',
						run,
						sleep: async () => {
							t += 30_000
						},
						now: () => t,
					},
				),
			).rejects.toThrow(/did not reach Running/)
			expect(calls.map((c) => c.args[0])).toContain('remove')
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it('rejects invalid session ids before touching the filesystem', async () => {
		await expect(
			spawnSession(
				{ ...baseInput, sessionId: '../etc/passwd', sessionDir: '/tmp/should-not-be-created' },
				{
					msbBin: '/usr/local/bin/msb',
					run: async () => ({ stdout: '', stderr: '' }),
					sleep: async () => {},
					now: () => 0,
				},
			),
		).rejects.toThrow(/Invalid session id/)
	})
})

describe('waitForCompletion', () => {
	const msbBin = '/usr/local/bin/msb'

	it('resolves immediately when the sandbox is no longer in the list', async () => {
		const calls: string[][] = []
		const run = async (
			_bin: string,
			args: readonly string[],
		): Promise<{ stdout: string; stderr: string }> => {
			calls.push([...args])
			return { stdout: JSON.stringify([]), stderr: '' }
		}
		let t = 0
		await waitForCompletion(
			msbBin,
			'sess-done',
			{
				run,
				sleep: async () => {
					t += 5_000
				},
				now: () => t,
			},
			60_000,
		)
		expect(calls.length).toBe(1)
	})

	it('keeps polling while the sandbox is Running, resolves when it disappears', async () => {
		let pollCount = 0
		const run = async (
			_bin: string,
			_args: readonly string[],
		): Promise<{ stdout: string; stderr: string }> => {
			pollCount++
			// Running for first two polls, gone on the third
			const list = pollCount < 3 ? [{ name: 'sess-1', status: 'Running' }] : []
			return { stdout: JSON.stringify(list), stderr: '' }
		}
		let t = 0
		await waitForCompletion(
			msbBin,
			'sess-1',
			{
				run,
				sleep: async () => {
					t += 5_000
				},
				now: () => t,
			},
			60_000,
		)
		expect(pollCount).toBe(3)
	})

	it('resolves when status changes to non-Running (e.g. Exited)', async () => {
		const run = async (): Promise<{ stdout: string; stderr: string }> => ({
			stdout: JSON.stringify([{ name: 'sess-2', status: 'Exited' }]),
			stderr: '',
		})
		let t = 0
		await waitForCompletion(
			msbBin,
			'sess-2',
			{
				run,
				sleep: async () => {
					t += 5_000
				},
				now: () => t,
			},
			60_000,
		)
		// Should not throw or hang
	})

	it('resolves (with a warning) when the timeout elapses without the sandbox exiting', async () => {
		const run = async (): Promise<{ stdout: string; stderr: string }> => ({
			stdout: JSON.stringify([{ name: 'stuck', status: 'Running' }]),
			stderr: '',
		})
		let t = 0
		// Advance time past the timeout on each sleep so the loop exits
		await waitForCompletion(
			msbBin,
			'stuck',
			{
				run,
				sleep: async () => {
					t += 10_000
				},
				now: () => t,
			},
			5_000,
		)
	})

	it('tolerates transient msb list errors without throwing', async () => {
		let calls = 0
		const run = async (): Promise<{ stdout: string; stderr: string }> => {
			calls++
			if (calls < 3) throw new Error('msb list failed')
			return { stdout: JSON.stringify([]), stderr: '' }
		}
		let t = 0
		await waitForCompletion(
			msbBin,
			'sess-3',
			{
				run,
				sleep: async () => {
					t += 5_000
				},
				now: () => t,
			},
			60_000,
		)
		expect(calls).toBe(3)
	})
})

describe('listSandboxNames', () => {
	const msbBin = '/usr/local/bin/msb'

	it('returns every sandbox name regardless of status', async () => {
		const run = async (): Promise<{ stdout: string; stderr: string }> => ({
			stdout: JSON.stringify([
				{ name: 'sess-1', status: 'Running' },
				{ name: 'sess-2', status: 'Stopped' },
				{ name: 'anko-browser-abc123', status: 'Running' },
			]),
			stderr: '',
		})
		const names = await listSandboxNames({ msbBin, run })
		expect(names).toEqual(['sess-1', 'sess-2', 'anko-browser-abc123'])
	})

	it('returns an empty array when msb reports no sandboxes', async () => {
		const run = async (): Promise<{ stdout: string; stderr: string }> => ({
			stdout: JSON.stringify([]),
			stderr: '',
		})
		const names = await listSandboxNames({ msbBin, run })
		expect(names).toEqual([])
	})

	it('propagates an error from a failing msb list call', async () => {
		const run = async (): Promise<{ stdout: string; stderr: string }> => {
			throw new Error('msb list failed')
		}
		await expect(listSandboxNames({ msbBin, run })).rejects.toThrow('msb list failed')
	})
})

describe('launchSessionExec guest log capture', () => {
	// Regression guard for the discarded-stderr defect: the guest helper
	// processes (input-stream.js et al) write their only diagnostics to the
	// stderr that `msb exec` inherits, and those callbacks used to be empty.
	function fakeExecSpawner() {
		const stdout = new EventEmitter()
		const stderr = new EventEmitter()
		const proc = new EventEmitter() as unknown as ChildProcess
		// The sink only ever attaches a 'data' listener, so a bare EventEmitter
		// stands in for the real Readable streams.
		proc.stdout = stdout as unknown as ChildProcess['stdout']
		proc.stderr = stderr as unknown as ChildProcess['stderr']
		proc.unref = () => proc
		return { proc, stdout, stderr }
	}

	function setup() {
		const { proc, stdout, stderr } = fakeExecSpawner()
		const pushed: Array<[string, string]> = []
		let closed = 0
		const stdioSeen: unknown[] = []
		launchSessionExec('sess-guest', {
			msbBin: '/fake/msb',
			spawnProcess: (_bin, _args, options) => {
				stdioSeen.push(options.stdio)
				return proc as unknown as ChildProcess
			},
			createGuestLogSink: () => ({
				push: (stream, chunk) => pushed.push([stream, String(chunk)]),
				close: () => {
					closed++
				},
			}),
		})
		return { proc, stdout, stderr, pushed, stdioSeen, closed: () => closed }
	}

	it('forwards stdout and stderr chunks into the guest log sink', () => {
		const { stdout, stderr, pushed } = setup()
		stderr.emit('data', Buffer.from('[system] input-stream: exiting\n'))
		stdout.emit('data', Buffer.from('hello\n'))
		expect(pushed).toEqual([
			['stderr', '[system] input-stream: exiting\n'],
			['stdout', 'hello\n'],
		])
	})

	it('pipes both streams rather than ignoring them', () => {
		const { stdioSeen } = setup()
		expect(stdioSeen).toEqual([['ignore', 'pipe', 'pipe']])
	})

	it('closes the sink when the exec process exits so trailing output is flushed', () => {
		const { proc, closed } = setup()
		proc.emit('close', 0, null)
		expect(closed()).toBe(1)
	})

	it('closes the sink when the exec process fails to spawn', () => {
		const { proc, closed } = setup()
		proc.emit('error', new Error('ENOENT'))
		expect(closed()).toBe(1)
	})
})

describe('secrets (keys the box must not hold)', () => {
	const REAL = 'sk_live_REAL_VALUE_0123456789'
	const secret = { name: 'KEYCHAIN_BYO_APIKEY_STRIPE', value: REAL, hosts: ['api.stripe.com'] }

	it('formats --secret as NAME[:OPTIONS]@HOST[,HOST...] with no value in it', () => {
		expect(secretFlagValue(secret)).toBe('KEYCHAIN_BYO_APIKEY_STRIPE@api.stripe.com')
		expect(
			secretFlagValue({ ...secret, hosts: ['a.example.com', '*.b.example.com'], query: true }),
		).toBe('KEYCHAIN_BYO_APIKEY_STRIPE:query@a.example.com,*.b.example.com')
		expect(secretFlagValue({ ...secret, query: true, body: true })).toBe(
			'KEYCHAIN_BYO_APIKEY_STRIPE:query,body@api.stripe.com',
		)
	})

	it('adds one --secret per key before the image, and never the value', () => {
		const args = buildMsbCreateArgs({
			sessionId: 's',
			image: 'img:1',
			memoryMib: 512,
			cpus: 1,
			hostPort: 3001,
			env: { FOO: 'bar' },
			secrets: [{ name: secret.name, hosts: secret.hosts }],
			sessionDir: '/d',
		})
		const i = args.indexOf('--secret')
		expect(args[i + 1]).toBe('KEYCHAIN_BYO_APIKEY_STRIPE@api.stripe.com')
		expect(args.at(-1)).toBe('img:1')
		expect(args.join(' ')).not.toContain(REAL)
	})

	it('without secrets the arguments are exactly what they were', () => {
		const base = {
			sessionId: 's',
			image: 'img:1',
			memoryMib: 512,
			cpus: 1,
			hostPort: 3001,
			env: { FOO: 'bar' },
			sessionDir: '/d',
		}
		expect(buildMsbCreateArgs({ ...base, secrets: [] })).toEqual(buildMsbCreateArgs(base))
		expect(buildMsbCreateArgs(base)).not.toContain('--secret')
	})

	it.each([
		[{ ...secret, name: 'bad name' }, /Invalid secret name/],
		[{ ...secret, name: 'PATH' }, /Reserved secret name/],
		[{ ...secret, name: 'LD_PRELOAD' }, /Reserved secret name/],
		[{ ...secret, name: 'MSB_X' }, /Reserved secret name/],
		[{ ...secret, value: '' }, /Invalid secret value/],
		[{ ...secret, hosts: [] }, /needs 1 to 8 sites/],
		[{ ...secret, hosts: ['localhost'] }, /Invalid site/],
		[{ ...secret, hosts: ['10.0.0.1'] }, /Invalid site/],
		[{ ...secret, hosts: ['a.com,b.com'] }, /Invalid site/],
		[{ ...secret, hosts: ['a.com --net-rule allow@any'] }, /Invalid site/],
	])('refuses %j', (bad, message) => {
		expect(() => assertValidSecrets([bad])).toThrow(message)
	})

	it('refuses a duplicate name', () => {
		expect(() => assertValidSecrets([secret, secret])).toThrow(/Duplicate secret name/)
	})

	describe('spawnSession', () => {
		function recorder(createError?: Error) {
			const calls: Array<{
				args: readonly string[]
				options?: { timeoutMs?: number; env?: Record<string, string> }
			}> = []
			const run = async (
				_bin: string,
				args: readonly string[],
				options?: { timeoutMs?: number; env?: Record<string, string> },
			) => {
				calls.push({ args, options })
				if (args[0] === 'create' && createError) throw createError
				if (args[0] === 'list') {
					return { stdout: JSON.stringify([{ name: 'sec-1', status: 'Running' }]), stderr: '' }
				}
				return { stdout: '', stderr: '' }
			}
			return { run, calls }
		}
		const deps = (run: ReturnType<typeof recorder>['run']) => ({
			msbBin: '/usr/local/bin/msb',
			run,
			sleep: async () => {},
			now: () => 0,
		})

		it('hands the real value to msb through its environment only', async () => {
			const dir = await mkdtemp(join(tmpdir(), 'maskin-msb-secret-'))
			try {
				const { run, calls } = recorder()
				const result = await spawnSession(
					{
						sessionId: 'sec-1',
						image: 'alpine:3.20',
						// The same name in env must not reach the box as a real value.
						env: { OK: 'value', [secret.name]: REAL },
						secrets: [secret],
						hostPort: 3001,
						sessionDir: dir,
					},
					deps(run),
				)
				expect(result.secretsHidden).toBe(1)
				const create = calls[0]
				expect(create?.args.join('\n')).not.toContain(REAL)
				expect(create?.args).toContain('--secret')
				expect(create?.options?.env).toEqual({ [secret.name]: REAL })
				// The other env var is still passed as before.
				expect(create?.args).toContain('OK=value')
			} finally {
				await rm(dir, { recursive: true, force: true })
			}
		})

		it('a long secret never spills into the session folder', async () => {
			const dir = await mkdtemp(join(tmpdir(), 'maskin-msb-secret-long-'))
			try {
				const long = 'k'.repeat(2400)
				const { run } = recorder()
				const result = await spawnSession(
					{
						sessionId: 'sec-1',
						image: 'alpine:3.20',
						env: { [secret.name]: long },
						secrets: [{ ...secret, value: long }],
						hostPort: 3001,
						sessionDir: dir,
					},
					deps(run),
				)
				expect(result.envOverflowSpilled).toBe(0)
				await expect(stat(join(dir, '.env-overflow.sh'))).rejects.toThrow()
			} finally {
				await rm(dir, { recursive: true, force: true })
			}
		})

		it('keeps the real value out of a create failure message', async () => {
			const dir = await mkdtemp(join(tmpdir(), 'maskin-msb-secret-fail-'))
			try {
				const { run } = recorder(
					Object.assign(new Error(`create failed: bad value ${REAL}`), { stderr: `echo ${REAL}` }),
				)
				const thrown = await spawnSession(
					{
						sessionId: 'sec-1',
						image: 'alpine:3.20',
						env: {},
						secrets: [secret],
						hostPort: 3001,
						sessionDir: dir,
					},
					deps(run),
				).catch((e: Error) => e)
				expect((thrown as Error).message).toMatch(/msb create failed/)
				expect((thrown as Error).message).not.toContain(REAL)
			} finally {
				await rm(dir, { recursive: true, force: true })
			}
		})

		it('without secrets, create runs with no extra environment', async () => {
			const dir = await mkdtemp(join(tmpdir(), 'maskin-msb-nosecret-'))
			try {
				const { run, calls } = recorder()
				const result = await spawnSession(
					{
						sessionId: 'sec-1',
						image: 'alpine:3.20',
						env: { OK: 'v' },
						hostPort: 3001,
						sessionDir: dir,
					},
					deps(run),
				)
				expect(result.secretsHidden).toBe(0)
				expect(calls[0]?.options?.env).toBeUndefined()
				expect(calls[0]?.args).not.toContain('--secret')
			} finally {
				await rm(dir, { recursive: true, force: true })
			}
		})
	})
})
