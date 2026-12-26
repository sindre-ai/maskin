import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
	DigitalPostHttpError,
	type MemoClient,
	type MemoList,
	NotTestEnvironmentError,
	createMemoClient,
	createNodeTransport,
	isRetryableError,
	resolveBase,
} from '../../lib/digital-post/client'
import { readDigitalPostConfig } from '../../lib/digital-post/config'
import { type Letter, MemoParseError, isValidMemoId, parseMemo } from '../../lib/digital-post/memo'
import { DigitalPostPoller, type LetterSink, type PollEvent } from '../../lib/digital-post/poller'
import { backoffMs, withRetry } from '../../lib/digital-post/retry'
import { type MockServer, memoXml, startMockDigitalPost } from './digital-post-mock'

const noSleep = async () => {}

let mock: MockServer
beforeEach(async () => {
	mock = await startMockDigitalPost()
})
afterEach(async () => {
	await mock.close()
})

function setup(
	opts: {
		sink?: LetterSink
		attempts?: number
		sleep?: (ms: number) => Promise<void>
		intervalMs?: number
		maxBackoffMs?: number
		/** Replaces what the client does for a receipt. */
		receipt?: (id: string) => Promise<void>
		/** Replaces the list answer. */
		list?: (real: MemoClient) => Promise<MemoList>
	} = {},
) {
	const base = resolveBase(mock.url, { allowMock: true })
	const transport = createNodeTransport({ base, authHeader: 'Basic test', cert: '', key: '' })
	const saved: Letter[] = []
	const order: string[] = []
	const sink: LetterSink = opts.sink ?? {
		async save(letter) {
			order.push(`save ${letter.id}`)
			saved.push(letter)
		},
	}
	const events: PollEvent[] = []
	const real = createMemoClient(transport)
	const client: MemoClient = {
		listMemos: () => (opts.list ? opts.list(real) : real.listMemos()),
		fetchMemo: (id) => real.fetchMemo(id),
		sendReceipt: async (id) => {
			order.push(`receipt ${id}`)
			return opts.receipt ? opts.receipt(id) : real.sendReceipt(id)
		},
	}
	const poller = new DigitalPostPoller({
		client,
		sink,
		reporter: { report: (e) => void events.push(e) },
		sleep: opts.sleep ?? noSleep,
		attempts: opts.attempts ?? 3,
		intervalMs: opts.intervalMs,
		maxBackoffMs: opts.maxBackoffMs,
		random: () => 0.5,
	})
	return { poller, saved, order, events }
}

describe('test-environment guard', () => {
	it('accepts the test host and refuses everything else', () => {
		expect(resolveBase('https://api.test.digitalpost.dk/apis/v1').hostname).toBe(
			'api.test.digitalpost.dk',
		)
		for (const bad of [
			'https://api.digitalpost.dk/apis/v1',
			'https://digitalpost.dk',
			'https://api.test.digitalpost.dk.evil.example/x',
			'https://user:pw@api.test.digitalpost.dk/x',
			'http://api.test.digitalpost.dk/x',
			'not a url',
		]) {
			expect(() => resolveBase(bad), bad).toThrow(NotTestEnvironmentError)
		}
	})

	it('allows a localhost mock only when the caller opts in', () => {
		expect(() => resolveBase('http://127.0.0.1:9999/apis/v1')).toThrow(NotTestEnvironmentError)
		expect(resolveBase('http://127.0.0.1:9999/apis/v1', { allowMock: true }).port).toBe('9999')
		expect(() => resolveBase('http://example.com/x', { allowMock: true })).toThrow(
			NotTestEnvironmentError,
		)
	})

	it('config reads env and refuses a production URL', () => {
		const env = {
			DIGITAL_POST_CERT_PATH: '/c.pem',
			DIGITAL_POST_KEY_PATH: '/k.pem',
			DIGITAL_POST_AUTH_HEADER: 'Basic x',
		}
		const cfg = readDigitalPostConfig(env)
		expect(cfg.base.hostname).toBe('api.test.digitalpost.dk')
		expect(cfg.intervalMs).toBe(600_000)
		expect(() =>
			readDigitalPostConfig({ ...env, DIGITAL_POST_BASE_URL: 'https://api.digitalpost.dk/x' }),
		).toThrow(NotTestEnvironmentError)
		expect(() => readDigitalPostConfig({ ...env, DIGITAL_POST_POLL_INTERVAL_MS: '1000' })).toThrow()
		expect(() => readDigitalPostConfig({})).toThrow()
	})
})

describe('parseMemo', () => {
	it('reads header, sender and files', () => {
		const xml = memoXml({
			id: 'abc-1',
			label: 'A &amp; B',
			files: [
				{ name: 'x.pdf', mime: 'application/pdf', content: '%PDF-1.4' },
				{ name: 'x.pdf', mime: 'text/plain', content: 'hej' },
			],
		})
		const letter = parseMemo('abc-1', xml)
		expect(letter.label).toBe('A & B')
		expect(letter.senderLabel).toBe('Skattestyrelsen')
		expect(letter.created).toBe('2026-12-20T10:00:00Z')
		expect(letter.files.map((f) => f.name)).toEqual(['x.pdf', 'x_2.pdf'])
		expect(letter.files[0]?.bytes.toString()).toBe('%PDF-1.4')
		expect(letter.xml).toBe(xml)
	})

	it('rejects unreadable memos and unsafe ids', () => {
		expect(() => parseMemo('a', '<nothing/>')).toThrow(MemoParseError)
		expect(() =>
			parseMemo(
				'a',
				'<m:MessageHeader></m:MessageHeader><m:File><m:content>***</m:content></m:File>',
			),
		).toThrow(MemoParseError)
		expect(() => parseMemo('../etc', memoXml({ id: 'a' }))).toThrow(MemoParseError)
		expect(isValidMemoId('9f1c-ab')).toBe(true)
		for (const bad of ['', '../x', 'a/b', 'a b', 'x'.repeat(65), 7, null]) {
			expect(isValidMemoId(bad)).toBe(false)
		}
	})

	it('neutralises path tricks in file names', () => {
		const letter = parseMemo(
			'a',
			memoXml({ id: 'a', files: [{ name: '../../.ssh/id', mime: 'text/plain', content: 'x' }] }),
		)
		expect(letter.files[0]?.name).not.toContain('/')
		expect(letter.files[0]?.name.startsWith('.')).toBe(false)
	})
})

describe('retry', () => {
	it('doubles up to the cap with jitter', () => {
		const mid = () => 0.5
		expect([1, 2, 3, 4, 5].map((n) => backoffMs(n, 1000, 5000, 0.2, mid))).toEqual([
			1000, 2000, 4000, 5000, 5000,
		])
		expect(backoffMs(1, 1000, 5000, 0.2, () => 0)).toBe(800)
		expect(backoffMs(1, 1000, 5000, 0.2, () => 1)).toBe(1200)
	})

	it('stops at once on an error that waiting cannot fix', async () => {
		const fn = vi.fn().mockRejectedValue(new DigitalPostHttpError(403, 'no'))
		await expect(
			withRetry(fn, {
				attempts: 5,
				baseMs: 1,
				maxMs: 1,
				sleep: noSleep,
				isRetryable: isRetryableError,
			}),
		).rejects.toThrow('no')
		expect(fn).toHaveBeenCalledTimes(1)
	})

	it('classifies errors', () => {
		expect(isRetryableError(new DigitalPostHttpError(503, ''))).toBe(true)
		expect(isRetryableError(new DigitalPostHttpError(429, ''))).toBe(true)
		expect(isRetryableError(new DigitalPostHttpError(404, ''))).toBe(false)
		expect(isRetryableError(new Error('x'))).toBe(false)
	})
})

describe('poll cycle against the mock', () => {
	it('saves a letter first and sends the receipt after it', async () => {
		mock.memos.set('m1', { id: 'm1', label: 'Brev 1' })
		mock.memos.set('m2', { id: 'm2', label: 'Brev 2' })
		const { poller, saved, order, events } = setup()
		const res = await poller.runCycle()
		expect(res.done).toEqual(['m1', 'm2'])
		expect(order).toEqual(['save m1', 'receipt m1', 'save m2', 'receipt m2'])
		expect(saved.map((l) => l.label)).toEqual(['Brev 1', 'Brev 2'])
		expect(mock.receipts).toEqual(['m1', 'm2'])
		expect(events.filter((e) => e.kind === 'letter_done')).toHaveLength(2)
		expect(events.at(-1)).toEqual({ kind: 'cycle_end' })
		// Nothing left, so the next cycle does nothing.
		expect((await poller.runCycle()).listed).toBe(0)
	})

	it('does NOT send the receipt when saving fails, and tries the letter again next cycle', async () => {
		mock.memos.set('m1', { id: 'm1' })
		let fail = true
		const sink: LetterSink = {
			async save() {
				if (fail) throw new Error('disk full')
			},
		}
		const { poller, events } = setup({ sink, attempts: 2 })
		const first = await poller.runCycle()
		expect(first.failed).toEqual([{ id: 'm1', stage: 'save', error: 'disk full' }])
		expect(mock.receipts).toEqual([])
		expect(mock.memos.has('m1')).toBe(true)
		expect(events).toContainEqual({
			kind: 'letter_failed',
			id: 'm1',
			stage: 'save',
			error: 'disk full',
		})

		fail = false
		const second = await poller.runCycle()
		expect(second.done).toEqual(['m1'])
		expect(mock.receipts).toEqual(['m1'])
	})

	it('after a failed receipt it only retries the receipt, never saves twice', async () => {
		mock.memos.set('m1', { id: 'm1' })
		mock.failNext(/receipt/, 500, 3)
		const { poller, order, saved } = setup()
		const first = await poller.runCycle()
		expect(first.savedNotReceipted).toEqual(['m1'])
		expect(first.failed[0]?.stage).toBe('receipt')
		const second = await poller.runCycle()
		expect(second.done).toEqual(['m1'])
		expect(saved).toHaveLength(1)
		expect(order).toEqual(['save m1', 'receipt m1', 'receipt m1', 'receipt m1', 'receipt m1'])
		// Fetched once: the second cycle did not download the letter again.
		expect(mock.calls.filter((c) => c === 'GET /apis/v1/memos/m1')).toHaveLength(1)
	})

	it('retries a 503 with back-off and then succeeds', async () => {
		mock.memos.set('m1', { id: 'm1' })
		mock.failNext(/GET .*\/memos\/m1$/, 503, 2)
		const sleeps: number[] = []
		const { poller } = setup({
			sleep: async (ms) => {
				sleeps.push(ms)
			},
		})
		const res = await poller.runCycle()
		expect(res.done).toEqual(['m1'])
		expect(sleeps).toEqual([1000, 2000])
	})

	it('does not retry a 403 and moves on to the next letter', async () => {
		mock.memos.set('m1', { id: 'm1' })
		mock.memos.set('m2', { id: 'm2' })
		mock.failNext(/GET .*\/memos\/m1$/, 403, 5)
		const { poller } = setup()
		const res = await poller.runCycle()
		expect(res.failed.map((f) => [f.id, f.stage])).toEqual([['m1', 'fetch']])
		expect(res.done).toEqual(['m2'])
		expect(mock.calls.filter((c) => c === 'GET /apis/v1/memos/m1')).toHaveLength(1)
		expect(mock.memos.has('m1')).toBe(true)
	})

	it('leaves an unreadable letter in Digital Post and reports it', async () => {
		mock.memos.set('bad', { id: 'bad', rawXml: '<broken/>' })
		mock.memos.set('ok', { id: 'ok' })
		const { poller, events } = setup()
		const res = await poller.runCycle()
		expect(res.done).toEqual(['ok'])
		expect(res.failed[0]).toMatchObject({ id: 'bad', stage: 'parse' })
		expect(mock.memos.has('bad')).toBe(true)
		expect(events.some((e) => e.kind === 'letter_failed' && e.stage === 'parse')).toBe(true)
	})

	it('treats a 404 on the receipt as already received', async () => {
		mock.memos.set('m1', { id: 'm1' })
		const { poller } = setup({
			receipt: async () => {
				throw new DigitalPostHttpError(404, 'gone')
			},
		})
		expect((await poller.runCycle()).done).toEqual(['m1'])
	})

	it('reports a list failure and does not throw', async () => {
		mock.failNext(/memos\/$/, 500, 10)
		const { poller, events } = setup()
		const res = await poller.runCycle()
		expect(res.listFailed).toBe(true)
		expect(events).toContainEqual(expect.objectContaining({ kind: 'list_failed', consecutive: 1 }))
		expect(events.at(-1)).toEqual({ kind: 'cycle_end' })
		await poller.runCycle()
		expect(events).toContainEqual(expect.objectContaining({ kind: 'list_failed', consecutive: 2 }))
	})

	it('survives a reporter that throws', async () => {
		mock.memos.set('m1', { id: 'm1' })
		const { poller } = setup()
		const throwing = new DigitalPostPoller({
			client: createMemoClient(
				createNodeTransport({
					base: resolveBase(mock.url, { allowMock: true }),
					authHeader: 'Basic test',
					cert: '',
					key: '',
				}),
			),
			sink: { save: async () => {} },
			reporter: {
				report: () => {
					throw new Error('reporter down')
				},
			},
			sleep: noSleep,
		})
		expect(poller).toBeDefined()
		expect((await throwing.runCycle()).done).toEqual(['m1'])
	})

	it('never fetches an id that is not safe in a path', async () => {
		mock.memos.set('ok', { id: 'ok' })
		const { poller, events } = setup({
			list: async (real) => ({ ids: (await real.listMemos()).ids, invalid: ['../admin'] }),
		})
		await poller.runCycle()
		expect(events).toContainEqual({ kind: 'invalid_ids', ids: ['../admin'] })
		expect(mock.calls.some((c) => c.includes('admin'))).toBe(false)
	})
})

describe('poll loop', () => {
	it('keeps going after failures, backs off while listing fails, and stops cleanly', async () => {
		vi.useFakeTimers()
		try {
			mock.failNext(/memos\/$/, 500, 100)
			const { poller } = setup({ attempts: 1, intervalMs: 1000, maxBackoffMs: 4000 })
			poller.start()
			poller.start() // a second start does nothing
			await vi.advanceTimersByTimeAsync(0)
			const listCalls = () => mock.calls.filter((c) => c === 'GET /apis/v1/memos/').length
			await vi.waitFor(() => expect(listCalls()).toBe(1))
			// Back-off after 1 failure is about 1s, after 2 about 2s: not 1s each time.
			await vi.advanceTimersByTimeAsync(1300)
			await vi.waitFor(() => expect(listCalls()).toBe(2))
			await vi.advanceTimersByTimeAsync(1300)
			expect(listCalls()).toBe(2)
			await vi.advanceTimersByTimeAsync(1000)
			await vi.waitFor(() => expect(listCalls()).toBe(3))
			await poller.stop()
			await vi.advanceTimersByTimeAsync(60_000)
			expect(listCalls()).toBe(3)
		} finally {
			vi.useRealTimers()
		}
	})
})
