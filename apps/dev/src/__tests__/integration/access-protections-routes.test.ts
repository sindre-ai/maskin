import { OpenAPIHono } from '@hono/zod-openapi'
import { authMiddleware } from '@maskin/auth'
import { accessProtections } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

const { default: accessStopsRoutes } = await import('../../routes/access-stops')

// Real authMiddleware in front of the real route, as in production.
function createApp() {
	const app = new OpenAPIHono()
	app.use('*', authMiddleware(db, { cacheTtlMs: 0 }))
	app.use('*', async (c, next) => {
		c.set('db' as never, db as never)
		await next()
	})
	app.route('/api/access', accessStopsRoutes as never)
	return app
}

const ownerKey = 'ank_testintegration'
const auth = (workspaceId: string) => ({
	Authorization: `Bearer ${ownerKey}`,
	'X-Workspace-Id': workspaceId,
})

type Row = {
	protection: string
	mode: 'shadow' | 'on'
	locked: boolean
	decide_by: string | null
	set_by: string | null
}

async function list(app: ReturnType<typeof createApp>, workspaceId: string): Promise<Row[]> {
	const res = await app.request(
		jsonRequest('GET', '/api/access/protections', undefined, auth(workspaceId)),
	)
	expect(res.status).toBe(200)
	return ((await res.json()) as { protections: Row[] }).protections
}

describe('the protection switches', () => {
	let workspaceId: string
	beforeEach(async () => {
		workspaceId = (await insertWorkspace(db, getTestActorId())).id
	})

	it('starts every protection off except Stop and the person-only rule with a zero count', async () => {
		const rows = await list(createApp(), workspaceId)
		const mode = Object.fromEntries(rows.map((r) => [r.protection, r.mode]))
		expect(mode.stopped).toBe('on')
		expect(mode.person_only_changes).toBe('on')
		expect(mode.outside_content).toBe('shadow')
		expect(mode.handoff_cap).toBe('shadow')
		expect(mode.daily_cap).toBe('shadow')
		expect(mode.batch_hold).toBe('shadow')
		const locked = rows.filter((r) => r.locked).map((r) => r.protection)
		expect(locked.sort()).toEqual(['person_only_changes', 'stopped'])
	})

	it('refuses to switch a day-one protection back to counting only', async () => {
		const app = createApp()
		await list(app, workspaceId)
		const res = await app.request(
			jsonRequest(
				'PUT',
				'/api/access/protections',
				{ protection: 'person_only_changes', mode: 'shadow' },
				auth(workspaceId),
			),
		)
		expect(res.status).toBe(400)
	})

	it('switches one on, then back to counting only, keeping the decide-by date and noting who', async () => {
		const app = createApp()
		const first = (await list(app, workspaceId)).find((r) => r.protection === 'handoff_cap')
		const put = (mode: 'on' | 'shadow') =>
			app.request(
				jsonRequest(
					'PUT',
					'/api/access/protections',
					{ protection: 'handoff_cap', mode },
					auth(workspaceId),
				),
			)
		expect((await put('on')).status).toBe(200)
		expect((await put('shadow')).status).toBe(200)
		const after = (await list(app, workspaceId)).find((r) => r.protection === 'handoff_cap')
		expect(after?.mode).toBe('shadow')
		expect(after?.decide_by).toBe(first?.decide_by)
		expect(after?.set_by).toBe(getTestActorId())
	})

	it('turns every counting protection on in one call and leaves the day-one note alone', async () => {
		const app = createApp()
		await list(app, workspaceId)
		const res = await app.request(
			jsonRequest('POST', '/api/access/protections/turn-all-on', {}, auth(workspaceId)),
		)
		expect(res.status).toBe(200)
		expect(((await res.json()) as { turned_on: number }).turned_on).toBe(4)
		const rows = await list(app, workspaceId)
		expect(rows.every((r) => r.mode === 'on')).toBe(true)
		const [dayOne] = await db
			.select({ setBy: accessProtections.setBy })
			.from(accessProtections)
			.where(
				and(
					eq(accessProtections.workspaceId, workspaceId),
					eq(accessProtections.protection, 'person_only_changes'),
				),
			)
		expect(dayOne?.setBy).toBeNull()
	})
})
