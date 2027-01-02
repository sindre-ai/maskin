import { OpenAPIHono } from '@hono/zod-openapi'
import { type Database, createDb, createInFlight, perCallWorkspaceDb } from '@maskin/db'
import { objects } from '@maskin/db/schema'
import { sql as dsql, eq } from 'drizzle-orm'
import { workspaceScope } from '../../middleware/workspace-scope'
import { insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId, sql } from './global-setup'

/**
 * Requests that wait (bet: Database-level tenant isolation, step 2). A request that waits on an
 * outside service, or a stream that stays open, must not hold a pooled connection in a
 * transaction while it waits. Those run with the workspace set for each database call instead.
 * The proof, with a real wait in the middle of the request: nothing is in flight and no runtime
 * connection is idle in a transaction during the wait, and every query still sees only its own
 * workspace. The same check on an ordinary request shows the transaction that the long requests
 * avoid, so the check can tell the two apart.
 */

const RUNTIME_PASSWORD = 'runtime-test-password'
const WAIT_MS = 600

function runtimeUrl() {
	const url = new URL(process.env.DATABASE_URL as string)
	url.username = 'maskin_runtime'
	url.password = RUNTIME_PASSWORD
	return url.toString()
}

let runtimeDb: Database
const inFlight = createInFlight()
let wsA: string
let wsB: string

/** Runtime connections sitting idle inside a transaction right now. */
async function idleInTransaction() {
	const [row] = await sql<{ n: number }[]>`
		SELECT count(*)::int AS n FROM pg_stat_activity
		WHERE usename = 'maskin_runtime' AND state = 'idle in transaction'
	`
	return row.n
}

type Probe = { idleDuringWait: number; inFlightDuringWait: number; before: number; after: number }

/** Counts the objects the request can see, waits in the middle (as an outside call would), counts again. */
async function waitingHandler(handle: Database): Promise<Probe> {
	const count = async () =>
		(await handle.execute<{ n: number }>(dsql.raw('select count(*)::int as n from objects')))[0].n
	const before = await count()
	const sample = (async () => {
		await new Promise((resolve) => setTimeout(resolve, WAIT_MS / 2))
		return { idle: await idleInTransaction(), inFlight: inFlight.count }
	})()
	await new Promise((resolve) => setTimeout(resolve, WAIT_MS))
	const during = await sample
	const after = await count()
	return {
		idleDuringWait: during.idle,
		inFlightDuringWait: during.inFlight,
		before,
		after,
	}
}

beforeAll(async () => {
	await sql.unsafe(`ALTER ROLE maskin_runtime PASSWORD '${RUNTIME_PASSWORD}'`)
	runtimeDb = createDb(runtimeUrl(), { poolSize: 3, inFlight })
})

afterAll(async () => {
	await runtimeDb.$client.end()
})

beforeEach(async () => {
	const actorId = getTestActorId()
	wsA = (await insertWorkspace(db, actorId)).id
	wsB = (await insertWorkspace(db, actorId)).id
	await insertObject(db, wsA, actorId)
	await insertObject(db, wsB, actorId)
	await insertObject(db, wsB, actorId)
})

function buildApp() {
	const app = new OpenAPIHono<{ Variables: { db: Database; workspaceRole?: string } }>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		if (c.req.header('X-Workspace-Id')) c.set('workspaceRole', 'owner')
		await next()
	})
	app.use('*', workspaceScope(runtimeDb))
	const handler = async (c: { get: (k: 'db') => Database; json: (v: unknown) => Response }) =>
		c.json(await waitingHandler(c.get('db')))
	app.get('/api/objects-list', handler as never)
	app.get('/api/integrations/slow', handler as never)
	app.get('/api/events', handler as never)
	app.get('/api/sessions/x/logs/stream', handler as never)
	return app
}

describe('a request that waits does not hold a transaction while it waits', () => {
	it('control: an ordinary request holds one connection idle in a transaction during the wait', async () => {
		const res = await buildApp().request('/api/objects-list', {
			headers: { 'X-Workspace-Id': wsA },
		})
		const probe = (await res.json()) as Probe
		expect(probe.idleDuringWait).toBe(1)
		expect(probe.before).toBe(1)
		expect(probe.after).toBe(1)
	})

	it.each([
		['an integrations route that calls out', '/api/integrations/slow'],
		['an event stream', '/api/events'],
		['a log stream', '/api/sessions/x/logs/stream'],
	])(
		'%s: nothing is idle in a transaction or in flight during the wait, and only its workspace is visible',
		async (_name, path) => {
			const res = await buildApp().request(path, { headers: { 'X-Workspace-Id': wsA } })
			const probe = (await res.json()) as Probe
			expect(probe.idleDuringWait).toBe(0)
			expect(probe.inFlightDuringWait).toBe(0)
			expect(probe.before).toBe(1)
			expect(probe.after).toBe(1)
		},
	)

	it('still refuses another workspace, through the query builder and through a transaction the route opens itself', async () => {
		const scoped = perCallWorkspaceDb(runtimeDb, wsA)
		const viaBuilder = await scoped.select().from(objects)
		expect(viaBuilder.every((o) => o.workspaceId === wsA)).toBe(true)
		expect(viaBuilder).toHaveLength(1)
		const other = await scoped.select().from(objects).where(eq(objects.workspaceId, wsB))
		expect(other).toHaveLength(0)
		const inTx = await scoped.transaction(async (tx) => {
			const rows = await tx.select().from(objects)
			const gone = await tx.delete(objects).where(eq(objects.workspaceId, wsB)).returning()
			return { rows: rows.length, gone: gone.length }
		})
		expect(inTx).toEqual({ rows: 1, gone: 0 })
		const [left] = await sql<
			{ n: number }[]
		>`select count(*)::int as n from objects where workspace_id = ${wsB}`
		expect(left.n).toBe(2)
	})

	it('shows no rows at all when no workspace is given', async () => {
		const none = perCallWorkspaceDb(runtimeDb, null)
		expect(await none.select().from(objects)).toHaveLength(0)
	})

	it('refuses a workspace id that is not a UUID', () => {
		expect(() => perCallWorkspaceDb(runtimeDb, "x'; --")).toThrow(/UUID/)
	})
})
