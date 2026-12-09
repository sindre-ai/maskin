/**
 * Moves old session_logs rows to the bucket, proves the copy, then (only on request) deletes them.
 * Built to dist/archive-session-logs.js and run inside the production app container, so the
 * database and bucket keys come from the container's own environment and never leave it.
 *
 *   node dist/archive-session-logs.js plan
 *       Reads only. Prints the cutoff, how many id windows are older, how many are archived.
 *   node dist/archive-session-logs.js archive [--max-windows=200]
 *       Copies windows older than the retention period to the bucket and verifies each one.
 *       Deletes nothing.
 *   node dist/archive-session-logs.js purge --confirm=delete-archived-session-logs [--max-windows=200]
 *       Deletes rows only from windows that have a verified archive, re-checked just before.
 *   node dist/archive-session-logs.js verify [--sample=20]
 *       Reads archived windows back from the bucket and checks them against their manifests.
 *   node dist/archive-session-logs.js restore --session=<uuid> [--to-db]
 *       Prints a session's archived log lines (NDJSON) or puts them back in session_logs.
 *
 * Env: DATABASE_URL_DIRECT (or DATABASE_URL), S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY,
 * S3_REGION. Optional: SESSION_LOG_RETAIN_DAYS (default 7).
 */
import { S3StorageProvider } from '@maskin/storage'
import postgres from 'postgres'
import {
	type ArchiveDb,
	type LogRow,
	WINDOW_IDS,
	archiveWindow,
	listManifests,
	purgeManifest,
	readArchive,
	verifyManifest,
	windowStart,
} from '../lib/session-log-archive'

const [mode = 'plan', ...rest] = process.argv.slice(2)
const flag = (name: string) =>
	rest.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ??
	(rest.includes(`--${name}`) ? 'true' : undefined)

const RETAIN_DAYS = Number(process.env.SESSION_LOG_RETAIN_DAYS ?? 7)
if (!(RETAIN_DAYS >= 1)) throw new Error('SESSION_LOG_RETAIN_DAYS must be at least 1')
const cutoffMs = Date.now() - RETAIN_DAYS * 864e5
const maxWindows = Number(flag('max-windows') ?? 200)

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL_DIRECT or DATABASE_URL is required')
for (const k of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY']) {
	if (!process.env[k]) throw new Error(`${k} is required`)
}
const sql = postgres(url, {
	max: 1,
	prepare: false,
	onnotice: () => {},
	connection: { statement_timeout: 120_000 },
})
const store = new S3StorageProvider({
	endpoint: process.env.S3_ENDPOINT as string,
	bucket: process.env.S3_BUCKET as string,
	accessKeyId: process.env.S3_ACCESS_KEY as string,
	secretAccessKey: process.env.S3_SECRET_KEY as string,
	region: process.env.S3_REGION ?? 'us-east-1',
})

// Note: in the queries below the output column is aliased "id" (text). A bare ORDER BY id would
// sort by that text alias, which cannot use the primary key index and sorts the whole table.
// ORDER BY session_logs.id names the real bigint column.
const db: ArchiveDb = {
	async readWindow(start, end) {
		return await sql<LogRow[]>`
			SELECT id::text AS id, session_id::text AS session_id, stream, content,
				to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
			FROM session_logs WHERE id >= ${start} AND id < ${end} ORDER BY session_logs.id`
	},
	async deleteIds(ids) {
		const r = await sql`DELETE FROM session_logs WHERE id = ANY(${sql.array(ids, 1016)})`
		return r.count
	},
}

/** First id whose created_at is at or after the cutoff (binary search on the primary key). */
async function boundaryId(): Promise<{ minId: number; maxId: number; boundary: number }> {
	const [r] = await sql<{ min: string | null; max: string | null }[]>`
		SELECT min(id)::text AS min, max(id)::text AS max FROM session_logs`
	if (!r?.min || !r.max) return { minId: 0, maxId: 0, boundary: 0 }
	let lo = Number(r.min)
	let hi = Number(r.max) + 1
	const cutoff = new Date(cutoffMs)
	while (lo < hi) {
		const mid = Math.floor((lo + hi) / 2)
		const [row] = await sql<{ id: string; old: boolean }[]>`
			SELECT id::text AS id, created_at < ${cutoff} AS old
			FROM session_logs WHERE id >= ${mid} ORDER BY session_logs.id LIMIT 1`
		if (!row) hi = mid
		else if (row.old) lo = Number(row.id) + 1
		else hi = mid
	}
	return { minId: Number(r.min), maxId: Number(r.max), boundary: lo }
}

const log = (o: unknown) => console.log(JSON.stringify(o))

async function main() {
	await store.ensureBucket()
	const manifests = await listManifests(store)
	const done = new Set(manifests.map((m) => m.name.start))

	if (mode === 'plan' || mode === 'archive') {
		const { minId, maxId, boundary } = await boundaryId()
		// Only whole windows that end at or before the boundary are candidates.
		const lastStart = windowStart(boundary) - WINDOW_IDS
		const todo: number[] = []
		for (let s = windowStart(minId); s <= lastStart; s += WINDOW_IDS) if (!done.has(s)) todo.push(s)
		const [size] = await sql<{ table_size: string }[]>`
			SELECT pg_size_pretty(pg_total_relation_size('session_logs')) AS table_size`
		if (mode === 'plan') {
			log({
				mode,
				retainDays: RETAIN_DAYS,
				cutoff: new Date(cutoffMs).toISOString(),
				minId,
				maxId,
				boundaryId: boundary,
				windowIds: WINDOW_IDS,
				archivedWindows: manifests.length,
				windowsToArchive: todo.length,
				tableSize: size?.table_size,
			})
			return
		}
		let archived = 0
		let rows = 0
		let gz = 0
		const problems: unknown[] = []
		for (const s of todo.slice(0, maxWindows)) {
			const r = await archiveWindow(db, store, s, cutoffMs)
			if (r.status === 'archived') {
				archived++
				rows += r.rows
				gz += r.gzBytes
			} else if (r.status === 'mismatch' || r.status === 'too-new') problems.push(r)
		}
		log({
			mode,
			windowsDone: archived,
			rows,
			gzBytes: gz,
			remaining: todo.length - archived,
			problems,
		})
		process.exitCode = problems.length ? 1 : 0
		return
	}

	if (mode === 'purge') {
		if (flag('confirm') !== 'delete-archived-session-logs') {
			throw new Error('purge needs --confirm=delete-archived-session-logs')
		}
		let purged = 0
		let deleted = 0
		const skipped: unknown[] = []
		for (const m of manifests.slice(0, maxWindows)) {
			const r = await purgeManifest(
				db,
				store,
				m.key,
				cutoffMs,
				() => new Promise((r) => setTimeout(r, 50)),
			)
			if (r.status === 'purged') {
				purged++
				deleted += r.deletedRows
			} else skipped.push(r)
		}
		log({ mode, windowsPurged: purged, rowsDeleted: deleted, skipped })
		process.exitCode = skipped.length ? 1 : 0
		return
	}

	if (mode === 'verify') {
		const sample = Number(flag('sample') ?? 20)
		const pick =
			manifests.length <= sample
				? manifests
				: [...manifests].sort(() => Math.random() - 0.5).slice(0, sample)
		let rows = 0
		const bad: unknown[] = []
		for (const m of pick) {
			const v = await verifyManifest(store, m.key)
			if (v.ok) rows += v.rows.length
			else bad.push({ key: m.key, reason: v.reason })
		}
		log({ mode, manifests: manifests.length, checked: pick.length, rowsRead: rows, bad })
		process.exitCode = bad.length ? 1 : 0
		return
	}

	if (mode === 'restore') {
		const sessionId = flag('session')
		if (!sessionId) throw new Error('restore needs --session=<uuid>')
		const [s] = await sql<
			{ created_at: Date }[]
		>`SELECT created_at FROM sessions WHERE id = ${sessionId}`
		if (!s) throw new Error(`no session ${sessionId}`)
		const from = s.created_at.getTime() - 60_000
		const to = from + Number(flag('hours') ?? 48) * 3600_000
		const rows = await readArchive(store, { sessionId, fromMs: from, toMs: to })
		if (flag('to-db')) {
			let n = 0
			for (let i = 0; i < rows.length; i += 500) {
				const part = rows.slice(i, i + 500)
				const r = await sql`
					INSERT INTO session_logs (id, session_id, stream, content, created_at)
					SELECT id, session_id, stream, content, created_at::timestamptz FROM unnest(${sql.array(
						part.map((x) => x.id),
						20,
					)}, ${sql.array(
						part.map((x) => x.session_id),
						2950,
					)},
						${sql.array(
							part.map((x) => x.stream),
							25,
						)}, ${sql.array(
							part.map((x) => x.content),
							25,
						)},
						${sql.array(
							part.map((x) => x.created_at),
							25,
						)}) AS t(id, session_id, stream, content, created_at)
					ON CONFLICT (id) DO NOTHING`
				n += r.count
			}
			log({ mode, sessionId, found: rows.length, inserted: n })
		} else {
			for (const r of rows)
				console.log(JSON.stringify([r.id, r.session_id, r.stream, r.content, r.created_at]))
		}
		return
	}

	throw new Error(`unknown mode ${mode}: use plan, archive, purge, verify or restore`)
}

main()
	.catch((err) => {
		console.error(err)
		process.exitCode = 2
	})
	.finally(() => sql.end())
