/**
 * Archive of old session_logs rows in object storage (bucket), with proof before any delete.
 *
 * Layout under PREFIX (all keys are plain files, readable without this code: gunzip the chunk,
 * every line is a JSON array [id, session_id, stream, content, created_at]):
 *   chunks/<start>_<end>_<minEpoch>_<maxEpoch>.ndjson.gz   the rows with start <= id < end
 *   manifests/<same name>.json                              written only after the chunk is verified
 *
 * A chunk is verified when the object read back from the bucket has the same sha256 as what was
 * uploaded AND as a second, fresh read of the same id window from the database. Delete only ever
 * touches ids that are inside a verified chunk, after re-reading that chunk from the bucket.
 */
import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'

export const PREFIX = 'session-logs-archive/v1/'
export const WINDOW_IDS = 10000
export const DELETE_BATCH = 1000

export interface LogRow {
	id: string
	session_id: string
	stream: string
	content: string
	/** UTC, microsecond precision, e.g. 2026-12-01T10:00:00.123456Z (so it round-trips exactly). */
	created_at: string
}

export interface ArchiveDb {
	/** Rows with start <= id < end, ordered by id. */
	readWindow(start: number, end: number): Promise<LogRow[]>
	/** Deletes exactly these ids; returns how many rows went. */
	deleteIds(ids: string[]): Promise<number>
}

export interface ArchiveStore {
	put(key: string, data: Buffer): Promise<void>
	get(key: string): Promise<Buffer>
	listWithMetadata(prefix: string): Promise<{ key: string; size: number }[]>
}

export interface Manifest {
	version: 1
	startId: number
	endId: number
	rows: number
	firstId: string | null
	lastId: string | null
	rawBytes: number
	gzBytes: number
	rawSha256: string
	gzSha256: string
	minCreatedAt: string | null
	maxCreatedAt: string | null
	chunkKey: string | null
	archivedAt: string
}

const pad = (n: number) => String(n).padStart(12, '0')
export const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
export const windowStart = (id: number) => Math.floor(id / WINDOW_IDS) * WINDOW_IDS
/** created_at string to epoch milliseconds (cuts microseconds, which Date.parse may not accept). */
export const toMs = (createdAt: string) => Date.parse(`${createdAt.slice(0, 23)}Z`)

export function nameFor(start: number, end: number, minMs: number, maxMs: number) {
	return `${pad(start)}_${pad(end)}_${Math.floor(minMs / 1000)}_${Math.floor(maxMs / 1000)}`
}
export const chunkKey = (name: string) => `${PREFIX}chunks/${name}.ndjson.gz`
export const manifestKey = (name: string) => `${PREFIX}manifests/${name}.json`

/** Name parts from a manifest or chunk key; null when the key is not one of ours. */
export function parseName(key: string) {
	const m = /\/(\d{12})_(\d{12})_(\d+)_(\d+)\.(?:json|ndjson\.gz)$/.exec(key)
	if (!m) return null
	return {
		start: Number(m[1]),
		end: Number(m[2]),
		minEpoch: Number(m[3]),
		maxEpoch: Number(m[4]),
	}
}

export function serializeRows(rows: LogRow[]): string {
	return rows
		.map((r) => `${JSON.stringify([r.id, r.session_id, r.stream, r.content, r.created_at])}\n`)
		.join('')
}

export function parseRows(raw: string): LogRow[] {
	const out: LogRow[] = []
	for (const line of raw.split('\n')) {
		if (!line) continue
		const [id, session_id, stream, content, created_at] = JSON.parse(line) as string[]
		out.push({
			id: id as string,
			session_id: session_id as string,
			stream: stream as string,
			content: content as string,
			created_at: created_at as string,
		})
	}
	return out
}

export type ArchiveResult =
	| { status: 'empty'; start: number }
	| { status: 'archived'; start: number; rows: number; gzBytes: number }
	| { status: 'too-new'; start: number }
	| { status: 'mismatch'; start: number; reason: string }

/**
 * Copies one id window to the bucket and proves it. Stops (too-new) when any row in the window is
 * newer than the cutoff, so nothing inside the retention period is ever archived for deletion.
 */
export async function archiveWindow(
	db: ArchiveDb,
	store: ArchiveStore,
	start: number,
	cutoffMs: number,
	now: () => Date = () => new Date(),
): Promise<ArchiveResult> {
	const end = start + WINDOW_IDS
	const rows = await db.readWindow(start, end)
	if (rows.length === 0) {
		const name = nameFor(start, end, 0, 0)
		const manifest: Manifest = {
			version: 1,
			startId: start,
			endId: end,
			rows: 0,
			firstId: null,
			lastId: null,
			rawBytes: 0,
			gzBytes: 0,
			rawSha256: sha256(''),
			gzSha256: '',
			minCreatedAt: null,
			maxCreatedAt: null,
			chunkKey: null,
			archivedAt: now().toISOString(),
		}
		await store.put(manifestKey(name), Buffer.from(JSON.stringify(manifest)))
		return { status: 'empty', start }
	}
	const times = rows.map((r) => toMs(r.created_at))
	const minMs = Math.min(...times)
	const maxMs = Math.max(...times)
	if (maxMs >= cutoffMs) return { status: 'too-new', start }

	const raw = serializeRows(rows)
	const rawBuf = Buffer.from(raw)
	const gz = gzipSync(rawBuf, { level: 6 })
	const name = nameFor(start, end, minMs, maxMs)
	const key = chunkKey(name)
	await store.put(key, gz)

	// Proof 1: what the bucket returns is what we sent.
	const back = await store.get(key)
	const gzSha = sha256(gz)
	if (sha256(back) !== gzSha) return { status: 'mismatch', start, reason: 'bucket bytes differ' }
	const backRaw = gunzipSync(back)
	const rawSha = sha256(backRaw)
	// Proof 2: a fresh read of the same ids from the database gives the same text.
	const fresh = serializeRows(await db.readWindow(start, end))
	if (sha256(fresh) !== rawSha) {
		return { status: 'mismatch', start, reason: 'database rows changed or differ from bucket' }
	}
	if (parseRows(backRaw.toString()).length !== rows.length) {
		return { status: 'mismatch', start, reason: 'row count differs' }
	}

	const manifest: Manifest = {
		version: 1,
		startId: start,
		endId: end,
		rows: rows.length,
		firstId: rows[0]?.id ?? null,
		lastId: rows[rows.length - 1]?.id ?? null,
		rawBytes: rawBuf.length,
		gzBytes: gz.length,
		rawSha256: rawSha,
		gzSha256: gzSha,
		minCreatedAt: rows.find((_, i) => times[i] === minMs)?.created_at ?? null,
		maxCreatedAt: rows.find((_, i) => times[i] === maxMs)?.created_at ?? null,
		chunkKey: key,
		archivedAt: now().toISOString(),
	}
	await store.put(manifestKey(name), Buffer.from(JSON.stringify(manifest)))
	return { status: 'archived', start, rows: rows.length, gzBytes: gz.length }
}

/** Reads a manifest and its chunk back from the bucket and checks both against the manifest. */
export async function verifyManifest(
	store: ArchiveStore,
	key: string,
): Promise<{ ok: true; manifest: Manifest; rows: LogRow[] } | { ok: false; reason: string }> {
	const manifest = JSON.parse((await store.get(key)).toString()) as Manifest
	if (manifest.rows === 0 || !manifest.chunkKey) return { ok: true, manifest, rows: [] }
	const gz = await store.get(manifest.chunkKey)
	if (sha256(gz) !== manifest.gzSha256) return { ok: false, reason: 'chunk gz checksum differs' }
	const raw = gunzipSync(gz)
	if (sha256(raw) !== manifest.rawSha256)
		return { ok: false, reason: 'chunk text checksum differs' }
	const rows = parseRows(raw.toString())
	if (rows.length !== manifest.rows) return { ok: false, reason: 'chunk row count differs' }
	return { ok: true, manifest, rows }
}

export type PurgeResult =
	| { status: 'purged'; start: number; archivedRows: number; deletedRows: number }
	| { status: 'skipped'; start: number; reason: string }

/** Deletes the rows of one verified chunk, by id, after re-reading the chunk from the bucket. */
export async function purgeManifest(
	db: ArchiveDb,
	store: ArchiveStore,
	key: string,
	cutoffMs: number,
	onBatch?: () => Promise<void>,
): Promise<PurgeResult> {
	const name = parseName(key)
	if (!name) return { status: 'skipped', start: -1, reason: 'not a manifest key' }
	const v = await verifyManifest(store, key)
	if (!v.ok) return { status: 'skipped', start: name.start, reason: v.reason }
	if (v.rows.length === 0)
		return { status: 'purged', start: name.start, archivedRows: 0, deletedRows: 0 }
	const newest = Math.max(...v.rows.map((r) => toMs(r.created_at)))
	if (newest >= cutoffMs) {
		return { status: 'skipped', start: name.start, reason: 'chunk is inside the retention period' }
	}
	const ids = v.rows.map((r) => r.id)
	let deleted = 0
	for (let i = 0; i < ids.length; i += DELETE_BATCH) {
		deleted += await db.deleteIds(ids.slice(i, i + DELETE_BATCH))
		if (onBatch) await onBatch()
	}
	return { status: 'purged', start: name.start, archivedRows: ids.length, deletedRows: deleted }
}

/** Manifest keys (with their parsed names), oldest first. */
export async function listManifests(store: ArchiveStore) {
	const all = await store.listWithMetadata(`${PREFIX}manifests/`)
	return all
		.map((o) => ({ key: o.key, name: parseName(o.key) }))
		.filter((o): o is { key: string; name: NonNullable<ReturnType<typeof parseName>> } => !!o.name)
		.sort((a, b) => a.name.start - b.name.start)
}

/** Rows of one session (or all rows in a time window) read back from the bucket. */
export async function readArchive(
	store: ArchiveStore,
	opts: { sessionId?: string; fromMs: number; toMs: number },
): Promise<LogRow[]> {
	const out: LogRow[] = []
	for (const m of await listManifests(store)) {
		if (m.name.minEpoch === 0 && m.name.maxEpoch === 0) continue
		if (m.name.maxEpoch * 1000 + 999 < opts.fromMs || m.name.minEpoch * 1000 > opts.toMs) continue
		const v = await verifyManifest(store, m.key)
		if (!v.ok) throw new Error(`archive ${m.key} failed verification: ${v.reason}`)
		for (const r of v.rows) if (!opts.sessionId || r.session_id === opts.sessionId) out.push(r)
	}
	return out.sort((a, b) => Number(a.id) - Number(b.id))
}
