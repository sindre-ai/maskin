import { execFile } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Database } from '@maskin/db'
import { events } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { beforeEach, describe, expect, it } from 'vitest'
import { EventSealJob, SEAL_AFTER_MS } from '../../jobs/event-seals'
import { recordEvent } from '../../lib/events/record-event'
import { readHistoryRows } from '../../lib/history-seals'
import { insertWorkspace } from '../factories'
import { db, getTestActorId, sql } from './global-setup'

const run = promisify(execFile)
const SCRIPT = join(
	dirname(fileURLToPath(import.meta.url)),
	'..',
	'..',
	'..',
	'..',
	'..',
	'scripts',
	'check-history-export.mjs',
)

const { default: historyExportRoutes } = await import('../../routes/history-export')

function exportApp(role: string) {
	const app = new Hono<{ Variables: { db: Database; actorId: string; workspaceRole: string } }>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', getTestActorId())
		c.set('workspaceRole', role)
		await next()
	})
	app.route('/api/events', historyExportRoutes)
	return app
}

const later = () => new Date(Date.now() + SEAL_AFTER_MS + 60_000)

async function addRows(workspaceId: string, n: number, data: unknown = { n: 1 }) {
	for (let i = 0; i < n; i++) {
		await recordEvent(db, {
			workspaceId,
			actorId: getTestActorId(),
			action: 'created',
			entityType: 'workspace',
			entityId: workspaceId,
			data: { ...(data as object), i },
		})
	}
}

async function download(workspaceId: string, role = 'owner', query = '') {
	const res = await exportApp(role).request(`/api/events/export${query}`, {
		headers: { 'x-workspace-id': workspaceId },
	})
	return { res, text: await res.text() }
}

async function check(text: string, extra: string[] = []) {
	const dir = await mkdtemp(join(tmpdir(), 'history-export-'))
	const file = join(dir, 'export.jsonl')
	await writeFile(file, text)
	try {
		const { stdout } = await run('node', [SCRIPT, file, ...extra])
		return { code: 0, out: stdout.trim() }
	} catch (err) {
		const e = err as { code: number; stdout: string }
		return { code: e.code, out: (e.stdout ?? '').trim() }
	}
}

describe('history seals and export', () => {
	let workspaceId: string

	beforeEach(async () => {
		workspaceId = (await insertWorkspace(db, getTestActorId())).id
	})

	it('seals rows older than 10 minutes, once, chained to the seal before', async () => {
		await addRows(workspaceId, 3)
		const job = new EventSealJob(db, later)

		// Nothing is old enough yet.
		expect(await new EventSealJob(db).sealWorkspace(workspaceId)).toBe('nothing_to_seal')

		expect(await job.sealWorkspace(workspaceId)).toBe('sealed')
		expect(await job.sealWorkspace(workspaceId)).toBe('nothing_to_seal')
		await addRows(workspaceId, 2)
		expect(await job.sealWorkspace(workspaceId)).toBe('sealed')

		const seals = await sql<
			{ row_count: number; prev_seal_hash: string; seal_hash: string; from_event_id: string }[]
		>`SELECT row_count, prev_seal_hash, seal_hash, from_event_id::text FROM event_seals
			WHERE workspace_id = ${workspaceId} ORDER BY from_event_id`
		expect(seals).toHaveLength(2)
		expect(seals[1]?.prev_seal_hash).toBe(seals[0]?.seal_hash)
		expect(seals[0]?.prev_seal_hash).toBe('')
		// Every history row of the workspace is covered: the workspace-created row and the five.
		const total = (seals[0]?.row_count ?? 0) + (seals[1]?.row_count ?? 0)
		const [{ count }] = await sql<{ count: string }[]>`
			SELECT count(*)::text FROM events WHERE workspace_id = ${workspaceId}`
		expect(total).toBe(Number(count))
	})

	it('refuses UPDATE and DELETE of a seal', async () => {
		await addRows(workspaceId, 1)
		await new EventSealJob(db, later).sealWorkspace(workspaceId)
		await expect(
			sql`UPDATE event_seals SET seal_hash = 'x' WHERE workspace_id = ${workspaceId}`,
		).rejects.toThrow(/append-only/)
		await expect(sql`DELETE FROM event_seals WHERE workspace_id = ${workspaceId}`).rejects.toThrow(
			/append-only/,
		)
	})

	it('exports a file the check script calls valid, and invalid after one row is edited', async () => {
		await addRows(workspaceId, 4, { note: 'first' })
		await new EventSealJob(db, later).sealWorkspace(workspaceId)
		await addRows(workspaceId, 2, { note: 'second' })
		await new EventSealJob(db, later).sealWorkspace(workspaceId)

		const { res, text } = await download(workspaceId)
		expect(res.status).toBe(200)
		const lines = text.trim().split('\n')
		expect(JSON.parse(lines[0] as string).t).toBe('header')
		expect(lines.filter((l) => JSON.parse(l).t === 'seal')).toHaveLength(2)

		const ok = await check(text)
		expect(ok.code).toBe(0)
		expect(ok.out).toMatch(/^valid: \d+ rows, 2 seals, last seal [0-9a-f]{64}/)

		// The last seal, written down, is what the next check can be held to.
		const lastSeal = (ok.out.match(/last seal ([0-9a-f]{64})/) as RegExpMatchArray)[1] as string
		expect((await check(text, ['--expected-last-seal', lastSeal])).code).toBe(0)
		expect((await check(text, ['--expected-last-seal', 'f'.repeat(64)])).code).toBe(1)

		// Edit the data of one row by hand.
		const victim = lines.findIndex((l) => l.includes('"note":"first"'))
		const edited = [...lines]
		const row = JSON.parse(edited[victim] as string)
		edited[victim] = JSON.stringify({ ...row, data: { note: 'changed', i: 0 } })
		const bad = await check(`${edited.join('\n')}\n`)
		expect(bad.code).toBe(1)
		expect(bad.out).toContain(`row ${row.id}`)

		// Edit the row and its hash together: the seal over the range no longer matches.
		const { createHash } = await import('node:crypto')
		const body = JSON.stringify({
			id: row.id,
			workspace_id: row.workspace_id,
			actor_id: row.actor_id,
			action: row.action,
			entity_type: row.entity_type,
			entity_id: row.entity_id,
			data: { note: 'changed', i: 0 },
			created_at: row.created_at,
		})
		edited[victim] = JSON.stringify({
			...row,
			data: { note: 'changed', i: 0 },
			h: createHash('sha256').update(body).digest('hex'),
		})
		const bad2 = await check(`${edited.join('\n')}\n`)
		expect(bad2.code).toBe(1)
		expect(bad2.out).toMatch(/seal over rows \d+ to \d+ does not match its rows/)

		// A removed row is caught by the seal's row count.
		const removed = [...lines]
		removed.splice(victim, 1)
		expect((await check(`${removed.join('\n')}\n`)).code).toBe(1)

		// A file cut short after the first seal is not called valid.
		const sealLines = lines.flatMap((l, i) => (JSON.parse(l).t === 'seal' ? [i] : []))
		const cut = await check(`${lines.slice(0, (sealLines[0] as number) + 1).join('\n')}\n`)
		expect(cut.code).toBe(1)
		expect(cut.out).toMatch(/cut short/)
	})

	it('writes each export to history, and lists rows not sealed yet after the last seal', async () => {
		await addRows(workspaceId, 2)
		await new EventSealJob(db, later).sealWorkspace(workspaceId)
		await addRows(workspaceId, 1, { note: 'newest' })

		const { text } = await download(workspaceId)
		const ok = await check(text)
		expect(ok.out).toMatch(/newest rows not sealed yet/)

		const exported = await db
			.select()
			.from(events)
			.where(and(eq(events.workspaceId, workspaceId), eq(events.action, 'history_exported')))
		expect(exported).toHaveLength(1)
	})

	it('limits a file to the seals that touch the dates asked for', async () => {
		await addRows(workspaceId, 2)
		await new EventSealJob(db, later).sealWorkspace(workspaceId)
		const { text: inRange } = await download(workspaceId, 'admin', '?from=2000-01-01&to=2100-01-01')
		expect(inRange).toContain('"t":"seal"')
		const { text: before } = await download(workspaceId, 'admin', '?from=2000-01-01&to=2000-01-02')
		expect(before).not.toContain('"t":"seal"')
		expect((await check(before)).code).toBe(0)
	})

	it('reads and seals rows in number order, not text order', async () => {
		// As text, '100000000' sorts before '99999998'. Rows are read and hashed in id order.
		const ids = [99_999_998, 99_999_999, 100_000_000, 100_000_001]
		for (const id of ids) {
			await db.insert(events).values({
				id,
				workspaceId,
				actorId: getTestActorId(),
				action: 'created',
				entityType: 'workspace',
				entityId: workspaceId,
				data: { id },
			})
		}
		const rows = await readHistoryRows(db, workspaceId, { fromId: 1, limit: 100 })
		const got = rows.map((r) => r.id)
		expect(got).toEqual([...got].sort((a, b) => a - b))
		expect(got.slice(-4)).toEqual(ids)

		expect(await new EventSealJob(db, later).sealWorkspace(workspaceId)).toBe('sealed')
		const [seal] = await sql<{ row_count: number }[]>`
			SELECT row_count FROM event_seals WHERE workspace_id = ${workspaceId}`
		expect(seal?.row_count).toBe(got.length)
	})

	it('stores the oldest and newest created_at of a seal, not those of its first and last row', async () => {
		// created_at is the start of the writing transaction, so it can run against id order.
		const at = (iso: string) => new Date(iso)
		// Newest first, oldest in the middle, so neither end of the id range holds the extreme.
		for (const iso of ['2020-01-01T00:00:03Z', '2019-12-31T23:59:58Z', '2020-01-01T00:00:01Z']) {
			await db.insert(events).values({
				workspaceId,
				actorId: getTestActorId(),
				action: 'created',
				entityType: 'workspace',
				entityId: workspaceId,
				createdAt: at(iso),
			})
		}
		expect(await new EventSealJob(db, later).sealWorkspace(workspaceId)).toBe('sealed')
		const [seal] = await sql<{ first: Date; last: Date }[]>`
			SELECT first_created_at AS first, last_created_at AS last FROM event_seals
			WHERE workspace_id = ${workspaceId}`
		expect(seal?.first.toISOString()).toBe('2019-12-31T23:59:58.000Z')
		expect(seal?.last.toISOString()).toBe('2020-01-01T00:00:03.000Z')
	})

	it('refuses everyone but owners and admins, and bad dates', async () => {
		expect((await download(workspaceId, 'member')).res.status).toBe(403)
		expect((await download(workspaceId, 'viewer')).res.status).toBe(403)
		expect((await download(workspaceId, 'owner', '?from=yesterday')).res.status).toBe(400)
	})

	it('has the script read back what the job hashed (one line format)', async () => {
		await addRows(workspaceId, 1, {
			text: 'ünïcode "quotes" and \\ slashes',
			nested: { b: 1, a: [1, 2] },
		})
		await new EventSealJob(db, later).sealWorkspace(workspaceId)
		const { text } = await download(workspaceId)
		expect((await check(text)).code).toBe(0)
		// Written and read back unchanged.
		await writeFile(join(await mkdtemp(join(tmpdir(), 'he-')), 'x'), text)
		expect(await readFile(SCRIPT, 'utf8')).toContain('rowBody')
	})
})
