import { types } from 'node:util'
import { type Database, createDb } from '@maskin/db'
import { Hono } from 'hono'
import type postgres from 'postgres'
import { workspaceScope } from '../../middleware/workspace-scope'
import { RUNTIME_LOGIN_PASSWORD } from './global-db-template'

/**
 * INTEGRATION_RUNTIME_LOGIN=1 runs the integration suite the way production runs with
 * RUNTIME_DATABASE_URL set (bet: Database-level tenant isolation, docs/runbooks/tenant-isolation.md).
 *
 * - Every request a test sends to an app it built runs on the `maskin_runtime` login, in one
 *   transaction with the workspace set, through the same `workspaceScope` middleware app-factory.ts
 *   mounts. Row security applies to it: a query that only worked because the owner login skips
 *   the policies fails here.
 * - Seeding and assertions through `db` and `sql` from global-setup.ts stay on the owner login, as
 *   the system paths do in production (migrations, schedulers, agent and trigger runners, auth
 *   lookups). Tests that only exercise those paths therefore run as the owner on purpose; the list
 *   with the reason is `OWNER_LOGIN_TEST_GROUPS` below.
 *
 * Off by default, so a laptop run without the flag behaves as before. CI turns it on.
 */
export const RUNTIME_LOGIN = process.env.INTEGRATION_RUNTIME_LOGIN === '1'

/**
 * Groups of tests that connect as the owner login even in runtime mode, each with the reason. A
 * test belongs here only when it exercises something that runs as the owner in production
 * (docs/runbooks/tenant-isolation.md, "System paths").
 */
export const OWNER_LOGIN_TEST_GROUPS: { what: string; why: string }[] = [
	{
		what: 'Migration and rollback files (*-migration.test.ts, drizzle down files)',
		why: 'Migrations run as the owner: DDL and cross-workspace backfills.',
	},
	{
		what: 'Schedulers, sweeps and jobs run directly (cron classes, *Sweeper, *Scheduler, *Job)',
		why: 'They act for every workspace and have no request, so they use DATABASE_URL.',
	},
	{
		what: 'Agent execution and trigger runners called directly (SessionManager, TriggerRunner, CommentDispatcher)',
		why: 'They react to events from every workspace and hold the owner db from boot.',
	},
	{
		what: 'Tests that hand the app a db they built to measure, a handle over the raw owner client that captures SQL (drizzle(sql, { logger })) or a proxy that counts or fails queries',
		why: 'They assert the queries a route issues on the handle they installed; the runtime transaction would replace it and the capture would see nothing. The same queries run on the runtime login in every other test of the route.',
	},
	{
		what: 'Auth, membership and idempotency lookups',
		why: 'They run before a workspace is proven, so they use the owner login.',
	},
]

let runtimeDb: Database | undefined
let ownerSql: ReturnType<typeof postgres> | undefined
let ownerDb: Database | undefined

/** Opens this test file's runtime connection. Call after the file's database exists. */
export function openRuntimeLogin(
	fileUrl: string,
	owner: ReturnType<typeof postgres>,
	ownerDatabase?: Database,
) {
	if (!RUNTIME_LOGIN) return
	ownerDb = ownerDatabase
	const url = new URL(fileUrl)
	url.username = 'maskin_runtime'
	url.password = RUNTIME_LOGIN_PASSWORD
	runtimeDb = createDb(url.toString(), { poolSize: 5 })
	ownerSql = owner
}

export async function closeRuntimeLogin() {
	const db = runtimeDb
	runtimeDb = undefined
	ownerSql = undefined
	ownerDb = undefined
	if (db) await db.$client.end()
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// workspaceScope sets this when it runs, so a second mount on the same request (the real app mounts
// its own when a runtime db is given) is skipped instead of nesting a transaction in a transaction.
const SCOPED = 'runtimeLoginScoped'

/**
 * Puts the scope in front of the routes of every app the tests build. The first `route()` call on an
 * app is where its test middleware (db, actor) is already registered and its routes are not yet,
 * so the scope goes in there. Apps that never call `route()` stay on the owner login.
 */
export function installRuntimeScope() {
	if (!RUNTIME_LOGIN) return
	const proto = Hono.prototype as unknown as { route: (...args: unknown[]) => unknown }
	if ((proto.route as { patched?: boolean }).patched) return
	const original = proto.route
	const patchedApps = new WeakSet<object>()
	const patched = function (
		this: Hono & { use: (...a: unknown[]) => unknown },
		...args: unknown[]
	) {
		if (!patchedApps.has(this)) {
			patchedApps.add(this)
			this.use('/api/*', async (c: never, next: () => Promise<void>) => {
				const ctx = c as {
					get: (k: string) => unknown
					set: (k: string, v: unknown) => void
					req: { header: (n: string) => string | undefined }
				}
				if (!runtimeDb || !ownerSql || ctx.get(SCOPED)) return next()
				// A test that hands the app a handle it built to measure (drizzle(sql, { logger }) over the
				// raw owner client, or a Proxy over the owner db that counts or fails queries) is looking
				// at that handle: the scope would swap it for its own transaction and the test would see
				// nothing. Such an app stays on the owner login (see OWNER_LOGIN_TEST_GROUPS).
				const installed = ctx.get('db') as Database | undefined
				if (installed && (installed as { $client?: unknown }).$client === ownerSql) return next()
				// A Proxy hands back a bound copy of the client, so the comparisons here and below cannot
				// see through it. Say so outright.
				if (installed && types.isProxy(installed)) return next()
				if (ownerDb && installed && installed !== ownerDb && installed.$client === ownerDb.$client)
					return next()
				// What authMiddleware does for a header request: prove the caller is a member and
				// record the role. workspaceScope only trusts a header once this is set.
				const header = ctx.req.header('X-Workspace-Id')
				const actorId = ctx.get('actorId')
				if (
					header &&
					UUID_RE.test(header) &&
					typeof actorId === 'string' &&
					!ctx.get('workspaceRole')
				) {
					const [member] = await ownerSql`
						SELECT role FROM workspace_members
						WHERE actor_id = ${actorId} AND workspace_id = ${header}
					`
					if (member) ctx.set('workspaceRole', member.role)
				}
				ctx.set(SCOPED, true)
				return workspaceScope(runtimeDb)(c, next)
			})
		}
		return original.apply(this, args)
	}
	;(patched as { patched?: boolean }).patched = true
	proto.route = patched
}
