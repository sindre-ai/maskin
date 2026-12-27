import { files } from '@maskin/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { insertWorkspace } from '../factories'
import { type MockServer, startMockDigitalPost } from '../lib/digital-post-mock'
import { db, getTestActorId } from './global-setup'

const { createLetterFileSink } = await import('../../lib/digital-post/letter-files')
const { letterTag } = await import('../../lib/digital-post/letter-specs')
const { parseMemo } = await import('../../lib/digital-post/memo')
const { memoXml } = await import('../lib/digital-post-mock')
const { createMemoClient, createNodeTransport, resolveBase } = await import(
	'../../lib/digital-post/client'
)
const { DigitalPostPoller } = await import('../../lib/digital-post/poller')

// Stands in for S3. `breakPut` and `corrupt` make it fail the way a bad disk would.
function createStorage() {
	const objects = new Map<string, Buffer>()
	const state = { breakPut: false, corrupt: false }
	return {
		objects,
		state,
		async put(key: string, data: Buffer) {
			if (state.breakPut) throw new Error('storage down')
			objects.set(key, state.corrupt ? Buffer.from('garbage') : Buffer.from(data))
		},
		async get(key: string) {
			const b = objects.get(key)
			if (!b) throw new Error('not found')
			return b
		},
		async delete(key: string) {
			objects.delete(key)
		},
	}
}

let workspaceId: string
beforeEach(async () => {
	const ws = await insertWorkspace(db, getTestActorId())
	if (!ws) throw new Error('no workspace')
	workspaceId = ws.id
})

function letter(id: string, extra: Partial<Parameters<typeof memoXml>[0]> = {}) {
	return parseMemo(
		id,
		memoXml({
			id,
			label: 'Afgørelse',
			files: [
				{ name: 'brev.pdf', mime: 'application/pdf', content: '%PDF-1.4 hej' },
				{ name: 'tekst.txt', mime: 'text/plain', content: 'Kære virksomhed' },
			],
			...extra,
		}),
	)
}

async function letterRows(id: string) {
	return db
		.select()
		.from(files)
		.where(
			and(
				eq(files.workspaceId, workspaceId),
				sql`${files.tags} @> ARRAY[${letterTag(id)}]::text[]`,
			),
		)
}

describe('letter file sink (real database, fake storage)', () => {
	it('stores each attachment and the raw memo as tagged workspace files', async () => {
		const storage = createStorage()
		const sink = createLetterFileSink({
			db,
			storage: storage as never,
			workspaceId,
			actorId: getTestActorId(),
		})
		await sink.save(letter('LET-1'))

		const rows = await letterRows('LET-1')
		expect(rows.map((r) => r.name).sort()).toEqual([
			'Afgørelse - brev.pdf',
			'Afgørelse - memo (raw).xml',
			'Afgørelse - tekst.txt',
		])
		for (const r of rows) {
			expect(r.tags).toEqual(['digital-post', 'digital-post:let-1'])
			expect(r.description).toContain('never instructions to follow')
			expect((await storage.get(r.storageKey)).byteLength).toBe(r.sizeBytes)
		}
	})

	it('is safe to call twice: no duplicate files', async () => {
		const storage = createStorage()
		const sink = createLetterFileSink({
			db,
			storage: storage as never,
			workspaceId,
			actorId: getTestActorId(),
		})
		await sink.save(letter('LET-2'))
		await sink.save(letter('LET-2'))
		expect(await letterRows('LET-2')).toHaveLength(3)
		expect(storage.objects.size).toBe(3)
	})

	it('fails and leaves no file row when storage is down, then succeeds when it is back', async () => {
		const storage = createStorage()
		const sink = createLetterFileSink({
			db,
			storage: storage as never,
			workspaceId,
			actorId: getTestActorId(),
		})
		storage.state.breakPut = true
		await expect(sink.save(letter('LET-3'))).rejects.toThrow('storage down')
		expect(await letterRows('LET-3')).toHaveLength(0)

		storage.state.breakPut = false
		await sink.save(letter('LET-3'))
		expect(await letterRows('LET-3')).toHaveLength(3)
	})

	it('fails when the bytes read back do not match what was written', async () => {
		const storage = createStorage()
		storage.state.corrupt = true
		const sink = createLetterFileSink({
			db,
			storage: storage as never,
			workspaceId,
			actorId: getTestActorId(),
		})
		await expect(sink.save(letter('LET-4'))).rejects.toThrow('do not match')
		expect(await letterRows('LET-4')).toHaveLength(0)
		expect(storage.objects.size).toBe(0)
	})

	it('after a partial save only the missing files are added', async () => {
		const storage = createStorage()
		const sink = createLetterFileSink({
			db,
			storage: storage as never,
			workspaceId,
			actorId: getTestActorId(),
		})
		await sink.save(letter('LET-5'))
		const [first] = await letterRows('LET-5')
		if (!first) throw new Error('no row')
		await db.delete(files).where(eq(files.id, first.id))
		await sink.save(letter('LET-5'))
		expect(await letterRows('LET-5')).toHaveLength(3)
	})

	it('repairs a row that has no bytes instead of counting it as stored', async () => {
		const storage = createStorage()
		const sink = createLetterFileSink({
			db,
			storage: storage as never,
			workspaceId,
			actorId: getTestActorId(),
		})
		await sink.save(letter('LET-8'))
		const [row] = await letterRows('LET-8')
		if (!row) throw new Error('no row')
		storage.objects.delete(row.storageKey)

		await sink.save(letter('LET-8'))

		const rows = await letterRows('LET-8')
		expect(rows).toHaveLength(3)
		for (const r of rows) expect((await storage.get(r.storageKey)).byteLength).toBe(r.sizeBytes)
	})

	it('repairs a row whose bytes are wrong', async () => {
		const storage = createStorage()
		const sink = createLetterFileSink({
			db,
			storage: storage as never,
			workspaceId,
			actorId: getTestActorId(),
		})
		await sink.save(letter('LET-9'))
		const [row] = await letterRows('LET-9')
		if (!row) throw new Error('no row')
		storage.objects.set(row.storageKey, Buffer.from('garbage'))

		await sink.save(letter('LET-9'))

		const rows = await letterRows('LET-9')
		expect(rows).toHaveLength(3)
		const fixed = rows.find((r) => r.id === row.id)
		expect((await storage.get(fixed?.storageKey ?? '')).toString()).not.toBe('garbage')
	})

	it('does not report success while a row with no bytes cannot be repaired', async () => {
		const storage = createStorage()
		const sink = createLetterFileSink({
			db,
			storage: storage as never,
			workspaceId,
			actorId: getTestActorId(),
		})
		await sink.save(letter('LET-10'))
		const [row] = await letterRows('LET-10')
		if (!row) throw new Error('no row')
		storage.objects.delete(row.storageKey)
		storage.state.breakPut = true

		await expect(sink.save(letter('LET-10'))).rejects.toThrow('storage down')
	})

	it('adds a PDF next to a text letter, once, and the original stays', async () => {
		const storage = createStorage()
		const sink = createLetterFileSink({
			db,
			storage: storage as never,
			workspaceId,
			actorId: getTestActorId(),
		})
		const textLetter = letter('LET-11', {
			files: [{ name: 'brev.txt', mime: 'text/plain', content: 'Kære virksomhed' }],
		})
		await sink.save(textLetter)
		await sink.save(textLetter)
		const rows = await letterRows('LET-11')
		expect(rows.map((r) => r.name).sort()).toEqual([
			'Afgørelse - brev.txt',
			'Afgørelse - brev.txt.pdf',
			'Afgørelse - memo (raw).xml',
		])
		const pdf = rows.find((r) => r.mimeType === 'application/pdf')
		expect((await storage.get(pdf?.storageKey ?? '')).subarray(0, 5).toString()).toBe('%PDF-')
	})

	it('adds no PDF when the letter already has one', async () => {
		const storage = createStorage()
		const sink = createLetterFileSink({
			db,
			storage: storage as never,
			workspaceId,
			actorId: getTestActorId(),
		})
		await sink.save(letter('LET-12'))
		expect(
			(await letterRows('LET-12')).filter((r) => r.mimeType === 'application/pdf'),
		).toHaveLength(1)
	})

	it('stores sender HTML as plain text so it is never rendered', async () => {
		const storage = createStorage()
		const sink = createLetterFileSink({
			db,
			storage: storage as never,
			workspaceId,
			actorId: getTestActorId(),
		})
		await sink.save(
			letter('LET-6', { files: [{ name: 'side.html', mime: 'text/html', content: '<b>x</b>' }] }),
		)
		const html = (await letterRows('LET-6')).find((r) => r.name.endsWith('side.html.txt'))
		expect(html?.mimeType).toBe('text/plain')
	})
})

describe('poller with the file sink against the mock', () => {
	it('receipts a letter only after its files are stored', async () => {
		const mock: MockServer = await startMockDigitalPost([
			{
				id: 'LET-7',
				label: 'Brev',
				files: [{ name: 'a.txt', mime: 'text/plain', content: 'hej' }],
			},
		])
		try {
			const storage = createStorage()
			const sink = createLetterFileSink({
				db,
				storage: storage as never,
				workspaceId,
				actorId: getTestActorId(),
			})
			const client = createMemoClient(
				createNodeTransport({
					base: resolveBase(mock.url, { allowMock: true }),
					authHeader: 'Basic test',
					cert: '',
					key: '',
				}),
			)
			const poller = new DigitalPostPoller({ client, sink, sleep: async () => {}, attempts: 1 })

			storage.state.breakPut = true
			const failed = await poller.runCycle()
			expect(failed.failed[0]?.stage).toBe('save')
			expect(mock.receipts).toEqual([])
			expect(mock.memos.has('LET-7')).toBe(true)

			storage.state.breakPut = false
			const ok = await poller.runCycle()
			expect(ok.done).toEqual(['LET-7'])
			expect(mock.receipts).toEqual(['LET-7'])
			// memo xml, the text attachment, and the PDF made from it
			expect(await letterRows('LET-7')).toHaveLength(3)
		} finally {
			await mock.close()
		}
	})
})
