import { createHash } from 'node:crypto'
import type { Database } from '@maskin/db'
import { OBJECT_EMBEDDING_DIMENSIONS, objects } from '@maskin/db/schema'
import { eq, sql } from 'drizzle-orm'
import { readFallbackConfig } from './llm-routing'
import { logger } from './logger'

/**
 * Meaning copies (embeddings) of items, for search by meaning.
 *
 * Three names other code is meant to find:
 *   - table object_embeddings (Drizzle: objectEmbeddings in @maskin/db/schema)
 *   - embedQueryText(): the text of a search or an item, as a vector
 *   - isMeaningCopyEnabled(): the one on/off check
 *
 * Off unless the setting MASKIN_MEANING_COPIES is "true" or "1", the pgvector extension is
 * installed and the table exists. Without them nothing here touches the database or the model.
 */

/**
 * PROVISIONAL. The model is picked on the CTO's 10-item dev set, which did not exist when this was
 * written. Every candidate but all-MiniLM-L6-v2 (384) and pplx-embed-v1-0.6b (unknown) is 768
 * numbers, which is what OBJECT_EMBEDDING_DIMENSIONS and migration 0205 fix. A model with another
 * size needs a new migration before it can be used.
 */
export const EMBEDDING_MODEL = 'thenlper/gte-base'

/** Title plus this many characters of the body (about 500 tokens). */
export const EMBEDDING_BODY_CHARS = 2000

/** Price used for the cost stop when a response reports no cost: $0.005 per million tokens. */
const FALLBACK_USD_PER_TOKEN = 0.005 / 1_000_000

const DEFAULT_TIMEOUT_MS = 10_000
const MAX_FAILS_IN_A_ROW = 20

export function isMeaningCopySettingOn(env: NodeJS.ProcessEnv = process.env): boolean {
	return ['true', '1'].includes(env.MASKIN_MEANING_COPIES?.trim().toLowerCase() ?? '')
}

/** The text that is copied: the title, then the start of the body. */
export function buildEmbeddingText(title: string | null, content: string | null): string {
	const head = (title ?? '').trim()
	const body = (content ?? '').trim().slice(0, EMBEDDING_BODY_CHARS)
	return body ? `${head}\n\n${body}` : head
}

export function hashEmbeddingText(text: string): string {
	return createHash('sha256').update(text).digest('hex')
}

const READY_CACHE_MS = 60_000
let readyCache: { at: number; value: boolean } | undefined

/** Test hook: forget the cached extension check. */
export function resetMeaningCopyReadyCache(): void {
	readyCache = undefined
}

async function tableAndExtensionReady(db: Database): Promise<boolean> {
	const now = Date.now()
	if (readyCache && now - readyCache.at < READY_CACHE_MS) return readyCache.value
	let value = false
	try {
		const rows = await db.execute<{ ready: boolean }>(
			sql`SELECT (EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector')
				AND to_regclass('object_embeddings') IS NOT NULL) AS ready`,
		)
		value = Boolean((rows as unknown as Array<{ ready: boolean }>)[0]?.ready)
	} catch (err) {
		logger.warn('object-embeddings: readiness check failed', { error: String(err) })
	}
	readyCache = { at: now, value }
	return value
}

/** The one on/off check: setting on, extension installed, table there. Never throws. */
export async function isMeaningCopyEnabled(
	db: Database,
	env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
	if (!isMeaningCopySettingOn(env)) return false
	return tableAndExtensionReady(db)
}

export type EmbedResult = { vector: number[]; tokens: number; costUsd: number }

/**
 * Calls the OpenRouter embeddings endpoint with zero data retention required. Returns null when
 * there is no key, zero retention is not switched on, the call fails or times out, or the vector
 * has the wrong size. Never throws, so a caller can always fall back to word search.
 */
export async function embedText(
	text: string,
	opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<EmbedResult | null> {
	const fallback = readFallbackConfig(opts.env ?? process.env)
	if (!fallback.apiKey) return null
	// Item text goes to an outside model. Without zero retention nothing is sent.
	if (!fallback.zdr) return null
	if (!text.trim()) return null
	const baseUrl = fallback.baseUrl ?? 'https://openrouter.ai/api'
	try {
		const response = await (opts.fetchImpl ?? fetch)(`${baseUrl}/v1/embeddings`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${fallback.apiKey}`,
			},
			body: JSON.stringify({
				model: EMBEDDING_MODEL,
				input: text,
				encoding_format: 'float',
				provider: { zdr: true },
			}),
			signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
		})
		if (!response.ok) {
			logger.warn('object-embeddings: embeddings call failed', { status: response.status })
			return null
		}
		const data = (await response.json()) as {
			data?: Array<{ embedding?: number[] }>
			usage?: { prompt_tokens?: number; total_tokens?: number; cost?: number }
		}
		const vector = data.data?.[0]?.embedding
		if (!Array.isArray(vector) || vector.length !== OBJECT_EMBEDDING_DIMENSIONS) {
			logger.warn('object-embeddings: unexpected vector size', { size: vector?.length })
			return null
		}
		const tokens = data.usage?.prompt_tokens ?? data.usage?.total_tokens ?? 0
		const costUsd =
			typeof data.usage?.cost === 'number' ? data.usage.cost : tokens * FALLBACK_USD_PER_TOKEN
		return { vector, tokens, costUsd }
	} catch (err) {
		logger.warn('object-embeddings: embeddings call errored', { error: String(err) })
		return null
	}
}

/** The text of a search, as a vector. Null on any failure: the caller keeps the word result. */
export async function embedQueryText(
	text: string,
	opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<number[] | null> {
	return (await embedText(text, opts))?.vector ?? null
}

export function toVectorLiteral(vector: number[]): string {
	return `[${vector.join(',')}]`
}

export type RefreshOutcome = 'skipped' | 'unchanged' | 'updated' | 'failed'

/**
 * Makes the copy of one item when its text changed since the last copy. Never throws. If the
 * model call fails the old copy stays; the catch-up picks the item up later.
 */
export async function refreshObjectEmbedding(
	db: Database,
	objectId: string,
	opts: { env?: NodeJS.ProcessEnv; embed?: typeof embedText } = {},
): Promise<RefreshOutcome> {
	try {
		if (!(await isMeaningCopyEnabled(db, opts.env))) return 'skipped'
		const [row] = await db
			.select({
				id: objects.id,
				workspaceId: objects.workspaceId,
				title: objects.title,
				content: objects.content,
			})
			.from(objects)
			.where(eq(objects.id, objectId))
			.limit(1)
		if (!row) return 'skipped'
		const text = buildEmbeddingText(row.title, row.content)
		if (!text) return 'skipped'
		const textHash = hashEmbeddingText(text)
		const existing = await db.execute<{ text_hash: string; model: string }>(
			sql`SELECT text_hash, model FROM object_embeddings WHERE object_id = ${objectId}`,
		)
		const current = (existing as unknown as Array<{ text_hash: string; model: string }>)[0]
		if (current && current.text_hash === textHash && current.model === EMBEDDING_MODEL) {
			return 'unchanged'
		}
		const result = await (opts.embed ?? embedText)(text, { env: opts.env })
		if (!result) return 'failed'
		await db.execute(sql`
			INSERT INTO object_embeddings (object_id, workspace_id, embedding, model, text_hash, updated_at)
			VALUES (${row.id}, ${row.workspaceId}, ${toVectorLiteral(result.vector)}::vector, ${EMBEDDING_MODEL}, ${textHash}, now())
			ON CONFLICT (object_id) DO UPDATE SET
				workspace_id = EXCLUDED.workspace_id,
				embedding = EXCLUDED.embedding,
				model = EXCLUDED.model,
				text_hash = EXCLUDED.text_hash,
				updated_at = now()
		`)
		return 'updated'
	} catch (err) {
		logger.warn('object-embeddings: refresh failed', { objectId, error: String(err) })
		return 'failed'
	}
}

/**
 * Called after an item is created or edited. Not awaited by the caller: it never blocks or fails
 * the save, and does nothing at all when meaning copies are off.
 */
export function scheduleObjectEmbedding(db: Database, objectId: string): void {
	if (!isMeaningCopySettingOn()) return
	void refreshObjectEmbedding(db, objectId)
}

export interface CatchUpOptions {
	/** Stops by itself when the running cost passes this. */
	maxCostUsd?: number
	batchSize?: number
	/** Pause between model calls, so the run stays under the host's rate limit. */
	delayMs?: number
	/** Stop after this many items (for a trial run). */
	limit?: number
	env?: NodeJS.ProcessEnv
	embed?: typeof embedText
	sleep?: (ms: number) => Promise<void>
}

export interface CatchUpResult {
	scanned: number
	updated: number
	failed: number
	costUsd: number
	stoppedBy: 'done' | 'cost' | 'limit' | 'off' | 'failing'
}

/**
 * Makes copies for items that have none or whose text changed. Restartable: it reads what is
 * missing or stale each time, so a rerun picks up where the last one stopped. Archived items
 * are included (they stay searchable); only items with no title and no body text are skipped.
 */
export async function runEmbeddingCatchUp(
	db: Database,
	opts: CatchUpOptions = {},
): Promise<CatchUpResult> {
	const maxCostUsd = opts.maxCostUsd ?? 10
	const batchSize = opts.batchSize ?? 50
	const delayMs = opts.delayMs ?? 100
	const embed = opts.embed ?? embedText
	const wait = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
	const result: CatchUpResult = { scanned: 0, updated: 0, failed: 0, costUsd: 0, stoppedBy: 'done' }
	if (!(await isMeaningCopyEnabled(db, opts.env))) return { ...result, stoppedBy: 'off' }

	// Keyset by object id so items whose call failed this run do not loop forever.
	let after = '00000000-0000-0000-0000-000000000000'
	let failedInARow = 0
	for (;;) {
		const batch = (await db.execute<{
			id: string
			workspace_id: string
			title: string | null
			content: string | null
			text_hash: string | null
			model: string | null
		}>(sql`
			SELECT o.id, o.workspace_id, o.title, o.content, e.text_hash, e.model
			FROM objects o
			LEFT JOIN object_embeddings e ON e.object_id = o.id
			WHERE o.id > ${after}::uuid
			ORDER BY o.id
			LIMIT ${batchSize}
		`)) as unknown as Array<{
			id: string
			workspace_id: string
			title: string | null
			content: string | null
			text_hash: string | null
			model: string | null
		}>
		if (batch.length === 0) return result
		for (const row of batch) {
			after = row.id
			const text = buildEmbeddingText(row.title, row.content)
			if (!text) continue
			const textHash = hashEmbeddingText(text)
			if (row.text_hash === textHash && row.model === EMBEDDING_MODEL) continue
			if (opts.limit !== undefined && result.scanned >= opts.limit) {
				return { ...result, stoppedBy: 'limit' }
			}
			if (result.costUsd >= maxCostUsd) return { ...result, stoppedBy: 'cost' }
			result.scanned++
			const embedded = await embed(text, { env: opts.env })
			if (!embedded) {
				result.failed++
				// The model route is down or not allowed: stop instead of asking 75,000 times.
				if (++failedInARow >= MAX_FAILS_IN_A_ROW) return { ...result, stoppedBy: 'failing' }
				continue
			}
			failedInARow = 0
			result.costUsd += embedded.costUsd
			await db.execute(sql`
				INSERT INTO object_embeddings (object_id, workspace_id, embedding, model, text_hash, updated_at)
				VALUES (${row.id}, ${row.workspace_id}, ${toVectorLiteral(embedded.vector)}::vector, ${EMBEDDING_MODEL}, ${textHash}, now())
				ON CONFLICT (object_id) DO UPDATE SET
					workspace_id = EXCLUDED.workspace_id,
					embedding = EXCLUDED.embedding,
					model = EXCLUDED.model,
					text_hash = EXCLUDED.text_hash,
					updated_at = now()
			`)
			result.updated++
			if (delayMs > 0) await wait(delayMs)
		}
	}
}
