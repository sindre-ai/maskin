import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
	type ArchiveDb,
	type ArchiveStore,
	type LogRow,
	archiveWindow,
	listManifests,
	purgeManifest,
	readArchive,
} from '../../lib/session-log-archive'

const row = (id: number, iso: string, session = 'a'): LogRow => ({
	id: String(id),
	session_id: session,
	stream: 'stdout',
	content: `line ünï\n"${id}"`,
	created_at: iso,
})

const OLD = '2026-12-01T10:00:00.123456Z'
const cutoff = Date.parse('2026-12-02T12:00:00Z')

function setup() {
	const table = new Map<string, LogRow>()
	for (let i = 20000; i < 20050; i++) table.set(String(i), row(i, OLD, i % 2 ? 's1' : 's2'))
	for (let i = 30000; i < 30010; i++) table.set(String(i), row(i, '2026-12-02T10:00:00.500000Z'))
	const db: ArchiveDb = {
		async readWindow(s, e) {
			return [...table.values()]
				.filter((r) => +r.id >= s && +r.id < e)
				.sort((a, b) => +a.id - +b.id)
		},
		async deleteIds(ids) {
			let n = 0
			for (const i of ids) if (table.delete(i)) n++
			return n
		},
	}
	const objects = new Map<string, Buffer>()
	const store: ArchiveStore = {
		async put(k, d) {
			objects.set(k, d)
		},
		async get(k) {
			const v = objects.get(k)
			if (!v) throw new Error(`no key ${k}`)
			return v
		},
		async listWithMetadata(p) {
			return [...objects]
				.filter(([k]) => k.startsWith(p))
				.map(([key, v]) => ({ key, size: v.length }))
		},
	}
	return { table, db, objects, store }
}

describe('session log archive', () => {
	it('refuses a window that holds a row inside the retention period, and writes nothing', async () => {
		const { table, db, store, objects } = setup()
		table.set('20055', row(20055, '2026-12-08T10:00:00.000000Z'))
		expect((await archiveWindow(db, store, 20000, cutoff)).status).toBe('too-new')
		expect(objects.size).toBe(0)
	})

	it('archives, writes a plain gzip NDJSON chunk and a manifest, and marks empty windows', async () => {
		const { db, store, objects } = setup()
		const r = await archiveWindow(db, store, 20000, cutoff)
		expect(r).toMatchObject({ status: 'archived', rows: 50 })
		expect((await archiveWindow(db, store, 40000, cutoff)).status).toBe('empty')
		const key = [...objects.keys()].find((k) => k.includes('chunks/000000020000'))
		const lines = gunzipSync(objects.get(key as string) as Buffer)
			.toString()
			.split('\n')
		expect(JSON.parse(lines[0] as string)[3]).toBe('line ünï\n"20000"')
		expect(await listManifests(store)).toHaveLength(2)
	})

	it('reads one session back exactly as it was stored', async () => {
		const { db, store } = setup()
		await archiveWindow(db, store, 20000, cutoff)
		const back = await readArchive(store, {
			sessionId: 's1',
			fromMs: Date.parse('2026-12-01T00:00:00Z'),
			toMs: Date.parse('2026-12-01T23:00:00Z'),
		})
		expect(back).toHaveLength(25)
		expect(back[0]).toEqual(row(20001, OLD, 's1'))
	})

	it('does not call a window verified when the database changes under it', async () => {
		const { db, store } = setup()
		let calls = 0
		const flaky: ArchiveDb = {
			...db,
			async readWindow(s, e) {
				const r = await db.readWindow(s, e)
				if (++calls === 2 && r[0]) r[0] = { ...r[0], content: 'changed' }
				return r
			},
		}
		expect((await archiveWindow(flaky, store, 30000, cutoff)).status).toBe('mismatch')
		expect(await listManifests(store)).toHaveLength(0)
	})

	it('deletes only after the chunk re-verifies, only archived ids, and never inside retention', async () => {
		const { table, db, store, objects } = setup()
		await archiveWindow(db, store, 20000, cutoff)
		const [m] = await listManifests(store)
		const chunk = [...objects.keys()].find((k) => k.includes('chunks/')) as string
		const good = objects.get(chunk) as Buffer

		const tampered = Buffer.from(good)
		tampered[Math.floor(tampered.length / 2)] ^= 0xff
		objects.set(chunk, tampered)
		expect((await purgeManifest(db, store, m?.key as string, cutoff)).status).toBe('skipped')
		expect(table.size).toBe(60)

		objects.set(chunk, good)
		const early = Date.parse('2026-12-01T00:00:00Z')
		expect((await purgeManifest(db, store, m?.key as string, early)).status).toBe('skipped')
		expect(table.size).toBe(60)

		table.set('20500', row(20500, OLD)) // arrived after the archive: must survive
		const done = await purgeManifest(db, store, m?.key as string, cutoff)
		expect(done).toEqual({ status: 'purged', start: 20000, archivedRows: 50, deletedRows: 50 })
		expect(table.has('20500')).toBe(true)
		expect(table.size).toBe(11)
	})
})
