import { PDFDocument } from '@cantoo/pdf-lib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createMemoClient, createNodeTransport, resolveBase } from '../../lib/digital-post/client'
import {
	FLAG_RECEIPT_WITHOUT_FILE,
	FLAG_UNFETCHED_PAST_DAY_5,
	type FetchLogLine,
	type FetchLogStore,
	createFetchLog,
	readableState,
} from '../../lib/digital-post/fetch-log'
import { DigitalPostPoller, type LetterSink } from '../../lib/digital-post/poller'
import { type MockServer, startMockDigitalPost } from './digital-post-mock'

const noSleep = async () => {}
const DAY = 24 * 60 * 60 * 1000

let mock: MockServer
beforeEach(async () => {
	mock = await startMockDigitalPost()
})
afterEach(async () => {
	await mock.close()
})

function memoryStore(failWrites = false) {
	let text = ''
	const store: FetchLogStore & { lines(): FetchLogLine[] } = {
		async append(lines) {
			if (failWrites) throw new Error('disk full')
			text += `${lines.join('\n')}\n`
		},
		async read() {
			return text
		},
		lines: () =>
			text
				.split('\n')
				.filter(Boolean)
				.map((l) => JSON.parse(l) as FetchLogLine),
	}
	return store
}

function rig(store: FetchLogStore, clock: { t: number }, sink?: LetterSink) {
	const base = resolveBase(mock.url, { allowMock: true })
	const real = createMemoClient(
		createNodeTransport({ base, authHeader: 'Basic test', cert: '', key: '' }),
	)
	const log = createFetchLog({ store, now: () => new Date(clock.t) })
	const saved: string[] = []
	const inner: LetterSink = sink ?? {
		async save(letter) {
			saved.push(letter.id)
		},
	}
	const poller = new DigitalPostPoller({
		client: log.wrapClient(real),
		sink: log.wrapSink(inner),
		sleep: noSleep,
		attempts: 3,
		random: () => 0.5,
	})
	return { poller, saved, log, real }
}

const T0 = Date.parse('2026-12-20T10:00:00Z')

describe('fetch log', () => {
	it('writes one receipted line with every time for a good letter', async () => {
		mock.memos.set('a1', { id: 'a1' })
		const store = memoryStore()
		const clock = { t: T0 }
		const { poller } = rig(store, clock)
		await poller.runCycle()
		const lines = store.lines()
		expect(lines.map((l) => l.kind)).toEqual(['first_seen', 'letter'])
		expect(lines[1]).toMatchObject({
			id: 'a1',
			outcome: 'receipted',
			fetched_at: new Date(T0).toISOString(),
			saved_at: new Date(T0).toISOString(),
			readable: 'text',
			receipt_at: new Date(T0).toISOString(),
			flag: null,
		})
		expect(mock.receipts).toEqual(['a1'])
	})

	it('flags a receipt sent for a letter with nothing readable', async () => {
		mock.memos.set('b1', {
			id: 'b1',
			files: [{ name: 'scan.png', mime: 'image/png', content: 'xx' }],
		})
		const store = memoryStore()
		const { poller } = rig(store, { t: T0 })
		await poller.runCycle()
		const letter = store.lines().find((l) => l.kind === 'letter')
		expect(letter).toMatchObject({ readable: 'none', flag: FLAG_RECEIPT_WITHOUT_FILE })
	})

	it('flags a receipt that goes out with no save at all', async () => {
		mock.memos.set('c1', { id: 'c1' })
		const store = memoryStore()
		const { log, real } = rig(store, { t: T0 })
		await log.wrapClient(real).sendReceipt('c1')
		const letter = store.lines().find((l) => l.kind === 'letter')
		expect(letter).toMatchObject({
			saved_at: null,
			readable: null,
			flag: FLAG_RECEIPT_WITHOUT_FILE,
		})
	})

	it('writes one failed line for a save that fails on every retry, and sends no receipt', async () => {
		mock.memos.set('d1', { id: 'd1' })
		const store = memoryStore()
		const { poller } = rig(
			store,
			{ t: T0 },
			{
				async save() {
					throw new Error('storage down')
				},
			},
		)
		await poller.runCycle()
		await poller.runCycle()
		const failed = store.lines().filter((l) => l.kind === 'letter')
		expect(failed).toHaveLength(1)
		expect(failed[0]).toMatchObject({
			outcome: 'failed',
			stage: 'save',
			fetched_at: new Date(T0).toISOString(),
			saved_at: null,
			receipt_at: null,
		})
		expect(mock.receipts).toEqual([])
	})

	it('flags a letter still in Digital Post after day 5, once, also after a restart', async () => {
		mock.memos.set('e1', { id: 'e1' })
		mock.failNext(/GET \/apis\/v1\/memos\/e1/, 500, 1000)
		const store = memoryStore()
		const clock = { t: T0 }
		const first = rig(store, clock)
		await first.poller.runCycle()
		clock.t = T0 + 4 * DAY
		await first.poller.runCycle()
		expect(store.lines().some((l) => l.kind === 'flag')).toBe(false)
		clock.t = T0 + 5 * DAY + 1000
		await first.poller.runCycle()
		await first.poller.runCycle()
		// A new process reads the old log: same first-seen, no second flag.
		const second = rig(store, { t: T0 + 6 * DAY })
		await second.poller.runCycle()
		const flags = store.lines().filter((l) => l.kind === 'flag')
		expect(flags).toHaveLength(1)
		expect(flags[0]).toMatchObject({
			id: 'e1',
			flag: FLAG_UNFETCHED_PAST_DAY_5,
			first_seen: new Date(T0).toISOString(),
		})
		expect(store.lines().filter((l) => l.kind === 'first_seen')).toHaveLength(1)
	})

	it('never holds back a letter when the log cannot be written', async () => {
		mock.memos.set('f1', { id: 'f1' })
		const { poller, saved } = rig(memoryStore(true), { t: T0 })
		const res = await poller.runCycle()
		expect(res.done).toEqual(['f1'])
		expect(saved).toEqual(['f1'])
		expect(mock.receipts).toEqual(['f1'])
	})
})

describe('readableState', () => {
	const file = (mime: string, content: string | Buffer) => ({
		name: 'x',
		mime,
		bytes: Buffer.from(content),
	})
	it('reads text and html, ignores empty html and scripts', async () => {
		expect(await readableState([file('text/plain', 'Hej')])).toBe('text')
		expect(await readableState([file('text/html', '<p>Hej</p>')])).toBe('text')
		expect(await readableState([file('text/html', '<script>x()</script><p> </p>')])).toBe('none')
		expect(await readableState([file('text/plain', '   ')])).toBe('none')
	})
	it('says pdf_opens only for a PDF that opens with a page', async () => {
		const doc = await PDFDocument.create()
		doc.addPage()
		const bytes = Buffer.from(await doc.save())
		expect(await readableState([file('application/pdf', bytes)])).toBe('pdf_opens')
		expect(await readableState([file('application/pdf', '%PDF-1.4 broken')])).toBe('none')
		expect(await readableState([file('image/png', 'x')])).toBe('none')
	})
})
