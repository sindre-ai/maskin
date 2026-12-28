import { OpenAPIHono } from '@hono/zod-openapi'
import { type Database, createDb } from '@maskin/db'
import { sql as dsql } from 'drizzle-orm'
import { createApp } from '../../app-factory'
import { isSystemPath, workspaceScope } from '../../middleware/workspace-scope'
import {
	OWNER_ROUTES,
	RESOURCE_ROUTES,
	STATIC_FALLBACK_ROUTE,
	findOwnerRoute,
	matchResourceRoute,
	pathStartsWith,
} from '../../middleware/workspace-scope-routes'
import { insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId, sql } from './global-setup'

/**
 * Routes that carry no X-Workspace-Id (bet: Database-level tenant isolation, step 2). Every route
 * of the app must be scoped from its header, scoped from the resource in its path, or named with
 * a reason as staying on the system connection. A route in none of them fails here, so a new
 * route cannot ship without somebody deciding where it runs.
 */

const RUNTIME_PASSWORD = 'runtime-test-password'
const SAMPLE_ID = '00000000-0000-4000-8000-000000000001'

function runtimeUrl() {
	const url = new URL(process.env.DATABASE_URL as string)
	url.username = 'maskin_runtime'
	url.password = RUNTIME_PASSWORD
	return url.toString()
}

type RouteGroup = 'header' | 'resource' | 'system' | 'owner' | 'none'

function listRoutes() {
	const app = createApp(
		{
			db: {},
			notifyBridge: {},
			sessionManager: {},
			agentStorage: {},
			storageProvider: {},
		} as unknown as Parameters<typeof createApp>[0],
		{ includeExtensions: false },
	)
	const doc = app.getOpenAPI31Document({
		openapi: '3.1.0',
		info: { title: 'routes', version: '1' },
	}) as unknown as {
		paths: Record<string, Record<string, { parameters?: { in: string; name: string }[] }>>
	}
	const withHeader = new Set<string>()
	for (const [path, item] of Object.entries(doc.paths)) {
		for (const [method, op] of Object.entries(item)) {
			if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue
			const params = [
				...((item as { parameters?: { in: string; name: string }[] }).parameters ?? []),
				...(op.parameters ?? []),
			]
			if (params.some((p) => p.in === 'header' && p.name.toLowerCase() === 'x-workspace-id')) {
				withHeader.add(`${method.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ':$1')}`)
			}
		}
	}
	const seen = new Set<string>()
	const routes: { method: string; path: string; group: RouteGroup }[] = []
	for (const r of app.routes) {
		// ALL entries are middleware, not routes.
		if (r.method === 'ALL') continue
		const key = `${r.method} ${r.path}`
		if (seen.has(key)) continue
		seen.add(key)
		const sample = r.path.replace(/:\w+/g, SAMPLE_ID).replace(/\*/g, 'x')
		let group: RouteGroup = 'none'
		if (withHeader.has(key)) group = 'header'
		else if (matchResourceRoute(sample)) group = 'resource'
		else if (isSystemPath(sample)) group = 'system'
		else if (findOwnerRoute(sample)) group = 'owner'
		else if (r.method === STATIC_FALLBACK_ROUTE.method && r.path === STATIC_FALLBACK_ROUTE.path)
			group = 'owner'
		routes.push({ method: r.method, path: r.path, group })
	}
	return routes
}

describe('every route is scoped from its header, scoped from its resource, or named as an owner route', () => {
	it('has no route that is in none of the groups', () => {
		const routes = listRoutes()
		expect(routes.length).toBeGreaterThan(300)
		const none = routes.filter((r) => r.group === 'none').map((r) => `${r.method} ${r.path}`)
		expect(
			none,
			'These routes are not scoped by header, not in RESOURCE_ROUTES and not in OWNER_ROUTES (apps/dev/src/middleware/workspace-scope-routes.ts)',
		).toEqual([])
		// A floor for each group, so a broken matcher that files everything under one cannot pass.
		for (const group of ['header', 'resource', 'owner'] as const) {
			expect(routes.filter((r) => r.group === group).length, group).toBeGreaterThan(5)
		}
	})

	it('names no owner route prefix that matches no route', () => {
		const routes = listRoutes().map((r) => r.path.replace(/:\w+/g, SAMPLE_ID).replace(/\*/g, 'x'))
		// Only mounted on the end-to-end test stack, or registered for every method (app.all), which
		// this listing skips because middleware is registered the same way.
		const conditional = new Set(['/api/test-grants', '/api/github-proxy'])
		const stale = OWNER_ROUTES.filter(
			(o) => !conditional.has(o.prefix) && !routes.some((p) => pathStartsWith(p, o.prefix)),
		).map((o) => o.prefix)
		expect(stale).toEqual([])
	})

	it('lists only tables that have a workspace_id column, and each reason is written', async () => {
		for (const rule of RESOURCE_ROUTES) {
			for (const table of [rule.table, rule.alsoTable]) {
				if (!table || table === 'workspaces') continue
				const [col] = await sql`
					SELECT 1 FROM information_schema.columns
					WHERE table_schema = 'public' AND table_name = ${table} AND column_name = 'workspace_id'
				`
				expect(col, table).toBeDefined()
			}
		}
		for (const o of OWNER_ROUTES) expect(o.reason.length, o.prefix).toBeGreaterThan(10)
	})

	it('reads the id out of the path only when it is a UUID', () => {
		expect(matchResourceRoute(`/api/objects/${SAMPLE_ID}/approval`)?.rule.table).toBe('objects')
		expect(matchResourceRoute(`/api/files/uploads/${SAMPLE_ID}/complete`)?.rule.table).toBe(
			'file_uploads',
		)
		expect(matchResourceRoute(`/api/files/${SAMPLE_ID}/comments`)?.rule.table).toBe('files')
		expect(matchResourceRoute(`/api/workspaces/${SAMPLE_ID}/skills/x`)?.rule.table).toBe(
			'workspaces',
		)
		expect(matchResourceRoute(`/api/work/${SAMPLE_ID}`)).toMatchObject({
			rule: { table: 'work_items', alsoTable: 'objects' },
		})
		expect(matchResourceRoute('/api/objects/not-a-uuid')).toBeNull()
		expect(matchResourceRoute('/api/objects')).toBeNull()
		expect(matchResourceRoute(`/api/workspaces/${SAMPLE_ID}/members`)).toBeNull()
	})
})

describe('requests with no workspace header, through the middleware', () => {
	let runtimeDb: Database
	let wsA: string
	let wsB: string
	let objectA: string
	let objectB: string
	let outsider: string

	function buildApp(actorId: string) {
		const app = new OpenAPIHono<{ Variables: { db: Database; actorId: string } }>()
		app.use('*', async (c, next) => {
			c.set('db', db)
			c.set('actorId', actorId)
			await next()
		})
		app.use('*', workspaceScope(runtimeDb))
		// What a by-id route sees: the workspace setting, and how many objects the request can read.
		app.get('/api/objects/:id', async (c) => {
			const rows = await c
				.get('db')
				.execute<{ ws: string | null; n: number }>(
					dsql.raw(
						`select nullif(current_setting('app.workspace_id', true), '') as ws, (select count(*)::int from objects) as n, current_user as who`,
					),
				)
			return c.json(rows[0])
		})
		app.get('/api/somewhere-else/:id', async (c) => {
			const rows = await c
				.get('db')
				.execute<{ who: string }>(dsql.raw('select current_user as who'))
			return c.json(rows[0])
		})
		return app
	}

	beforeAll(async () => {
		await sql.unsafe(`ALTER ROLE maskin_runtime PASSWORD '${RUNTIME_PASSWORD}'`)
		runtimeDb = createDb(runtimeUrl(), { poolSize: 2 })
	})
	afterAll(async () => {
		await runtimeDb.$client.end()
	})
	beforeEach(async () => {
		const actorId = getTestActorId()
		wsA = (await insertWorkspace(db, actorId)).id
		wsB = (await insertWorkspace(db, actorId)).id
		objectA = (await insertObject(db, wsA, actorId)).id
		objectB = (await insertObject(db, wsB, actorId)).id
		const [other] = await sql<{ id: string }[]>`
			INSERT INTO actors (type, name, email) VALUES ('human', 'Outsider', ${`outsider-${Date.now()}@test.com`}) RETURNING id
		`
		outsider = other.id
		await sql`DELETE FROM workspace_members WHERE workspace_id = ${wsB} AND actor_id = ${actorId}`
		await sql`INSERT INTO workspace_members (workspace_id, actor_id, role) VALUES (${wsB}, ${outsider}, 'owner')`
	})

	it('scopes a by-id request to the resource workspace for a member, so it sees that workspace only', async () => {
		const res = await buildApp(getTestActorId()).request(`/api/objects/${objectA}`)
		expect(await res.json()).toEqual({ ws: wsA, n: 1, who: 'maskin_runtime' })
	})

	it('shows a caller who is not a member of the resource workspace nothing at all', async () => {
		const res = await buildApp(getTestActorId()).request(`/api/objects/${objectB}`)
		expect(await res.json()).toEqual({ ws: null, n: 0, who: 'maskin_runtime' })
	})

	it('leaves a resource that does not exist, and a route outside the list, on the system connection', async () => {
		const missing = await buildApp(getTestActorId()).request(
			'/api/objects/00000000-0000-4000-8000-0000000000ff',
		)
		expect((await missing.json()).who).not.toBe('maskin_runtime')
		const elsewhere = await buildApp(getTestActorId()).request(`/api/somewhere-else/${objectA}`)
		expect((await elsewhere.json()).who).not.toBe('maskin_runtime')
	})

	it('scopes a request from a member of the other workspace to that workspace', async () => {
		const res = await buildApp(outsider).request(`/api/objects/${objectB}`)
		expect(await res.json()).toEqual({ ws: wsB, n: 1, who: 'maskin_runtime' })
	})
})
