import { OpenAPIHono } from '@hono/zod-openapi'
import { authMiddleware } from '@maskin/auth'
import { workspaceMembers, workspaces } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { insertActor, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db } from './global-setup'

import { SUPPLIER_WATCH_PRODUCTS_EXTENSION } from '../../lib/marketplace-loops/supplier-watch-loop'
import { planShippedExtensions } from '../../services/loop-extensions'

const { default: workspacesRoutes } = await import('../../routes/workspaces')

function createApp() {
	const app = new OpenAPIHono()
	app.use('*', authMiddleware(db, { cacheTtlMs: 0 }))
	app.use('*', async (c, next) => {
		c.set('db' as never, db as never)
		await next()
	})
	app.route('/api/workspaces', workspacesRoutes as never)
	return app
}

describe('POST /api/workspaces/:id/item-types', () => {
	let workspaceId: string
	let ownerKey: string
	let adminKey: string
	let memberKey: string
	let viewerKey: string
	let agentKey: string

	const addMember = async (role: string, overrides?: Record<string, unknown>) => {
		const actor = await insertActor(db, overrides)
		await db.insert(workspaceMembers).values({ workspaceId, actorId: actor.id, role })
		return actor.apiKey
	}

	beforeEach(async () => {
		const owner = await insertActor(db, { name: 'Owner' })
		ownerKey = owner.apiKey
		const ws = await insertWorkspace(db, owner.id)
		workspaceId = ws.id
		adminKey = await addMember('admin', { name: 'Admin' })
		memberKey = await addMember('member', { name: 'Member' })
		viewerKey = await addMember('viewer', { name: 'Viewer' })
		agentKey = await addMember('admin', { name: 'Agent', type: 'agent' })
	})

	const post = (key: string, body: unknown) =>
		createApp().request(
			jsonRequest('POST', `/api/workspaces/${workspaceId}/item-types`, body, {
				Authorization: `Bearer ${key}`,
				'x-workspace-id': workspaceId,
			}),
		)

	const settingsNow = async () => {
		const [row] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		return row?.settings as Record<string, Record<string, unknown>>
	}

	it('adds the type with default statuses and keeps everything already stored', async () => {
		const before = await settingsNow()
		const res = await post(ownerKey, { name: 'Products' })
		expect(res.status).toBe(201)
		expect(await res.json()).toMatchObject({
			id: 'products',
			display_name: 'Products',
			statuses: ['new', 'active', 'done'],
		})

		const after = await settingsNow()
		expect(after.statuses).toEqual({ ...before.statuses, products: ['new', 'active', 'done'] })
		expect(after.display_names).toEqual({ ...before.display_names, products: 'Products' })
		expect(after.custom_extensions).toEqual({
			products: { name: 'Products', types: ['products'], enabled: true },
		})
		expect(after.relationship_types).toEqual(before.relationship_types)
	})

	it('lets an admin add a type with its own statuses and properties', async () => {
		const res = await post(adminKey, {
			name: 'Deals',
			statuses: ['open', 'won'],
			properties: [{ name: 'Value', type: 'number' }],
		})
		expect(res.status).toBe(201)
		const after = await settingsNow()
		expect(after.statuses?.deals).toEqual(['open', 'won'])
		expect(after.field_definitions?.deals).toEqual([
			{ name: 'Value', type: 'number', required: false },
		])
	})

	it('refuses a name that clashes with an existing or built-in type', async () => {
		expect((await post(ownerKey, { name: 'Task' })).status).toBe(409)
		expect((await post(ownerKey, { name: 'Contact' })).status).toBe(409)
		expect((await post(ownerKey, { name: 'Products' })).status).toBe(201)
		const again = await post(ownerKey, { name: 'products' })
		expect(again.status).toBe(409)
		expect(
			Object.keys((await settingsNow()).statuses ?? {}).filter((t) => t === 'products'),
		).toHaveLength(1)
	})

	it('says what a Products type from the Supplier watch install clashes with', async () => {
		const [row] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		const stored = (row?.settings ?? {}) as Record<string, unknown>
		const plan = planShippedExtensions(stored, [SUPPLIER_WATCH_PRODUCTS_EXTENSION])
		expect(plan?.added).toEqual(['products'])
		await db
			.update(workspaces)
			.set({ settings: { ...stored, ...plan?.patch } })
			.where(eq(workspaces.id, workspaceId))

		const res = await post(ownerKey, { name: 'Products' })
		expect(res.status).toBe(409)
		const { error } = (await res.json()) as { error: { message: string } }
		expect(error.message).toContain('An item type called Products already exists.')
		expect(error.message).toContain('the Products extension')
		expect(error.message).toContain('choose another name')
	})

	it('has a Supplier watch install skip its Products type when Products was added by hand', async () => {
		expect((await post(ownerKey, { name: 'Products' })).status).toBe(201)
		const [row] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		const plan = planShippedExtensions((row?.settings ?? {}) as Record<string, unknown>, [
			SUPPLIER_WATCH_PRODUCTS_EXTENSION,
		])
		expect(plan).toBeNull()
	})

	it('turns away a viewer, a member and an agent, and writes nothing', async () => {
		const before = await settingsNow()
		for (const key of [viewerKey, memberKey, agentKey]) {
			const res = await post(key, { name: 'Products' })
			expect(res.status).toBe(403)
			const { error } = (await res.json()) as { error: { message: string } }
			expect(error.message).toContain('owner or admin')
			expect(error.message).toContain('Ask an owner or admin')
		}
		expect(await settingsNow()).toEqual(before)
	})

	it('answers 404 to someone outside the workspace', async () => {
		const stranger = await insertActor(db, { name: 'Stranger' })
		const res = await post(stranger.apiKey, { name: 'Products' })
		expect(res.status).toBe(404)
	})

	it('rejects an enum property with no values', async () => {
		const res = await post(ownerKey, {
			name: 'Products',
			properties: [{ name: 'Tier', type: 'enum' }],
		})
		expect(res.status).toBe(400)
	})

	it('keeps both types when two are added at the same time', async () => {
		const [a, b] = await Promise.all([
			post(ownerKey, { name: 'Products' }),
			post(adminKey, { name: 'Invoices' }),
		])
		expect([a.status, b.status]).toEqual([201, 201])
		const after = await settingsNow()
		expect(Object.keys(after.statuses ?? {})).toEqual(
			expect.arrayContaining(['products', 'invoices']),
		)
		expect(Object.keys(after.custom_extensions ?? {}).sort()).toEqual(['invoices', 'products'])
	})

	it('adds a new row with no statuses stored without wiping the built-in types', async () => {
		await db.update(workspaces).set({ settings: {} }).where(eq(workspaces.id, workspaceId))
		const res = await post(ownerKey, { name: 'Products' })
		expect(res.status).toBe(201)
		const after = await settingsNow()
		expect(after.statuses?.task).toBeDefined()
		expect(after.statuses?.products).toEqual(['new', 'active', 'done'])
	})
})
