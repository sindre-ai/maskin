import type { Database } from '@maskin/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

import {
	EMBEDDING_BODY_CHARS,
	buildEmbeddingText,
	embedQueryText,
	embedText,
	hashEmbeddingText,
	isMeaningCopyEnabled,
	refreshObjectEmbedding,
	resetMeaningCopyReadyCache,
	runEmbeddingCatchUp,
} from '../../lib/object-embeddings'

const ON = {
	MASKIN_MEANING_COPIES: 'true',
	MASKIN_FALLBACK_OPENROUTER_KEY: 'sk-or-test',
	MASKIN_FALLBACK_ZDR: 'true',
} as NodeJS.ProcessEnv

const vec = () => Array.from({ length: 1024 }, () => 0.1)

/** A fake database: execute() answers by the SQL it is given, select() returns one object row. */
function fakeDb(opts: {
	ready?: boolean
	object?: { id: string; workspaceId: string; title: string | null; content: string | null }
	stored?: { text_hash: string; model: string }
	catchUpRows?: Array<Record<string, unknown>>
}) {
	const writes: string[] = []
	let catchUpServed = false
	const db = {
		select: () => ({
			from: () => ({ where: () => ({ limit: async () => (opts.object ? [opts.object] : []) }) }),
		}),
		execute: vi.fn(async (query: { queryChunks?: unknown[] }) => {
			const text = JSON.stringify(query.queryChunks ?? query)
			if (text.includes('pg_extension')) return [{ ready: opts.ready ?? true }]
			if (text.includes('INSERT INTO object_embeddings')) {
				writes.push(text)
				return []
			}
			if (text.includes('FROM object_embeddings WHERE')) return opts.stored ? [opts.stored] : []
			if (text.includes('LEFT JOIN object_embeddings')) {
				if (catchUpServed) return []
				catchUpServed = true
				return opts.catchUpRows ?? []
			}
			return []
		}),
	}
	return { db: db as unknown as Database, writes }
}

const object = { id: 'o1', workspaceId: 'w1', title: 'Refunds', content: 'We decided to refund.' }

beforeEach(() => {
	resetMeaningCopyReadyCache()
})

describe('embedding text', () => {
	it('is the title plus the first 2000 characters of the body', () => {
		const text = buildEmbeddingText('Title', 'x'.repeat(5000))
		expect(text).toBe(`Title\n\n${'x'.repeat(EMBEDDING_BODY_CHARS)}`)
	})
	it('hashes the same text to the same value', () => {
		expect(hashEmbeddingText('a')).toBe(hashEmbeddingText('a'))
		expect(hashEmbeddingText('a')).not.toBe(hashEmbeddingText('b'))
	})
})

describe('isMeaningCopyEnabled', () => {
	it('is off when the setting is off, without asking the database', async () => {
		const { db } = fakeDb({})
		expect(await isMeaningCopyEnabled(db, {} as NodeJS.ProcessEnv)).toBe(false)
		expect(db.execute).not.toHaveBeenCalled()
	})
	it('is off when the extension or table is missing (plain Postgres)', async () => {
		const { db } = fakeDb({ ready: false })
		expect(await isMeaningCopyEnabled(db, ON)).toBe(false)
	})
	it('is on when the setting is on and the extension and table exist', async () => {
		const { db } = fakeDb({ ready: true })
		expect(await isMeaningCopyEnabled(db, ON)).toBe(true)
	})
})

describe('embedText', () => {
	it('sends nothing without zero data retention', async () => {
		const fetchImpl = vi.fn()
		const env = { ...ON, MASKIN_FALLBACK_ZDR: '' } as NodeJS.ProcessEnv
		expect(await embedText('hello', { env, fetchImpl })).toBeNull()
		expect(fetchImpl).not.toHaveBeenCalled()
	})
	it('asks for zero retention and returns the vector and cost', async () => {
		const fetchImpl = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						data: [{ embedding: vec() }],
						usage: { prompt_tokens: 10, cost: 0.001 },
					}),
				),
		)
		const out = await embedText('hello', {
			env: ON,
			fetchImpl: fetchImpl as unknown as typeof fetch,
		})
		expect(out?.vector).toHaveLength(1024)
		expect(out?.costUsd).toBe(0.001)
		const body = JSON.parse(
			(fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
		)
		expect(body.provider).toEqual({ zdr: true })
	})
	it('returns null on an error, a timeout or a wrong vector size', async () => {
		const bad = vi.fn(async () => new Response('no', { status: 500 }))
		const boom = vi.fn(async () => {
			throw new Error('timeout')
		})
		const small = vi.fn(async () => new Response(JSON.stringify({ data: [{ embedding: [1, 2] }] })))
		for (const f of [bad, boom, small]) {
			expect(
				await embedQueryText('hello', { env: ON, fetchImpl: f as unknown as typeof fetch }),
			).toBeNull()
		}
	})
})

describe('refreshObjectEmbedding', () => {
	const embed = vi.fn(async () => ({ vector: vec(), tokens: 5, costUsd: 0 }))
	beforeEach(() => embed.mockClear())

	it('makes the copy once when the item has none', async () => {
		const { db, writes } = fakeDb({ object })
		expect(await refreshObjectEmbedding(db, 'o1', { env: ON, embed })).toBe('updated')
		expect(embed).toHaveBeenCalledTimes(1)
		expect(writes).toHaveLength(1)
	})
	it('re-makes it when the text changed', async () => {
		const { db, writes } = fakeDb({
			object,
			stored: { text_hash: 'old', model: 'perplexity/pplx-embed-v1-0.6b' },
		})
		expect(await refreshObjectEmbedding(db, 'o1', { env: ON, embed })).toBe('updated')
		expect(writes).toHaveLength(1)
	})
	it('does not re-make it when the text hash is unchanged', async () => {
		const hash = hashEmbeddingText(buildEmbeddingText(object.title, object.content))
		const { db, writes } = fakeDb({
			object,
			stored: { text_hash: hash, model: 'perplexity/pplx-embed-v1-0.6b' },
		})
		expect(await refreshObjectEmbedding(db, 'o1', { env: ON, embed })).toBe('unchanged')
		expect(embed).not.toHaveBeenCalled()
		expect(writes).toHaveLength(0)
	})
	it('keeps the old copy and does not throw when the model call fails', async () => {
		const { db, writes } = fakeDb({ object })
		const failing = vi.fn(async () => null)
		expect(await refreshObjectEmbedding(db, 'o1', { env: ON, embed: failing })).toBe('failed')
		expect(writes).toHaveLength(0)
	})
	it('does not throw when the database fails', async () => {
		const { db } = fakeDb({ object })
		;(db.execute as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('db down'))
		resetMeaningCopyReadyCache()
		await expect(refreshObjectEmbedding(db, 'o1', { env: ON, embed })).resolves.toBe('skipped')
	})
	it('does nothing when the extension is missing', async () => {
		const { db } = fakeDb({ object, ready: false })
		expect(await refreshObjectEmbedding(db, 'o1', { env: ON, embed })).toBe('skipped')
		expect(embed).not.toHaveBeenCalled()
	})
})

describe('runEmbeddingCatchUp', () => {
	const rows = (n: number) =>
		Array.from({ length: n }, (_, i) => ({
			id: `00000000-0000-0000-0000-${String(i + 1).padStart(12, '0')}`,
			workspace_id: 'w1',
			title: `Item ${i}`,
			content: 'body',
			text_hash: null,
			model: null,
		}))

	it('does nothing when meaning copies are off', async () => {
		const { db } = fakeDb({ ready: false })
		const out = await runEmbeddingCatchUp(db, { env: ON })
		expect(out.stoppedBy).toBe('off')
	})
	it('makes a copy for each item without one and skips current ones', async () => {
		const current = {
			...rows(1)[0],
			text_hash: hashEmbeddingText(buildEmbeddingText('Item 0', 'body')),
			model: 'perplexity/pplx-embed-v1-0.6b',
		}
		const { db, writes } = fakeDb({ catchUpRows: [current, ...rows(3).slice(1)] })
		const embed = vi.fn(async () => ({ vector: vec(), tokens: 5, costUsd: 0.1 }))
		const out = await runEmbeddingCatchUp(db, { env: ON, embed, delayMs: 0 })
		expect(out.updated).toBe(2)
		expect(writes).toHaveLength(2)
		expect(out.stoppedBy).toBe('done')
	})
	it('stops by itself when the running cost passes the limit', async () => {
		const { db } = fakeDb({ catchUpRows: rows(10) })
		const embed = vi.fn(async () => ({ vector: vec(), tokens: 5, costUsd: 4 }))
		const out = await runEmbeddingCatchUp(db, { env: ON, embed, delayMs: 0, maxCostUsd: 10 })
		expect(out.stoppedBy).toBe('cost')
		expect(out.updated).toBe(3)
	})
	it('stops when the model keeps failing', async () => {
		const { db } = fakeDb({ catchUpRows: rows(30) })
		const embed = vi.fn(async () => null)
		const out = await runEmbeddingCatchUp(db, { env: ON, embed, delayMs: 0 })
		expect(out.stoppedBy).toBe('failing')
		expect(out.updated).toBe(0)
	})
})
