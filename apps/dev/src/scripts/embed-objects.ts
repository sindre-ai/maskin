/**
 * Catch-up run for meaning copies: makes a copy for every item that has none or whose text changed.
 * Built to dist/embed-objects.js and run inside the production app container, so the database and
 * the OpenRouter key come from the container's own environment and never leave it.
 *
 *   node dist/embed-objects.js [--limit=100] [--max-cost=10] [--delay-ms=100]
 *
 * Restartable (it reads what is missing each time) and stops by itself when the running cost passes
 * --max-cost dollars (default 10). Needs MASKIN_MEANING_COPIES=true, the vector extension and
 * migration 0202; otherwise it does nothing and says so.
 * Env: DATABASE_URL_DIRECT (or DATABASE_URL), MASKIN_FALLBACK_OPENROUTER_KEY, MASKIN_FALLBACK_ZDR.
 */
import { createDb } from '@maskin/db'
import { runEmbeddingCatchUp } from '../lib/object-embeddings'

const flag = (name: string) =>
	process.argv
		.slice(2)
		.find((a) => a.startsWith(`--${name}=`))
		?.slice(name.length + 3)

const num = (name: string, fallback: number | undefined) => {
	const raw = flag(name)
	if (raw === undefined) return fallback
	const n = Number(raw)
	if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a number`)
	return n
}

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL_DIRECT or DATABASE_URL is required')

const db = createDb(url)
const result = await runEmbeddingCatchUp(db, {
	limit: num('limit', undefined),
	maxCostUsd: num('max-cost', 10),
	delayMs: num('delay-ms', 100),
})
console.log(JSON.stringify(result))
process.exit(result.stoppedBy === 'off' || result.stoppedBy === 'failing' ? 1 : 0)
