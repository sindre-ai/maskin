import { createHash } from 'node:crypto'
import type { Database } from '@maskin/db'
import { sql } from 'drizzle-orm'

/**
 * The one definition of how a history row is written to a file and hashed. The seal job and the
 * export route both use it, so the file and the seals cannot drift. scripts/check-history-export.mjs
 * is a dependency-free copy of rowBody, rowHash and sealHash, and a test runs the two against each
 * other.
 *
 * A row is hashed as its body, a JSON string with these fields in this order. The hash goes next to
 * the row in the file as `h`. A seal hashes the previous seal's hash and the row hashes of its
 * range in id order, so editing a row breaks its own `h` (the script names that row) and, if the
 * editor also fixed `h`, breaks the seal over the range.
 */
export interface HistoryRow {
	id: number
	workspace_id: string
	actor_id: string
	action: string
	entity_type: string
	entity_id: string
	data: unknown
	/** UTC, microseconds, as the database holds it. */
	created_at: string
}

export function rowBody(row: HistoryRow): string {
	return JSON.stringify({
		id: row.id,
		workspace_id: row.workspace_id,
		actor_id: row.actor_id,
		action: row.action,
		entity_type: row.entity_type,
		entity_id: row.entity_id,
		data: row.data ?? null,
		created_at: row.created_at,
	})
}

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

export const rowHash = (row: HistoryRow) => sha256(rowBody(row))

/** The hash of a seal: the previous seal's hash (empty for the first) and each row hash, newline separated. */
export function sealHash(prevSealHash: string, rowHashes: Iterable<string>): string {
	const h = createHash('sha256')
	h.update(prevSealHash)
	for (const rh of rowHashes) h.update(`\n${rh}`)
	return h.digest('hex')
}

/** One row as a line of the export file. */
export function eventLine(row: HistoryRow): string {
	return JSON.stringify({ t: 'event', ...JSON.parse(rowBody(row)), h: rowHash(row) })
}

type RawRow = {
	id: string
	workspace_id: string
	actor_id: string
	action: string
	entity_type: string
	entity_id: string
	data_text: string | null
	created_at: string
}

/**
 * History rows of one workspace with id in [fromId, toId], after `afterId`, in id order. Ids are
 * read as text and times as UTC text with microseconds, so nothing is rounded by a JavaScript number
 * or date. Uses events_ws_id_idx.
 */
export async function readHistoryRows(
	db: Pick<Database, 'execute'>,
	workspaceId: string,
	range: { fromId: number; toId?: number; afterId?: number; limit: number },
): Promise<HistoryRow[]> {
	const rows = (await db.execute(sql`
		SELECT id::text AS id, workspace_id::text AS workspace_id, actor_id::text AS actor_id,
			action, entity_type, entity_id::text AS entity_id, data::text AS data_text,
			to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
		FROM events
		WHERE workspace_id = ${workspaceId}::uuid
			AND id >= ${range.afterId !== undefined ? range.afterId + 1 : range.fromId}
			${range.toId !== undefined ? sql`AND id <= ${range.toId}` : sql``}
		ORDER BY events.id
		LIMIT ${range.limit}
	`)) as unknown as RawRow[]
	return rows.map((r) => ({
		id: Number(r.id),
		workspace_id: r.workspace_id,
		actor_id: r.actor_id,
		action: r.action,
		entity_type: r.entity_type,
		entity_id: r.entity_id,
		data: r.data_text === null ? null : JSON.parse(r.data_text),
		created_at: r.created_at,
	}))
}
