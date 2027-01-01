import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { describe, expect, it } from 'vitest'
import { Readiness, buildInstanceId, commitSha, createReadyHandler } from '../../lib/readiness'

type Answer = 'ok' | 'fail' | 'hang'

function setup(opts: { up?: boolean; timeoutMs?: number } = {}) {
	const state = new Readiness()
	if (opts.up !== false) {
		state.notifyBridgeStarted = true
		state.triggerRunnerStarted = true
	}
	const db = { answer: 'ok' as Answer, calls: 0 }
	const fakeDb = {
		execute: () => {
			db.calls += 1
			if (db.answer === 'hang') return new Promise(() => {})
			if (db.answer === 'fail') return Promise.reject(new Error('connection terminated'))
			return Promise.resolve([{ '?column?': 1 }])
		},
	} as unknown as Database
	const app = new OpenAPIHono()
	app.get(
		'/api/ready',
		createReadyHandler(fakeDb, state, { timeoutMs: opts.timeoutMs ?? 30, commit: () => 'abc123' }),
	)
	const get = async () => {
		const res = await app.request('/api/ready')
		return { status: res.status, body: await res.json() }
	}
	return { state, db, get }
}

describe('GET /api/ready', () => {
	it('answers 200 with the spec body once everything is up and the database answers', async () => {
		const { get, state } = setup()
		const { status, body } = await get()
		expect(status).toBe(200)
		expect(body).toMatchObject({
			status: 'ready',
			commit: 'abc123',
			checks: { db: 'ok', notify_bridge: 'ok', trigger_runner: 'ok' },
			db_consecutive_misses: 0,
		})
		expect(typeof body.uptime_s).toBe('number')
		expect(state.everReady).toBe(true)
	})

	it('answers 503 shutting_down at once, even with a healthy database, without asking it', async () => {
		const { get, state, db } = setup()
		state.shuttingDown = true
		const { status, body } = await get()
		expect(status).toBe(503)
		expect(body).toMatchObject({ status: 'not_ready', reason: 'shutting_down', commit: 'abc123' })
		expect(db.calls).toBe(0)
	})

	it('keeps answering shutting_down after it has been ready', async () => {
		const { get, state } = setup()
		expect((await get()).status).toBe(200)
		state.shuttingDown = true
		const { status, body } = await get()
		expect(status).toBe(503)
		expect(body.reason).toBe('shutting_down')
	})

	it('is strict at startup: 503 notify_bridge until the bridge listens', async () => {
		const { get, state } = setup({ up: false })
		state.triggerRunnerStarted = true
		const { status, body } = await get()
		expect(status).toBe(503)
		expect(body.reason).toBe('notify_bridge')
		expect(state.everReady).toBe(false)
	})

	it('is strict at startup: 503 trigger_runner until the runner has started', async () => {
		const { get, state } = setup({ up: false })
		state.notifyBridgeStarted = true
		const { status, body } = await get()
		expect(status).toBe(503)
		expect(body.reason).toBe('trigger_runner')
	})

	it('is strict at startup: one database miss is a 503 db, and it is not ready yet', async () => {
		const { get, state, db } = setup()
		db.answer = 'fail'
		const { status, body } = await get()
		expect(status).toBe(503)
		expect(body.reason).toBe('db')
		expect(state.everReady).toBe(false)
	})

	it('counts a database that does not answer within the timeout as a miss at startup', async () => {
		const { get, db } = setup()
		db.answer = 'hang'
		const { status, body } = await get()
		expect(status).toBe(503)
		expect(body.reason).toBe('db')
	})

	it('after first ready, tolerates 2 misses in a row and reports the database as degraded', async () => {
		const { get, db } = setup()
		await get()
		db.answer = 'fail'
		const first = await get()
		expect(first.status).toBe(200)
		expect(first.body.checks.db).toBe('degraded')
		expect(first.body.db_consecutive_misses).toBe(1)
		const second = await get()
		expect(second.status).toBe(200)
		expect(second.body.db_consecutive_misses).toBe(2)
	})

	it('answers 503 db on the third miss in a row', async () => {
		const { get, db } = setup()
		await get()
		db.answer = 'fail'
		await get()
		await get()
		const third = await get()
		expect(third.status).toBe(503)
		expect(third.body).toMatchObject({ reason: 'db', db_consecutive_misses: 3 })
	})

	it('2 misses then a success returns 200 and resets the counter', async () => {
		const { get, db, state } = setup()
		await get()
		db.answer = 'fail'
		await get()
		await get()
		expect(state.dbConsecutiveMisses).toBe(2)
		db.answer = 'ok'
		const { status, body } = await get()
		expect(status).toBe(200)
		expect(body.checks.db).toBe('ok')
		expect(body.db_consecutive_misses).toBe(0)
		expect(state.dbConsecutiveMisses).toBe(0)
	})

	it('recovers from 503 db as soon as the database answers again', async () => {
		const { get, db } = setup()
		await get()
		db.answer = 'fail'
		for (let i = 0; i < 3; i++) await get()
		db.answer = 'ok'
		expect((await get()).status).toBe(200)
	})
})

describe('commit and instance id', () => {
	it('reads MASKIN_COMMIT_SHA and falls back to unknown', () => {
		expect(commitSha({ MASKIN_COMMIT_SHA: ' deadbeef ' } as NodeJS.ProcessEnv)).toBe('deadbeef')
		expect(commitSha({} as NodeJS.ProcessEnv)).toBe('unknown')
		expect(commitSha({ MASKIN_COMMIT_SHA: '  ' } as NodeJS.ProcessEnv)).toBe('unknown')
		// Coolify leaves the commit out of the build, so the baked value is empty; the run-time one wins.
		expect(
			commitSha({ MASKIN_COMMIT_SHA: '', SOURCE_COMMIT: ' cafe123 ' } as NodeJS.ProcessEnv),
		).toBe('cafe123')
		expect(commitSha({ SOURCE_COMMIT: 'cafe123' } as NodeJS.ProcessEnv)).toBe('cafe123')
		expect(
			commitSha({ MASKIN_COMMIT_SHA: 'deadbeef', SOURCE_COMMIT: 'cafe123' } as NodeJS.ProcessEnv),
		).toBe('deadbeef')
		expect(commitSha({ SOURCE_COMMIT: '  ' } as NodeJS.ProcessEnv)).toBe('unknown')
	})

	it('builds the instance id from host name and commit', () => {
		expect(buildInstanceId('maskin-1', 'abc')).toBe('maskin-1@abc')
	})
})
