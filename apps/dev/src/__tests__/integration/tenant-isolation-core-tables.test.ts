import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { OpenAPIHono } from '@hono/zod-openapi'
import { type Database, QueryTimeoutError, createDb, withWorkspaceScope } from '@maskin/db'
import { sql as dsql } from 'drizzle-orm'
import postgres from 'postgres'
import { workspaceScope } from '../../middleware/workspace-scope'
import { insertObject, insertSession, insertWorkspace } from '../factories'
import { db, getTestActorId, sql } from './global-setup'

/**
 * Migration 0206: the runtime login cannot see, change or delete another workspace's rows on
 * objects, events and sessions, and the per-request workspace setting does not leak to the next
 * request on the same connection. Every assertion that proves isolation runs on a real login as
 * maskin_runtime (not SET ROLE from the owner), because that is what production uses.
 */

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..')
const CORE_TABLES = ['objects', 'events', 'sessions'] as const
const RUNTIME_PASSWORD = 'runtime-test-password'

function runtimeUrl() {
	const url = new URL(process.env.DATABASE_URL as string)
	url.username = 'maskin_runtime'
	url.password = RUNTIME_PASSWORD
	return url.toString()
}

let runtime: ReturnType<typeof postgres>
let wsA: string
let wsB: string

async function seedWorkspace() {
	const actorId = getTestActorId()
	const ws = await insertWorkspace(db, actorId)
	await insertObject(db, ws.id, actorId)
	await insertSession(db, ws.id, actorId, actorId)
	await sql`
		INSERT INTO events (workspace_id, actor_id, action, entity_type, entity_id)
		VALUES (${ws.id}, ${actorId}, 'created', 'object', gen_random_uuid())
	`
	return ws.id
}

/** Runs `fn` on the runtime login in a transaction scoped to `workspaceId` (or to none). */
async function asRuntime<T>(
	workspaceId: string | null,
	fn: (tx: postgres.TransactionSql) => Promise<T>,
) {
	return runtime.begin(async (tx) => {
		if (workspaceId) await tx`select set_config('app.workspace_id', ${workspaceId}, true)`
		return fn(tx)
	}) as Promise<T>
}

beforeAll(async () => {
	await sql.unsafe(`ALTER ROLE maskin_runtime PASSWORD '${RUNTIME_PASSWORD}'`)
	// One connection, so the "next request on the same connection" checks are on the same one.
	runtime = postgres(runtimeUrl(), { max: 1, prepare: false, onnotice: () => {} })
})

afterAll(async () => {
	await runtime.end()
})

beforeEach(async () => {
	wsA = await seedWorkspace()
	wsB = await seedWorkspace()
})

describe('the runtime login (migration 0206)', () => {
	it('is not a superuser, does not bypass row security and owns none of the core tables', async () => {
		const [role] = await sql<Record<string, boolean>[]>`
			SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolcanlogin
			FROM pg_roles WHERE rolname = 'maskin_runtime'
		`
		expect(role).toEqual({
			rolsuper: false,
			rolbypassrls: false,
			rolcreaterole: false,
			rolcreatedb: false,
			rolcanlogin: true,
		})
		const owners = await sql<{ relname: string; owner: string }[]>`
			SELECT c.relname, pg_get_userbyid(c.relowner) AS owner FROM pg_class c
			WHERE c.relname IN ('objects', 'events', 'sessions') AND c.relkind = 'r'
		`
		expect(owners).toHaveLength(3)
		for (const row of owners) expect(row.owner, row.relname).not.toBe('maskin_runtime')
	})

	it('logs in and reports itself as the current user, with no ability to run DDL', async () => {
		const [me] = await runtime`select current_user as name`
		expect(me.name).toBe('maskin_runtime')
		await expect(runtime.unsafe('ALTER TABLE objects DISABLE ROW LEVEL SECURITY')).rejects.toThrow()
		await expect(runtime.unsafe('CREATE TABLE tenant_probe (id int)')).rejects.toThrow()
	})

	it('has row security on and forced, with a workspace policy, on each core table', async () => {
		for (const table of CORE_TABLES) {
			const [flags] = await sql<{ on: boolean; forced: boolean }[]>`
				SELECT relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class WHERE relname = ${table}
			`
			expect(flags, table).toEqual({ on: true, forced: true })
			const policies = await sql<{ policyname: string }[]>`
				SELECT policyname FROM pg_policies WHERE tablename = ${table} ORDER BY policyname
			`
			expect(
				policies.map((p) => p.policyname),
				table,
			).toEqual(['system_access', 'workspace_isolation'])
		}
	})

	it('cannot read the credential audit log, but can switch to the keychain role that does', async () => {
		await expect(
			asRuntime(wsA, (tx) => tx`select count(*) from credential_access_log`),
		).rejects.toThrow(/permission denied/)
		const [who] = await asRuntime(wsA, async (tx) => {
			await tx.unsafe('SET LOCAL ROLE maskin_keychain_app')
			return tx`select current_user as name`
		})
		expect(who.name).toBe('maskin_keychain_app')
	})

	it('still reads tables with no workspace data of their own (runtime_unscoped), so the app keeps working', async () => {
		const [row] = await asRuntime(wsA, (tx) => tx`select count(*)::int as n from actors`)
		expect(row.n).toBeGreaterThanOrEqual(1)
	})
})

describe.each(CORE_TABLES)('cross-workspace isolation on %s', (table) => {
	it('as workspace A, reading workspace B rows returns zero rows and A rows are visible', async () => {
		const ownB = await sql.unsafe(
			`select count(*)::int as n from ${table} where workspace_id = '${wsB}'`,
		)
		expect(ownB[0].n).toBeGreaterThan(0)

		const [other] = await asRuntime(wsA, (tx) =>
			tx.unsafe(`select count(*)::int as n from ${table} where workspace_id = '${wsB}'`),
		)
		expect(other.n).toBe(0)
		const [mine] = await asRuntime(wsA, (tx) =>
			tx.unsafe(`select count(*)::int as n from ${table} where workspace_id = '${wsA}'`),
		)
		expect(mine.n).toBeGreaterThan(0)
		const [all] = await asRuntime(wsA, (tx) => tx.unsafe(`select count(*)::int as n from ${table}`))
		expect(all.n).toBe(mine.n)
	})

	it('as workspace A, updating workspace B rows changes zero rows', async () => {
		const column = table === 'events' ? 'action' : 'status'
		const result = await asRuntime(wsA, (tx) =>
			tx.unsafe(`update ${table} set ${column} = ${column} where workspace_id = '${wsB}'`),
		)
		expect(result.count).toBe(0)
		// Without a filter, the update still only reaches A's own rows. Events are append-only
		// (migration 0207_events_append_only): an update that matches a row is an error for anyone, so
		// for events the unfiltered case is "every row that is not A's", which must still be zero.
		if (table === 'events') {
			const others = await asRuntime(wsA, (tx) =>
				tx.unsafe(`update ${table} set ${column} = ${column} where workspace_id <> '${wsA}'`),
			)
			expect(others.count).toBe(0)
			return
		}
		const all = await asRuntime(wsA, (tx) => tx.unsafe(`update ${table} set ${column} = ${column}`))
		const [mine] = await sql.unsafe(
			`select count(*)::int as n from ${table} where workspace_id = '${wsA}'`,
		)
		expect(all.count).toBe(mine.n)
	})

	it('as workspace A, deleting workspace B rows deletes zero rows and B keeps its data', async () => {
		const [before] = await sql.unsafe(
			`select count(*)::int as n from ${table} where workspace_id = '${wsB}'`,
		)
		const result = await asRuntime(wsA, (tx) =>
			tx.unsafe(`delete from ${table} where workspace_id = '${wsB}'`),
		)
		expect(result.count).toBe(0)
		const [after] = await sql.unsafe(
			`select count(*)::int as n from ${table} where workspace_id = '${wsB}'`,
		)
		expect(after.n).toBe(before.n)
	})

	it('as workspace A, copying a row into workspace B is refused', async () => {
		await expect(
			asRuntime(wsA, (tx) =>
				tx.unsafe(
					`insert into ${table} select (jsonb_populate_record(null::${table}, to_jsonb(t) || jsonb_build_object('workspace_id', '${wsB}'::text, 'id', ${
						table === 'events'
							? "to_jsonb(nextval('events_id_seq'))"
							: 'to_jsonb(gen_random_uuid())'
					}))).* from ${table} t where t.workspace_id = '${wsA}' limit 1`,
				),
			),
		).rejects.toThrow(/row-level security/)
	})

	it('with no workspace set, sees nothing and can change nothing', async () => {
		const [seen] = await asRuntime(null, (tx) =>
			tx.unsafe(`select count(*)::int as n from ${table}`),
		)
		expect(seen.n).toBe(0)
		const del = await asRuntime(null, (tx) => tx.unsafe(`delete from ${table}`))
		expect(del.count).toBe(0)
	})

	it('leaves the system (owner) login unrestricted, which migrations and system paths rely on', async () => {
		const [all] = await sql.unsafe(`select count(*)::int as n from ${table}`)
		const [both] = await sql.unsafe(
			`select count(distinct workspace_id)::int as n from ${table} where workspace_id in ('${wsA}', '${wsB}')`,
		)
		expect(all.n).toBeGreaterThanOrEqual(2)
		expect(both.n).toBe(2)
	})
})

describe('the per-request workspace setting', () => {
	it('is gone for the next transaction on the same connection', async () => {
		const [first] = await asRuntime(
			wsA,
			(tx) => tx`select current_setting('app.workspace_id', true) as ws`,
		)
		expect(first.ws).toBe(wsA)
		const [next] = await asRuntime(
			null,
			(tx) => tx`select current_setting('app.workspace_id', true) as ws`,
		)
		expect(next.ws ?? '').toBe('')
		const [objects] = await asRuntime(null, (tx) => tx`select count(*)::int as n from objects`)
		expect(objects.n).toBe(0)
	})

	it('is gone after a rolled-back transaction too', async () => {
		await expect(
			asRuntime(wsA, async () => {
				throw new Error('rollback')
			}),
		).rejects.toThrow('rollback')
		const [next] = await asRuntime(
			null,
			(tx) => tx`select current_setting('app.workspace_id', true) as ws`,
		)
		expect(next.ws ?? '').toBe('')
	})
})

describe('withWorkspaceScope through createDb (the timed wrapper)', () => {
	let runtimeDb: Database
	const timings: number[] = []
	const timedOut: string[] = []

	beforeAll(() => {
		runtimeDb = createDb(runtimeUrl(), {
			poolSize: 2,
			queryTimeoutMs: 400,
			onQuery: (ms) => timings.push(ms),
			onQueryTimeout: ({ sql: text }) => timedOut.push(text),
		})
	})

	afterAll(async () => {
		await runtimeDb.$client.end()
	})

	it('scopes reads to the workspace and counts the transaction queries as in flight', async () => {
		timings.length = 0
		const rows = await withWorkspaceScope(runtimeDb, wsA, async (tx) =>
			tx.execute<{ workspace_id: string }>(dsql.raw('select workspace_id from objects')),
		)
		expect(rows.length).toBeGreaterThan(0)
		expect(rows.every((r) => r.workspace_id === wsA)).toBe(true)
		// set_config plus the select, both timed.
		expect(timings.length).toBeGreaterThanOrEqual(2)
	})

	it('still carries the query timeout inside the transaction', async () => {
		// drizzle wraps what the driver throws; the timeout is its cause.
		const err = await withWorkspaceScope(runtimeDb, wsA, (tx) =>
			tx.execute(dsql.raw('select pg_sleep(3)')),
		).catch((e: unknown) => e as { cause?: unknown })
		expect((err as { cause?: unknown }).cause).toBeInstanceOf(QueryTimeoutError)
		expect(timedOut.some((s) => s.includes('pg_sleep'))).toBe(true)
	})

	it('refuses a workspace id that is not a UUID', async () => {
		await expect(
			withWorkspaceScope(runtimeDb, "x'; drop table objects; --", async () => 1),
		).rejects.toThrow(/UUID/)
	})
})

describe('workspaceScope middleware', () => {
	function buildApp(runtimeDb: Database) {
		const app = new OpenAPIHono<{ Variables: { db: Database; workspaceRole?: string } }>()
		app.use('*', async (c, next) => {
			c.set('db', db)
			// What auth does once it has checked X-Workspace-Id.
			if (c.req.header('X-Workspace-Id') && c.req.header('X-Proven') !== 'no') {
				c.set('workspaceRole', 'owner')
			}
			await next()
		})
		app.use('*', workspaceScope(runtimeDb))
		app.get('/count', async (c) => {
			const rows = await c
				.get('db')
				.execute<{ n: number }>(dsql.raw('select count(*)::int as n from objects'))
			return c.json({ n: rows[0].n })
		})
		app.post('/write-then-fail', async (c) => {
			await c
				.get('db')
				.execute(
					dsql.raw(
						`insert into objects (workspace_id, type, status, title, created_by) values ('${wsA}', 'task', 'todo', 'rolled-back-probe', '${getTestActorId()}')`,
					),
				)
			throw new Error('boom')
		})
		app.onError((_err, c) => c.json({ error: 'boom' }, 500))
		return app
	}

	let runtimeDb: Database
	beforeAll(() => {
		runtimeDb = createDb(runtimeUrl(), { poolSize: 2 })
	})
	afterAll(async () => {
		await runtimeDb.$client.end()
	})

	it('shows a member only their own workspace, and everything on the system path without a workspace', async () => {
		const app = buildApp(runtimeDb)
		const own = await app.request('/count', { headers: { 'X-Workspace-Id': wsA } })
		expect((await own.json()).n).toBe(1)
		const none = await app.request('/count')
		expect((await none.json()).n).toBe(2)
	})

	it('does not scope a workspace header that auth did not prove', async () => {
		const app = buildApp(runtimeDb)
		const res = await app.request('/count', {
			headers: { 'X-Workspace-Id': wsA, 'X-Proven': 'no' },
		})
		expect((await res.json()).n).toBe(2)
	})

	it('rolls the request back when the handler throws', async () => {
		const app = buildApp(runtimeDb)
		const res = await app.request('/write-then-fail', {
			method: 'POST',
			headers: { 'X-Workspace-Id': wsA },
		})
		expect(res.status).toBe(500)
		const rows = await sql`select 1 from objects where title = 'rolled-back-probe'`
		expect(rows).toHaveLength(0)
	})
})

describe('system paths', () => {
	it('lists every service index.ts builds on the system connection in the runbook', () => {
		const index = readFileSync(join(REPO_ROOT, 'apps/dev/src/index.ts'), 'utf-8')
		const runbook = readFileSync(join(REPO_ROOT, 'docs/runbooks/tenant-isolation.md'), 'utf-8')
		const built = [...index.matchAll(/new ([A-Za-z]+)\(db\b/g)].map((m) => m[1])
		expect(built.length).toBeGreaterThan(30)
		const missing = built.filter((name) => !runbook.includes(`\`${name}\``))
		expect(missing).toEqual([])
	})
})
