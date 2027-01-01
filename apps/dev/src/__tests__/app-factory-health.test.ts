import type { Database } from '@maskin/db'
import type { PgNotifyBridge } from '@maskin/realtime'
import type { StorageProvider } from '@maskin/storage'
import { type AppDeps, createApp } from '../app-factory'
import type { AgentStorageManager } from '../services/agent-storage'
import type { SessionManager } from '../services/session-manager'

/**
 * The container healthcheck (Docker and Coolify) probes GET /api/health. If that touched the
 * database, a stalled pool would mark the container unhealthy and the proxy would drop the whole
 * site ("Site not available"), and Docker never restarts an unhealthy container. So /api/health is
 * liveness only; the dependency-aware check is /api/health/db (database and file storage). The db
 * handed to createApp throws on any access (or never answers), so a /api/health that reached it
 * would fail here.
 */

const forbiddenDb = new Proxy(
	{},
	{
		get() {
			throw new Error('database touched')
		},
	},
) as unknown as Database

function buildApp(db: Database, storageProvider = { headBucket: async () => true }) {
	const deps: AppDeps = {
		db,
		notifyBridge: {} as unknown as PgNotifyBridge,
		sessionManager: {} as unknown as SessionManager,
		agentStorage: {} as unknown as AgentStorageManager,
		storageProvider: storageProvider as unknown as StorageProvider,
	}
	return createApp(deps, { includeExtensions: false })
}

describe('GET /api/health (container liveness)', () => {
	it('answers 200 without touching the database', async () => {
		const res = await buildApp(forbiddenDb).request('/api/health')
		expect(res.status).toBe(200)
		expect((await res.json()).status).toBe('ok')
	})
})

describe('GET /api/health/db (database and storage readiness)', () => {
	it('answers 503 when the database fails, with no API key needed', async () => {
		const failingDb = {
			execute: async () => {
				throw new Error('connection terminated')
			},
		} as unknown as Database
		const res = await buildApp(failingDb).request('/api/health/db')
		expect(res.status).toBe(503)
		expect((await res.json()).status).toBe('unavailable')
	})

	it('answers 200 when the database answers', async () => {
		const okDb = { execute: async () => [{ '?column?': 1 }] } as unknown as Database
		const res = await buildApp(okDb).request('/api/health/db')
		expect(res.status).toBe(200)
	})

	it('answers 503 when file storage is down and the database is fine', async () => {
		const okDb = { execute: async () => [{ '?column?': 1 }] } as unknown as Database
		const deadStorage = {
			headBucket: async () => {
				throw new Error('connect ECONNREFUSED')
			},
		}
		const res = await buildApp(okDb, deadStorage).request('/api/health/db')
		expect(res.status).toBe(503)
		expect((await res.json()).check).toBe('storage')
	})

	it('answers 503 when the storage bucket is missing and the database is fine', async () => {
		const okDb = { execute: async () => [{ '?column?': 1 }] } as unknown as Database
		const missingBucket = { headBucket: async () => false }
		const res = await buildApp(okDb, missingBucket).request('/api/health/db')
		expect(res.status).toBe(503)
		expect((await res.json()).check).toBe('storage')
	})
})

describe('GET /api/ready and X-Maskin-Commit', () => {
	it('is public: answers without credentials', async () => {
		const res = await buildApp({
			execute: async () => [{ '?column?': 1 }],
		} as unknown as Database).request('/api/ready')
		// 503 starting-up is fine here (no notify bridge in this test app); a 401 would not be.
		expect(res.status).not.toBe(401)
		expect(res.status).not.toBe(404)
		expect((await res.json()).status).toMatch(/ready|not_ready/)
	})

	it('puts X-Maskin-Commit on every answer, including one the server refuses', async () => {
		const app = buildApp(forbiddenDb)
		const health = await app.request('/api/health')
		const refused = await app.request('/api/objects?limit=1')
		expect(health.headers.get('X-Maskin-Commit')).toBeTruthy()
		expect(refused.status).toBe(401)
		expect(refused.headers.get('X-Maskin-Commit')).toBeTruthy()
	})
})
