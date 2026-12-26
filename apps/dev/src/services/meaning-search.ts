import type { Database, Transaction } from '@maskin/db'
import { objectEmbeddings, objects } from '@maskin/db/schema'
import { type SQL, and, eq, inArray, sql } from 'drizzle-orm'
import { logger } from '../lib/logger'
import { embedQueryText, isMeaningCopyEnabled, toVectorLiteral } from '../lib/object-embeddings'
import { fuseRankedIds } from '../lib/rank-fusion'

// The meaning half of agent search (bet "Search finds items by meaning", task 2).
//
// GET /api/objects/search runs its word query unchanged. For a first page it then calls
// `mergeWithMeaning` here: embed the search text, take the nearest 20 items from the
// meaning copies (table object_embeddings, made by task 1), merge the two lists by
// reciprocal rank fusion and return the usual page. Every failure (off, extension
// missing, model error, timeout) returns the word rows untouched. Nothing here throws.

/** Nearest items taken from the meaning table. */
export const MEANING_LEG_LIMIT = 20
/** The whole meaning leg (embed + query) gets this long. ASSUMED in the spec. */
export const MEANING_LEG_TIMEOUT_MS = 1_500

type ObjectRow = typeof objects.$inferSelect

/**
 * The setting that switches the meaning leg of search on. It is separate from
 * MASKIN_MEANING_COPIES (task 1) on purpose: copies must be on to build and catch up the
 * table, while search stays word-only for the 3 days of baseline events. Off unless "true" or "1".
 */
export function isMeaningSearchSettingOn(env: NodeJS.ProcessEnv = process.env): boolean {
	return ['true', '1'].includes(env.MASKIN_MEANING_SEARCH?.trim().toLowerCase() ?? '')
}

export interface MeaningSearchDeps {
	/** Search setting on, copies setting on, extension and table present. */
	isEnabled(db: Database): Promise<boolean>
	/** The search text as one vector, from the same model that made the item copies. Null on failure. */
	embedQueryText(text: string): Promise<number[] | null>
}

export const meaningSearchDeps: MeaningSearchDeps = {
	isEnabled: async (db) => isMeaningSearchSettingOn() && (await isMeaningCopyEnabled(db)),
	embedQueryText: (text) => embedQueryText(text, { timeoutMs: MEANING_LEG_TIMEOUT_MS }),
}

/**
 * The nearest-items query. The workspace filter and every word-leg filter except the
 * text match (type, status, archive, snapshot and the rest) sit in this one statement, next to the distance
 * ordering (cosine, the index's operator class), so an item of another workspace can
 * never rank into the top 20.
 */
export function buildNearestQuery(
	db: Database | Transaction,
	args: { workspaceId: string; vec: number[]; conditions: SQL[] },
) {
	return db
		.select({ id: objects.id })
		.from(objectEmbeddings)
		.innerJoin(objects, eq(objects.id, objectEmbeddings.objectId))
		.where(
			and(
				eq(objectEmbeddings.workspaceId, args.workspaceId),
				eq(objects.workspaceId, args.workspaceId),
				...args.conditions,
			),
		)
		.orderBy(sql`${objectEmbeddings.embedding} <=> ${toVectorLiteral(args.vec)}::vector`)
		.limit(MEANING_LEG_LIMIT)
}

function withTimeout<T>(work: () => Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('meaning search timed out')), ms)
		work().then(
			(value) => {
				clearTimeout(timer)
				resolve(value)
			},
			(err) => {
				clearTimeout(timer)
				reject(err)
			},
		)
	})
}

export interface MergeInput {
	db: Database
	workspaceId: string
	/** The raw search text. */
	q: string
	/** Page size of the word query. */
	limit: number
	/** The meaning leg's WHERE conditions: workspace and filters, never the word text match. */
	meaningConditions: SQL[]
	/** The word leg's rows, in its order. */
	wordRows: ObjectRow[]
	/** Only a first page (no cursor, offset 0) calls the meaning leg. */
	firstPage: boolean
	deps?: MeaningSearchDeps
	timeoutMs?: number
}

export interface MergeResult {
	rows: ObjectRow[]
	/** The meaning leg ran for this search. */
	meaningEnabled: boolean
	/** False only when the leg ran and failed. */
	meaningOk: boolean
	/** Rows in the returned page that the word match did not find. */
	meaningOnlyHits: number
}

export async function mergeWithMeaning(input: MergeInput): Promise<MergeResult> {
	const wordOnly: MergeResult = {
		rows: input.wordRows,
		meaningEnabled: false,
		meaningOk: true,
		meaningOnlyHits: 0,
	}
	if (!input.firstPage) return wordOnly
	const deps = input.deps ?? meaningSearchDeps
	try {
		if (!(await deps.isEnabled(input.db))) return wordOnly
	} catch (err) {
		logger.warn('Meaning search check failed, using word search', { error: String(err) })
		return wordOnly
	}

	try {
		const meaningIds = await withTimeout(async () => {
			const vec = await deps.embedQueryText(input.q)
			if (!vec) throw new Error('no query vector')
			// The HNSW index spans every workspace. Iterative scan keeps reading it until the
			// workspace and word-leg filters have given 20 rows, instead of filtering only the
			// first few dozen global neighbours (pgvector 0.8).
			return input.db.transaction(async (tx) => {
				await tx.execute(sql`select set_config('hnsw.iterative_scan', 'relaxed_order', true)`)
				const rows = await buildNearestQuery(tx, {
					workspaceId: input.workspaceId,
					vec,
					conditions: input.meaningConditions,
				})
				return rows.map((r) => r.id)
			})
		}, input.timeoutMs ?? MEANING_LEG_TIMEOUT_MS)

		const byId = new Map(input.wordRows.map((r) => [r.id, r]))
		const fused = fuseRankedIds(
			input.wordRows.map((r) => r.id),
			meaningIds,
		).slice(0, input.limit)

		const missing = fused.filter((id) => !byId.has(id))
		if (missing.length > 0) {
			const fetched = await input.db
				.select()
				.from(objects)
				.where(and(eq(objects.workspaceId, input.workspaceId), inArray(objects.id, missing)))
			for (const row of fetched) byId.set(row.id, row)
		}
		const rows = fused.flatMap((id) => {
			const row = byId.get(id)
			return row ? [row] : []
		})
		const wordIds = new Set(input.wordRows.map((r) => r.id))
		return {
			rows,
			meaningEnabled: true,
			meaningOk: true,
			meaningOnlyHits: rows.filter((r) => !wordIds.has(r.id)).length,
		}
	} catch (err) {
		// Missing extension or table, model error, timeout: the word result goes back as is.
		logger.warn('Meaning search failed, using word search', { error: String(err) })
		return { ...wordOnly, meaningEnabled: true, meaningOk: false }
	}
}
