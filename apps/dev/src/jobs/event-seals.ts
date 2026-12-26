import type { Database } from '@maskin/db'
import { Cron } from 'croner'
import { sql } from 'drizzle-orm'
import { type HistoryRow, readHistoryRows, rowHash, sealHash } from '../lib/history-seals'
import { logger } from '../lib/logger'

/**
 * Seals history every 10 minutes. Per workspace, the rows older than SEAL_AFTER_MS that no seal
 * covers yet become one seal: the id range, the row count, and a hash of the previous seal plus
 * every row in the range in id order (lib/history-seals.ts).
 *
 * Why 10 minutes: the app drops a query after 45 seconds, so no row can commit late into a range
 * that was already sealed. A row is "old enough" by its created_at, and a seal stops at the first
 * row (in id order) that is too new, so a range is always a clean prefix of what is not sealed.
 *
 * Several servers can run this. The seal is one insert keyed on (workspace, first id), so only one
 * lands; the others read it on their next run.
 */
const CRON_EXPRESSION = '*/10 * * * *'
export const SEAL_AFTER_MS = 10 * 60 * 1000
/** Most rows one seal covers, so one run on a large backlog stays short. The rest follow in later runs. */
export const MAX_SEAL_ROWS = 50_000
const PAGE = 2_000

export type SealOutcome = 'sealed' | 'nothing_to_seal' | 'already_sealed' | 'failed'

export interface SealRunResult {
	workspaces: number
	sealed: number
	errors: number
}

export class EventSealJob {
	private job: Cron | null = null
	private running = false

	constructor(
		private db: Database,
		private now: () => Date = () => new Date(),
		private cronExpression: string = CRON_EXPRESSION,
	) {}

	start(): void {
		if (this.job) return
		this.job = new Cron(this.cronExpression, { timezone: 'UTC' }, async () => {
			await this.tick()
		})
	}

	stop(): void {
		if (this.job) {
			this.job.stop()
			this.job = null
		}
	}

	/** Swallowed-error wrapper for the scheduler. */
	async tick(): Promise<void> {
		try {
			await this.run()
		} catch (err) {
			logger.error('History seal run failed', {
				error: err instanceof Error ? err.message : String(err),
			})
		}
	}

	async run(): Promise<SealRunResult> {
		const result: SealRunResult = { workspaces: 0, sealed: 0, errors: 0 }
		if (this.running) return result
		this.running = true
		try {
			const workspaces = (await this.db.execute(
				sql`SELECT id::text AS id FROM workspaces ORDER BY id`,
			)) as unknown as Array<{ id: string }>
			result.workspaces = workspaces.length
			for (const { id } of workspaces) {
				// A busy workspace may have more than one seal's worth waiting.
				for (;;) {
					const outcome = await this.sealWorkspace(id)
					if (outcome === 'sealed') {
						result.sealed++
						continue
					}
					if (outcome === 'failed') result.errors++
					break
				}
			}
			if (result.sealed > 0 || result.errors > 0) logger.info('History seal run', { ...result })
			return result
		} finally {
			this.running = false
		}
	}

	async sealWorkspace(workspaceId: string): Promise<SealOutcome> {
		try {
			const cutoff = this.now().getTime() - SEAL_AFTER_MS
			const [last] = (await this.db.execute(sql`
				SELECT to_event_id::text AS to_event_id, seal_hash
				FROM event_seals
				WHERE workspace_id = ${workspaceId}::uuid
				ORDER BY from_event_id DESC
				LIMIT 1
			`)) as unknown as Array<{ to_event_id: string; seal_hash: string }>
			const afterId = last ? Number(last.to_event_id) : 0
			const prevHash = last?.seal_hash ?? ''

			// Walk the unsealed rows in id order, hashing as we go, and stop at the first one that is
			// too new, at the row cap, or at the end.
			const hashes: string[] = []
			let first: HistoryRow | undefined
			let lastRow: HistoryRow | undefined
			// Oldest and newest created_at in the range. created_at is the start of the writing
			// transaction, so it is not always in id order; the export's date filter needs the true span.
			let oldestAt: string | undefined
			let newestAt: string | undefined
			let cursor = afterId
			let done = false
			while (!done && hashes.length < MAX_SEAL_ROWS) {
				const page = await readHistoryRows(this.db, workspaceId, {
					fromId: afterId + 1,
					afterId: cursor,
					limit: Math.min(PAGE, MAX_SEAL_ROWS - hashes.length),
				})
				if (page.length === 0) break
				for (const row of page) {
					if (Date.parse(row.created_at) >= cutoff) {
						done = true
						break
					}
					first ??= row
					lastRow = row
					if (oldestAt === undefined || row.created_at < oldestAt) oldestAt = row.created_at
					if (newestAt === undefined || row.created_at > newestAt) newestAt = row.created_at
					hashes.push(rowHash(row))
				}
				cursor = (page[page.length - 1] as HistoryRow).id
			}
			if (!first || !lastRow || !oldestAt || !newestAt) return 'nothing_to_seal'

			// The first seal of a workspace starts at its first row; each later one starts right after
			// the one before, so no id between two seals is left out.
			const fromId = last ? afterId + 1 : first.id
			const inserted = (await this.db.execute(sql`
				INSERT INTO event_seals (workspace_id, from_event_id, to_event_id, row_count,
					first_created_at, last_created_at, prev_seal_hash, seal_hash)
				VALUES (${workspaceId}::uuid, ${fromId}, ${lastRow.id}, ${hashes.length},
					${oldestAt}::timestamptz, ${newestAt}::timestamptz,
					${prevHash}, ${sealHash(prevHash, hashes)})
				ON CONFLICT (workspace_id, from_event_id) DO NOTHING
				RETURNING id
			`)) as unknown as Array<{ id: string }>
			return inserted.length > 0 ? 'sealed' : 'already_sealed'
		} catch (err) {
			logger.warn('History seal failed', {
				workspaceId,
				error: err instanceof Error ? err.message : String(err),
			})
			return 'failed'
		}
	}
}
