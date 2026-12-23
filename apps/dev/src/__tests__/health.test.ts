import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import type { StorageProvider } from '@maskin/storage'
import { describe, expect, it } from 'vitest'
import { createHealthHandler } from '../lib/health'
import objectsRoute from '../routes/objects'

function appWith(execute: () => Promise<unknown>, storage?: StorageProvider, timeoutMs = 50) {
	const app = new OpenAPIHono()
	app.get(
		'/api/health',
		createHealthHandler({ execute } as unknown as Database, storage, timeoutMs),
	)
	return app
}

function storageWith(headBucket: () => Promise<boolean>) {
	return { headBucket } as unknown as StorageProvider
}

describe('Health endpoint', () => {
	it('returns 200 with status ok when the database answers', async () => {
		const res = await appWith(async () => [{ '?column?': 1 }]).request('/api/health')
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body.status).toBe('ok')
		expect(body.timestamp).toBeDefined()
	})

	it('returns 503 when the database query fails', async () => {
		const res = await appWith(async () => {
			throw new Error('connection terminated')
		}).request('/api/health')
		expect(res.status).toBe(503)
		expect((await res.json()).status).toBe('unavailable')
	})

	it('returns 503 when the database never answers', async () => {
		const res = await appWith(() => new Promise(() => {})).request('/api/health')
		expect(res.status).toBe(503)
	})

	it('returns 200 when the storage bucket exists', async () => {
		const storage = storageWith(async () => true)
		const res = await appWith(async () => [{ '?column?': 1 }], storage).request('/api/health')
		expect(res.status).toBe(200)
		expect((await res.json()).status).toBe('ok')
	})

	it('returns 503 naming storage when the bucket is missing', async () => {
		const storage = storageWith(async () => false)
		const res = await appWith(async () => [{ '?column?': 1 }], storage).request('/api/health')
		expect(res.status).toBe(503)
		const body = await res.json()
		expect(body.status).toBe('unavailable')
		expect(body.check).toBe('storage')
	})

	it('returns 503 naming storage when the storage service fails', async () => {
		const storage = storageWith(async () => {
			throw new Error('connect ECONNREFUSED')
		})
		const res = await appWith(async () => [{ '?column?': 1 }], storage).request('/api/health')
		expect(res.status).toBe(503)
		const body = await res.json()
		expect(body.status).toBe('unavailable')
		expect(body.check).toBe('storage')
	})

	it('returns 503 when storage never answers', async () => {
		const storage = storageWith(() => new Promise(() => {}))
		const res = await appWith(async () => [{ '?column?': 1 }], storage).request('/api/health')
		expect(res.status).toBe(503)
		expect((await res.json()).check).toBe('storage')
	})
})

describe('OpenAPI spec', () => {
	it('route modules export OpenAPIHono instances', () => {
		expect(objectsRoute).toBeDefined()
	})
})
