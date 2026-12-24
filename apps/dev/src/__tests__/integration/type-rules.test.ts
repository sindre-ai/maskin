import { OpenAPIHono } from '@hono/zod-openapi'
import { authMiddleware } from '@maskin/auth'
import { relationships, workspaceMembers, workspaces } from '@maskin/db/schema'
import { DEFAULT_FIELD_CAP, workspaceSettingsSchema } from '@maskin/shared'
import { eq } from 'drizzle-orm'
import { insertActor, insertObject, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db } from './global-setup'

const { default: workspacesRoutes } = await import('../../routes/workspaces')
const { default: relationshipsRoutes } = await import('../../routes/relationships')
const { default: objectsRoutes } = await import('../../routes/objects')

function createApp() {
	const app = new OpenAPIHono()
	app.use('*', authMiddleware(db, { cacheTtlMs: 0 }))
	app.use('*', async (c, next) => {
		c.set('db' as never, db as never)
		await next()
	})
	app.route('/api/workspaces', workspacesRoutes as never)
	app.route('/api/relationships', relationshipsRoutes as never)
	app.route('/api/objects', objectsRoutes as never)
	return app
}

const fields = (n: number) =>
	Array.from({ length: n }, (_, i) => ({ name: `field_${i}`, type: 'text', required: false }))

describe('type rules: field limit and allowed links', () => {
	let workspaceId: string
	let ownerId: string
	let ownerKey: string
	let memberKey: string

	beforeEach(async () => {
		const owner = await insertActor(db, { name: 'Owner' })
		ownerId = owner.id
		ownerKey = owner.apiKey
		const ws = await insertWorkspace(db, owner.id)
		workspaceId = ws.id
		const member = await insertActor(db, { name: 'Member' })
		await db.insert(workspaceMembers).values({ workspaceId, actorId: member.id, role: 'member' })
		memberKey = member.apiKey
	})

	const headers = (key: string) => ({
		Authorization: `Bearer ${key}`,
		'x-workspace-id': workspaceId,
	})

	const patchSettings = (key: string, settings: Record<string, unknown>) =>
		createApp().request(
			jsonRequest('PATCH', `/api/workspaces/${workspaceId}`, { settings }, headers(key)),
		)

	const storedSettings = async () => {
		const [row] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
		return (row?.settings ?? {}) as Record<string, unknown>
	}

	describe('field limit', () => {
		it('accepts fields up to the default limit and refuses the next one, naming the limit', async () => {
			const ok = await patchSettings(ownerKey, {
				field_definitions: { task: fields(DEFAULT_FIELD_CAP) },
			})
			expect(ok.status).toBe(200)

			const refused = await patchSettings(ownerKey, {
				field_definitions: { task: fields(DEFAULT_FIELD_CAP + 1) },
			})
			expect(refused.status).toBe(400)
			const { error } = (await refused.json()) as { error: { message: string } }
			expect(error.message).toContain(`task can have at most ${DEFAULT_FIELD_CAP} fields`)
			const stored = (await storedSettings()).field_definitions as Record<string, unknown[]>
			expect(stored.task).toHaveLength(DEFAULT_FIELD_CAP)
		})

		it('lets a type already over the limit keep its fields and refuses to add one', async () => {
			// A row written before the limit existed: set directly, as old data is.
			const before = await storedSettings()
			await db
				.update(workspaces)
				.set({ settings: { ...before, field_definitions: { contact: fields(20) } } })
				.where(eq(workspaces.id, workspaceId))

			const keep = await patchSettings(ownerKey, { field_definitions: { contact: fields(20) } })
			expect(keep.status).toBe(200)
			const add = await patchSettings(ownerKey, { field_definitions: { contact: fields(21) } })
			expect(add.status).toBe(400)
			const remove = await patchSettings(ownerKey, { field_definitions: { contact: fields(19) } })
			expect(remove.status).toBe(200)
		})

		it('uses the limit saved for the type, including one raised in the same save', async () => {
			const raised = await patchSettings(ownerKey, {
				type_rules: { task: { field_cap: 20 } },
				field_definitions: { task: fields(18) },
			})
			expect(raised.status).toBe(200)

			const lowered = await patchSettings(ownerKey, { type_rules: { task: { field_cap: 3 } } })
			expect(lowered.status).toBe(200)
			const over = await patchSettings(ownerKey, { field_definitions: { task: fields(19) } })
			expect(over.status).toBe(400)
		})
	})

	describe('type settings', () => {
		it('saves description, agent rule, limit and allowed links, and the row still parses', async () => {
			const rules = {
				supplier_part: {
					description: 'A part we buy from a supplier.',
					agent_rule: 'Log the supplier before the part.',
					field_cap: 8,
					allowed_link_types: ['company'],
				},
			}
			const res = await patchSettings(ownerKey, { type_rules: rules })
			expect(res.status).toBe(200)
			const stored = await storedSettings()
			expect(stored.type_rules).toEqual(rules)
			expect(workspaceSettingsSchema.partial().safeParse(stored).success).toBe(true)
		})

		it('turns a plain member away from changing a type rule, and writes nothing', async () => {
			const res = await patchSettings(memberKey, { type_rules: { task: { field_cap: 3 } } })
			expect(res.status).toBe(403)
			expect((await storedSettings()).type_rules).toBeUndefined()
		})

		it('refuses a new custom type whose properties are past the default limit', async () => {
			const properties = Array.from({ length: DEFAULT_FIELD_CAP + 1 }, (_, i) => ({
				name: `p${i}`,
				type: 'text',
			}))
			const res = await createApp().request(
				jsonRequest(
					'POST',
					`/api/workspaces/${workspaceId}/item-types`,
					{ name: 'Wide type', properties },
					headers(ownerKey),
				),
			)
			expect(res.status).toBe(400)
			expect(((await storedSettings()).custom_extensions ?? {}) as object).not.toHaveProperty(
				'wide_type',
			)
		})
	})

	describe('allowed links', () => {
		const link = (key: string, sourceId: string, targetId: string, type: string) =>
			createApp().request(
				jsonRequest(
					'POST',
					'/api/relationships',
					{
						source_type: 'object',
						source_id: sourceId,
						target_type: 'object',
						target_id: targetId,
						type,
					},
					headers(key),
				),
			)

		it('refuses a link to a type off the source list, allows one on it, and exempts system links', async () => {
			await patchSettings(ownerKey, { type_rules: { task: { allowed_link_types: ['bet'] } } })
			const task = await insertObject(db, workspaceId, ownerId, { type: 'task', status: 'todo' })
			const bet = await insertObject(db, workspaceId, ownerId, { type: 'bet', status: 'active' })
			const insight = await insertObject(db, workspaceId, ownerId, {
				type: 'insight',
				status: 'new',
			})
			if (!task || !bet || !insight) throw new Error('seed failed')

			const refused = await link(ownerKey, task.id, insight.id, 'relates_to')
			expect(refused.status).toBe(400)
			const { error } = (await refused.json()) as { error: { message: string } }
			expect(error.message).toBe('link from task to insight not allowed, allowed: bet')

			expect((await link(ownerKey, task.id, bet.id, 'relates_to')).status).toBe(201)
			// The rule belongs to the source type: an insight may still link to a task.
			expect((await link(ownerKey, insight.id, task.id, 'relates_to')).status).toBe(201)
			expect((await link(ownerKey, task.id, insight.id, 'attached')).status).toBe(201)
		})

		it('refuses a link past the list in bulk update add_edges and writes nothing', async () => {
			await patchSettings(ownerKey, { type_rules: { task: { allowed_link_types: ['bet'] } } })
			const task = await insertObject(db, workspaceId, ownerId, { type: 'task', status: 'todo' })
			const bet = await insertObject(db, workspaceId, ownerId, { type: 'bet', status: 'active' })
			const insight = await insertObject(db, workspaceId, ownerId, {
				type: 'insight',
				status: 'new',
			})
			if (!task || !bet || !insight) throw new Error('seed failed')
			const bulk = (targetId: string) =>
				createApp().request(
					jsonRequest(
						'POST',
						'/api/objects/bulk-update',
						{ ids: [task.id], add_edges: [{ type: 'relates_to', target_id: targetId }] },
						headers(ownerKey),
					),
				)

			const refused = await bulk(insight.id)
			expect(refused.status).toBe(400)
			const { error } = (await refused.json()) as { error: { message: string } }
			expect(error.message).toBe('link from task to insight not allowed, allowed: bet')
			expect(await db.select().from(relationships)).toHaveLength(0)

			expect((await bulk(bet.id)).status).toBe(200)
			expect(await db.select().from(relationships)).toHaveLength(1)
		})

		it('allows any link when no list is set', async () => {
			const task = await insertObject(db, workspaceId, ownerId, { type: 'task', status: 'todo' })
			const insight = await insertObject(db, workspaceId, ownerId, {
				type: 'insight',
				status: 'new',
			})
			if (!task || !insight) throw new Error('seed failed')
			expect((await link(ownerKey, task.id, insight.id, 'relates_to')).status).toBe(201)
		})
	})
})

describe('type rules: knowledge confidence and category', () => {
	let workspaceId: string
	let key: string

	beforeEach(async () => {
		const owner = await insertActor(db, { name: 'Owner' })
		key = owner.apiKey
		const ws = await insertWorkspace(db, owner.id, {
			settings: {
				enabled_modules: ['work', 'knowledge'],
				display_names: { knowledge: 'Knowledge' },
				statuses: { knowledge: ['draft', 'validated', 'deprecated'] },
				field_definitions: {},
				relationship_types: ['relates_to'],
			},
		})
		workspaceId = ws.id
	})

	const headers = () => ({ Authorization: `Bearer ${key}`, 'x-workspace-id': workspaceId })

	const create = (metadata: Record<string, unknown>) =>
		createApp().request(
			jsonRequest(
				'POST',
				'/api/objects',
				{ type: 'knowledge', title: 'A page', status: 'draft', metadata },
				headers(),
			),
		)

	it('saves a confidence that carries a reason', async () => {
		const res = await create({ summary: 'ok', confidence: 'medium: read live' })
		expect(res.status).toBe(201)
		const body = (await res.json()) as { metadata: Record<string, unknown> }
		expect(body.metadata.confidence).toBe('medium: read live')
	})

	it('saves category "product" as "Product", on create and on update', async () => {
		const res = await create({ summary: 'ok', category: 'product' })
		expect(res.status).toBe(201)
		const body = (await res.json()) as { id: string; metadata: Record<string, unknown> }
		expect(body.metadata.category).toBe('Product')

		const patched = await createApp().request(
			jsonRequest(
				'PATCH',
				`/api/objects/${body.id}`,
				{ metadata: { category: 'how-we-sell' } },
				headers(),
			),
		)
		expect(patched.status).toBe(200)
		const after = (await patched.json()) as { metadata: Record<string, unknown> }
		expect(after.metadata.category).toBe('How we sell')
	})

	it('refuses category "Workspace" and lists the allowed values', async () => {
		const res = await create({ summary: 'ok', category: 'Workspace' })
		expect(res.status).toBe(400)
		const body = (await res.json()) as { error: { message: string } }
		expect(body.error.message).toContain('category must be one of')
		expect(body.error.message).toContain('Product')
	})
})
