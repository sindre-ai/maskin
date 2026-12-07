import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { MicrosandboxDeps, ProcessSpawner } from '../services/microsandbox'
import { DesktopLimitError, WorkspaceDesktopRegistry } from '../services/workspace-desktop'

const WS = '11111111-1111-4111-8111-111111111111'
const agent = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const IDLE_MS = 10 * 60_000
const MAX = 3

const fetchImpl = (async (url: string | URL | Request) => {
	if (String(url).endsWith('/healthz')) return new Response('{"ready":true}', { status: 200 })
	return new Response('{"ok":true}', { status: 200 })
}) as typeof fetch

// Same fake msb as workspace-desktop-suspend.test.ts: snapshot create writes the archive, restore
// brings the sandbox back, `now` is a clock the tests advance.
function makeMsb() {
	const calls: string[][] = []
	const sandboxes = new Set<string>()
	const spawnProcess: ProcessSpawner = () => {
		const proc = new EventEmitter() as unknown as ChildProcess
		proc.unref = () => proc
		proc.kill = () => true
		return proc
	}
	const clock = { t: 1_000_000 }
	let nextPort = 42000
	const msb: MicrosandboxDeps = {
		msbBin: '/fake/msb',
		run: async (_bin, args) => {
			calls.push([...args])
			const [cmd, sub] = args
			const nameArg = args[args.indexOf('--name') + 1] as string
			if (cmd === 'run' || cmd === 'create') sandboxes.add(nameArg)
			if (cmd === 'remove') sandboxes.delete(args[args.length - 1] as string)
			if (cmd === 'snapshot' && sub === 'create') {
				await writeFile(args[args.indexOf('-o') + 1] as string, 'snapshot-bytes')
			}
			if (cmd === 'snapshot' && sub === 'restore') sandboxes.add(nameArg)
			if (cmd === 'list') {
				return {
					stdout: JSON.stringify([...sandboxes].map((name) => ({ name, status: 'Running' }))),
					stderr: '',
				}
			}
			return { stdout: '', stderr: '' }
		},
		sleep: async () => {},
		now: () => clock.t,
		findPort: async () => nextPort++,
		spawnProcess,
	}
	return { msb, calls, sandboxes, clock }
}

describe('WorkspaceDesktopRegistry running-computer limit', () => {
	let dir: string
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'desktop-limit-'))
	})
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true })
	})

	function makeRegistry(msb: MicrosandboxDeps, opts: { snapshots?: boolean; max?: number } = {}) {
		return new WorkspaceDesktopRegistry({
			msb,
			image: 'd',
			stateFile: join(dir, 'state', 'desktops.json'),
			fetchImpl,
			maxRunning: opts.max ?? MAX,
			snapshots:
				opts.snapshots === false
					? undefined
					: {
							dir: join(dir, 'snapshots'),
							idleSuspendMs: IDLE_MS,
							freeBytes: async () => 500 * 1024 ** 3,
						},
		})
	}
	const running = (r: WorkspaceDesktopRegistry) =>
		r.listForWorkspace(WS).filter((d) => d.status === 'running')
	const runCalls = (calls: string[][]) => calls.filter((c) => c[0] === 'run').length

	it('starts computers up to the limit without suspending anything', async () => {
		const { msb, calls } = makeMsb()
		const registry = makeRegistry(msb)
		for (let i = 1; i <= MAX; i++) await registry.ensure(WS, agent(i))

		expect(running(registry)).toHaveLength(MAX)
		expect(calls.some((c) => c[0] === 'snapshot')).toBe(false)
	})

	it('suspends the computer idle longest to make room for a new one', async () => {
		const { msb, clock } = makeMsb()
		const registry = makeRegistry(msb)
		for (let i = 1; i <= MAX; i++) {
			await registry.ensure(WS, agent(i))
			clock.t += 60_000
		}
		registry.touch(WS, agent(1)) // 1 is now the freshest, so 2 has been idle longest
		clock.t += 60_000

		await registry.ensure(WS, agent(4))

		expect(registry.get(WS, agent(2))?.status).toBe('suspended')
		expect(registry.get(WS, agent(1))?.status).toBe('running')
		expect(registry.get(WS, agent(3))?.status).toBe('running')
		expect(registry.get(WS, agent(4))?.status).toBe('running')
		expect(running(registry)).toHaveLength(MAX)
	})

	it('also makes room when a suspended computer is woken', async () => {
		const { msb, clock } = makeMsb()
		const registry = makeRegistry(msb)
		for (let i = 1; i <= MAX; i++) {
			await registry.ensure(WS, agent(i))
			clock.t += 60_000
		}
		await registry.ensure(WS, agent(4)) // suspends 1
		clock.t += 60_000
		expect(registry.get(WS, agent(1))?.status).toBe('suspended')

		const woke = await registry.ensure(WS, agent(1)) // suspends 2

		expect(woke?.status).toBe('running')
		expect(registry.get(WS, agent(2))?.status).toBe('suspended')
		expect(running(registry)).toHaveLength(MAX)
	})

	it('fails with a clear message instead of starting one more when none is idle', async () => {
		const { msb, calls, clock } = makeMsb()
		const registry = makeRegistry(msb)
		for (let i = 1; i <= MAX; i++) await registry.ensure(WS, agent(i))
		clock.t += 1_000 // all three were used a second ago

		const err = await registry.ensure(WS, agent(4)).catch((e) => e)

		expect(err).toBeInstanceOf(DesktopLimitError)
		expect((err as Error).message).toMatch(/already has 3 agent computers running/)
		expect(registry.get(WS, agent(4))).toBeUndefined()
		expect(runCalls(calls)).toBe(MAX)
		expect(running(registry)).toHaveLength(MAX)
	})

	it('never picks a computer with a viewer attached', async () => {
		const { msb, clock } = makeMsb()
		const registry = makeRegistry(msb)
		for (let i = 1; i <= MAX; i++) await registry.ensure(WS, agent(i))
		for (let i = 1; i <= MAX; i++) registry.viewerOpened(WS, agent(i))
		clock.t += IDLE_MS

		await expect(registry.ensure(WS, agent(4))).rejects.toBeInstanceOf(DesktopLimitError)
		expect(running(registry)).toHaveLength(MAX)
	})

	it('never picks a computer with an agent call in flight', async () => {
		const { msb, clock } = makeMsb()
		let release: () => void = () => {}
		const gate = new Promise<void>((r) => {
			release = r
		})
		const slowFetch = (async (url: string | URL | Request) => {
			if (String(url).endsWith('/healthz')) return new Response('{"ready":true}', { status: 200 })
			await gate
			return new Response('{"ok":true}', { status: 200 })
		}) as typeof fetch
		const registry = new WorkspaceDesktopRegistry({
			msb,
			image: 'd',
			stateFile: join(dir, 'state', 'desktops.json'),
			fetchImpl: slowFetch,
			maxRunning: 1,
			snapshots: {
				dir: join(dir, 'snapshots'),
				idleSuspendMs: IDLE_MS,
				freeBytes: async () => 500 * 1024 ** 3,
			},
		})
		await registry.ensure(WS, agent(1))
		const call = registry.control(WS, agent(1), '/exec', { command: 'render' })
		clock.t += IDLE_MS // the exec has run for ten minutes

		await expect(registry.ensure(WS, agent(2))).rejects.toBeInstanceOf(DesktopLimitError)
		expect(registry.get(WS, agent(1))?.status).toBe('running')

		release()
		await call
	})

	it('fails with a snapshots-off message when idle computers cannot be suspended', async () => {
		const { msb, clock } = makeMsb()
		const registry = makeRegistry(msb, { snapshots: false })
		for (let i = 1; i <= MAX; i++) await registry.ensure(WS, agent(i))
		clock.t += IDLE_MS

		const err = await registry.ensure(WS, agent(4)).catch((e) => e)

		expect(err).toBeInstanceOf(DesktopLimitError)
		expect((err as Error).message).toMatch(/snapshots are off/)
	})

	it('skips a computer that fails to suspend and tries the next one idle longest', async () => {
		const { msb, clock } = makeMsb()
		const realRun = msb.run as NonNullable<MicrosandboxDeps['run']>
		const registry = makeRegistry(
			{
				...msb,
				run: async (bin, args, opts) => {
					const snapshotOf = args[args.indexOf('--sandbox') + 1]
					const first = registry.get(WS, agent(1))
					if (args[0] === 'snapshot' && args[1] === 'create' && snapshotOf === first?.name) {
						throw new Error('cannot capture')
					}
					return realRun(bin, args, opts)
				},
			},
			{ max: 2 },
		)
		await registry.ensure(WS, agent(1))
		clock.t += 60_000
		await registry.ensure(WS, agent(2))
		clock.t += 60_000

		await registry.ensure(WS, agent(3))

		expect(registry.get(WS, agent(1))?.status).toBe('running')
		expect(registry.get(WS, agent(2))?.status).toBe('suspended')
		expect(registry.get(WS, agent(3))?.status).toBe('running')
	})

	it('lets concurrent starts stay within the limit', async () => {
		const { msb, clock } = makeMsb()
		const registry = makeRegistry(msb, { max: 2 })
		await registry.ensure(WS, agent(1))
		await registry.ensure(WS, agent(2))
		clock.t += IDLE_MS

		await Promise.all([registry.ensure(WS, agent(3)), registry.ensure(WS, agent(4))])

		expect(running(registry)).toHaveLength(2)
		expect(registry.listForWorkspace(WS)).toHaveLength(4)
	})

	it('has no limit when maxRunning is unset', async () => {
		const { msb, calls } = makeMsb()
		const registry = new WorkspaceDesktopRegistry({
			msb,
			image: 'd',
			stateFile: join(dir, 'state', 'desktops.json'),
			fetchImpl,
		})
		for (let i = 1; i <= 12; i++) await registry.ensure(WS, agent(i))

		expect(running(registry)).toHaveLength(12)
		expect(calls.some((c) => c[0] === 'snapshot')).toBe(false)
	})

	it('reports the limit in hostInfo', () => {
		const { msb } = makeMsb()
		expect(makeRegistry(msb).hostInfo().max_running).toBe(MAX)
	})
})
