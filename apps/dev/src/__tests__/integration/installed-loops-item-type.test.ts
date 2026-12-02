import { randomUUID } from 'node:crypto'
import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { marketplaceLoopItems, marketplaceLoops, workspaces } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApiError, formatZodError } from '../../lib/errors'
import { AgentStorageManager } from '../../services/agent-storage'
import { insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId, sql as rawSql } from './global-setup'

const { default: installedLoopsRoutes } = await import('../../routes/installed-loops')

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		agentStorage: AgentStorageManager
	}
}

function createMemoryStorage(): StorageProvider {
	const store = new Map<string, Buffer>()
	return {
		async put(key, data) {
			store.set(key, Buffer.isBuffer(data) ? data : Buffer.from(data as Uint8Array))
		},
		async get(key) {
			const buf = store.get(key)
			if (!buf) throw new Error(`Not found: ${key}`)
			return buf
		},
		async list(prefix) {
			return [...store.keys()].filter((k) => k.startsWith(prefix))
		},
		async listWithMetadata(prefix) {
			return [...store.entries()]
				.filter(([k]) => k.startsWith(prefix))
				.map(([key, buf]) => ({ key, size: buf.length }))
		},
		async delete(key) {
			store.delete(key)
		},
		async exists(key) {
			return store.has(key)
		},
		async ensureBucket() {
			// no-op
		},
	}
}

function makeApp(actorId: string) {
	const app = new OpenAPIHono<Env>({
		defaultHook: (result, c) => {
			if (!result.success) {
				return c.json(
					createApiError(
						'VALIDATION_ERROR',
						'Request validation failed',
						formatZodError(result.error),
					),
					400,
				)
			}
			return undefined
		},
	})
	const agentStorage = new AgentStorageManager(createMemoryStorage(), db)
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		c.set('actorType', 'human')
		c.set('agentStorage', agentStorage)
		await next()
	})
	app.route('/api/installed-loops', installedLoopsRoutes)
	return app
}

type Settings = {
	statuses: Record<string, string[]>
	display_names: Record<string, string>
	field_definitions: Record<string, unknown[]>
	custom_extensions: Record<string, unknown>
}

const PRODUCTS_TYPE = {
	name: 'Products',
	statuses: ['tracking', 'switching', 'dropped'],
	properties: [{ name: 'Supplier', type: 'text' as const }],
}

async function seedLoop(name: string, itemType?: typeof PRODUCTS_TYPE) {
	const [loop] = await db
		.insert(marketplaceLoops)
		.values({
			name,
			slug: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${randomUUID()}`,
			description: `${name} flow`,
			version: '1.0.0',
			useCase: 'growth',
			loopSettings: itemType ? { itemType } : null,
		})
		.returning()
	if (!loop) throw new Error('marketplace_loops insert returned no row')
	await db.insert(marketplaceLoopItems).values({
		loopId: loop.id,
		itemType: 'actor',
		sourceItemId: randomUUID(),
		itemSnapshot: {
			type: 'agent',
			name: `${name} agent`,
			description: 'Test agent',
			systemPrompt: 'Be helpful.',
			llmProvider: 'anthropic',
			llmConfig: {},
			tools: {},
		},
	})
	return loop
}

async function install(app: ReturnType<typeof makeApp>, loopId: string, workspaceId: string) {
	const res = await app.request(
		jsonRequest('POST', '/api/installed-loops', { loopId, workspaceId }),
	)
	return res.status
}

async function readSettings(workspaceId: string) {
	const [row] = await db
		.select({ settings: workspaces.settings })
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
	return row?.settings as Settings
}

describe('Flow install adds the item type the flow ships', () => {
	let workspaceId: string
	let actorId: string

	beforeEach(async () => {
		await rawSql`TRUNCATE marketplace_loops, marketplace_loop_items CASCADE`
		await rawSql`TRUNCATE installed_loops CASCADE`
		actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		workspaceId = ws.id
	})

	it('a fresh workspace has the type enabled right after install, and a second install changes nothing', async () => {
		const app = makeApp(actorId)
		const first = await seedLoop('Supplier flow', PRODUCTS_TYPE)
		expect(await install(app, first.id, workspaceId)).toBe(201)

		const after = await readSettings(workspaceId)
		expect(after.statuses.products).toEqual(['tracking', 'switching', 'dropped'])
		expect(after.display_names.products).toBe('Products')
		expect(after.field_definitions.products).toHaveLength(1)
		expect(after.custom_extensions.products).toEqual({
			name: 'Products',
			types: ['products'],
			enabled: true,
		})
		// The built-in types keep their statuses.
		expect(after.statuses.task).toEqual(['todo', 'in_progress', 'done', 'blocked'])

		// A second flow that ships the same type leaves the settings exactly as they are.
		const second = await seedLoop('Other supplier flow', PRODUCTS_TYPE)
		expect(await install(app, second.id, workspaceId)).toBe(201)
		expect(await readSettings(workspaceId)).toEqual(after)
	})

	it('a workspace that already has a product type is left as is', async () => {
		const [row] = await db
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
		const withProduct = {
			...(row?.settings as Settings),
			statuses: {
				...(row?.settings as Settings).statuses,
				product: ['idea', 'live'],
			},
			display_names: {
				...(row?.settings as Settings).display_names,
				product: 'Product',
			},
		}
		await db.update(workspaces).set({ settings: withProduct }).where(eq(workspaces.id, workspaceId))

		const loop = await seedLoop('Supplier flow', PRODUCTS_TYPE)
		expect(await install(makeApp(actorId), loop.id, workspaceId)).toBe(201)

		expect(await readSettings(workspaceId)).toEqual(withProduct)
	})

	it('a flow that ships no type leaves the settings alone', async () => {
		const before = await readSettings(workspaceId)
		const loop = await seedLoop('Plain flow')
		expect(await install(makeApp(actorId), loop.id, workspaceId)).toBe(201)
		expect(await readSettings(workspaceId)).toEqual(before)
	})
})
