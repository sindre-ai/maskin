import { z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { stream } from 'hono/streaming'
import { createApiError } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { type HistoryRow, eventLine, readHistoryRows } from '../lib/history-seals'

/**
 * GET /api/events/export: the workspace's history as one file of JSON lines, for an auditor.
 *
 * Owners and admins only. The file is streamed a page at a time, so a workspace with hundreds of
 * thousands of rows is never held in memory. Lines, in order:
 *   1. one header (t "header"): format version, workspace, the dates asked for
 *   2. for each seal in range, its rows (t "event", each with its own hash h) and then the seal
 *      line itself (t "seal"), so a reader can check a range as soon as it has read it
 *   3. rows newer than the last seal (t "event" with no seal after them): not sealed yet
 * scripts/check-history-export.mjs checks the file offline. With dates, whole seals are included,
 * so a range may reach a little past the dates asked for.
 *
 * The export is itself written to history (history_exported).
 */
type Env = {
	Variables: {
		db: Database
		actorId: string
		workspaceRole?: string
	}
}

const PAGE = 2_000
export const HISTORY_EXPORTED_ACTION = 'history_exported'
export const HISTORY_EXPORT_VERSION = 1

const dateParam = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}(T[\d:.]+Z)?$/, 'Use a date like 2026-12-24')
	.optional()

const queryShape = z.object({ from: dateParam, to: dateParam })

type SealRow = {
	id: string
	from_event_id: string
	to_event_id: string
	row_count: number
	first_created_at: string
	last_created_at: string
	prev_seal_hash: string
	seal_hash: string
}

const app = new Hono<Env>()

app.get('/export', async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId)
		return c.json(createApiError('BAD_REQUEST', 'X-Workspace-Id header required'), 400)
	const role = c.get('workspaceRole')
	if (role !== 'owner' && role !== 'admin') {
		return c.json(createApiError('FORBIDDEN', 'Only owners and admins can export history'), 403)
	}
	const parsed = queryShape.safeParse({
		from: c.req.query('from'),
		to: c.req.query('to'),
	})
	if (!parsed.success) {
		return c.json(
			createApiError('BAD_REQUEST', parsed.error.issues[0]?.message ?? 'Bad dates'),
			400,
		)
	}
	// A bare date is the whole day: from is its start, to is the start of the next day.
	const fromAt = parsed.data.from ? new Date(parsed.data.from) : null
	const toRaw = parsed.data.to ? new Date(parsed.data.to) : null
	const toAt =
		toRaw && !parsed.data.to?.includes('T') ? new Date(toRaw.getTime() + 86_400_000) : toRaw
	if ((fromAt && Number.isNaN(fromAt.getTime())) || (toAt && Number.isNaN(toAt.getTime()))) {
		return c.json(createApiError('BAD_REQUEST', 'Use a date like 2026-12-24'), 400)
	}

	// Whole seals that touch the dates, oldest first.
	const seals = (await db.execute(sql`
		SELECT id::text AS id, from_event_id::text AS from_event_id, to_event_id::text AS to_event_id,
			row_count, prev_seal_hash, seal_hash,
			to_char(first_created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS first_created_at,
			to_char(last_created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_created_at
		FROM event_seals
		WHERE workspace_id = ${workspaceId}::uuid
			${fromAt ? sql`AND last_created_at >= ${fromAt.toISOString()}::timestamptz` : sql``}
			${toAt ? sql`AND first_created_at < ${toAt.toISOString()}::timestamptz` : sql``}
		ORDER BY event_seals.from_event_id
	`)) as unknown as SealRow[]

	// Rows after the newest seal of the workspace are not sealed yet; those inside the dates follow
	// the last seal in the file.
	const [newest] = (await db.execute(sql`
		SELECT coalesce(max(to_event_id), 0)::text AS to_event_id FROM event_seals
		WHERE workspace_id = ${workspaceId}::uuid
	`)) as unknown as Array<{ to_event_id: string }>
	const sealedUpTo = Number(newest?.to_event_id ?? 0)
	const wantsUnsealed = !toAt || toAt.getTime() > Date.now() - 10 * 60 * 1000

	// The export is itself history.
	await recordEvent(db, {
		workspaceId,
		actorId: c.get('actorId'),
		action: HISTORY_EXPORTED_ACTION,
		entityType: 'workspace',
		entityId: workspaceId,
		data: {
			from: parsed.data.from ?? null,
			to: parsed.data.to ?? null,
			seals: seals.length,
			format_version: HISTORY_EXPORT_VERSION,
		},
	})

	c.header('Content-Type', 'application/x-ndjson; charset=utf-8')
	c.header(
		'Content-Disposition',
		`attachment; filename="history-${workspaceId}-${new Date().toISOString().slice(0, 10)}.jsonl"`,
	)
	return stream(c, async (out) => {
		const write = (line: string) => out.write(`${line}\n`)
		await write(
			JSON.stringify({
				t: 'header',
				version: HISTORY_EXPORT_VERSION,
				workspace_id: workspaceId,
				from: parsed.data.from ?? null,
				to: parsed.data.to ?? null,
				exported_at: new Date().toISOString(),
				seal_count: seals.length,
			}),
		)

		for (const seal of seals) {
			let after = Number(seal.from_event_id) - 1
			for (;;) {
				const page = await readHistoryRows(db, workspaceId, {
					fromId: Number(seal.from_event_id),
					afterId: after,
					toId: Number(seal.to_event_id),
					limit: PAGE,
				})
				if (page.length === 0) break
				for (const row of page) await write(eventLine(row))
				after = (page[page.length - 1] as HistoryRow).id
			}
			await write(
				JSON.stringify({
					t: 'seal',
					from_event_id: Number(seal.from_event_id),
					to_event_id: Number(seal.to_event_id),
					row_count: seal.row_count,
					first_created_at: seal.first_created_at,
					last_created_at: seal.last_created_at,
					prev_seal_hash: seal.prev_seal_hash,
					seal_hash: seal.seal_hash,
				}),
			)
		}

		if (wantsUnsealed) {
			let after = sealedUpTo
			for (;;) {
				const page = await readHistoryRows(db, workspaceId, {
					fromId: sealedUpTo + 1,
					afterId: after,
					limit: PAGE,
				})
				if (page.length === 0) break
				for (const row of page) {
					const at = Date.parse(row.created_at)
					if (fromAt && at < fromAt.getTime()) continue
					if (toAt && at >= toAt.getTime()) continue
					await write(eventLine(row))
				}
				after = (page[page.length - 1] as HistoryRow).id
			}
		}
	})
})

export default app
