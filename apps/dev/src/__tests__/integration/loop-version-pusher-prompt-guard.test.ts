import { randomUUID } from 'node:crypto'
import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	actors,
	installedLoops,
	marketplaceLoopItems,
	marketplaceLoops,
	workspaceMembers,
} from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { and, eq, sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// global-setup already loads lib/sentry (through llm-routing) with the real client before this file
// registers its mock, so the app modules below are re-imported after resetModules to pick it up.
const { captureMessage } = vi.hoisted(() => ({ captureMessage: vi.fn() }))

vi.mock('@sentry/node', () => ({
	init: vi.fn(),
	captureException: vi.fn(),
	captureMessage,
	addBreadcrumb: vi.fn(),
	setUser: vi.fn(),
	setTag: vi.fn(),
}))

import { createApiError, formatZodError } from '../../lib/errors'
import { AgentStorageManager } from '../../services/agent-storage'
import { insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId, sql as rawSql } from './global-setup'

vi.resetModules()
const { default: installedLoopsRoutes } = await import('../../routes/installed-loops')
const { LoopVersionPusher } = await import('../../services/loop-version-pusher')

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

type ActorItem = { sourceItemId: string; snapshot: Record<string, unknown> }
type TriggerItem = { sourceItemId: string; snapshot: Record<string, unknown> }

/**
 * Seed a marketplace loop from bare source items. Returns the loop row plus
 * the source actor/trigger ids referenced by the caller's items.
 */
async function seedMarketplaceLoop(opts: {
	name: string
	version?: string
	actorItems: ActorItem[]
	triggerItems?: TriggerItem[]
}) {
	const [loop] = await db
		.insert(marketplaceLoops)
		.values({
			name: opts.name,
			slug: `${opts.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${randomUUID()}`,
			description: `${opts.name} loop`,
			version: opts.version ?? '1.0.0',
			useCase: 'growth',
		})
		.returning()
	if (!loop) throw new Error('marketplace_loops insert returned no row')

	const items = [
		...opts.actorItems.map((a) => ({
			loopId: loop.id,
			itemType: 'actor' as const,
			sourceItemId: a.sourceItemId,
			itemSnapshot: a.snapshot,
		})),
		...(opts.triggerItems ?? []).map((t) => ({
			loopId: loop.id,
			itemType: 'trigger' as const,
			sourceItemId: t.sourceItemId,
			itemSnapshot: t.snapshot,
		})),
	]
	await db.insert(marketplaceLoopItems).values(items)
	return loop
}

/** Count actor rows in the workspace provisioned from a given marketplace source item. */
async function countActorsFromSourceItem(workspaceId: string, sourceItemId: string) {
	const rows = await db
		.select({ id: actors.id })
		.from(actors)
		.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				sql`${actors.metadata}->>'source_item_id' = ${sourceItemId}`,
			),
		)
	return rows
}

async function install(app: ReturnType<typeof makeApp>, loopId: string, workspaceId: string) {
	const res = await app.request(
		jsonRequest('POST', '/api/installed-loops', { loopId, workspaceId }),
	)
	return { status: res.status, body: (await res.json()) as { provisioned: { actors: number } } }
}

const AGENT_SNAPSHOT = {
	type: 'agent',
	name: 'Shared Agent',
	description: 'Bundled in more than one loop',
	systemPrompt: 'Be helpful.',
	llmProvider: 'anthropic',
	llmConfig: {},
	tools: {},
} as const

async function findActor(workspaceId: string, sourceItemId: string) {
	const [row] = await db
		.select({
			id: actors.id,
			name: actors.name,
			description: actors.description,
			systemPrompt: actors.systemPrompt,
		})
		.from(actors)
		.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				sql`${actors.metadata}->>'source_item_id' = ${sourceItemId}`,
			),
		)
	return row
}

const LONG_PROMPT = 'You are a diligent analyst. '.repeat(20)

const BASE_SNAPSHOT = {
	type: 'agent',
	name: 'Analyst',
	description: 'Digs into signal.',
	systemPrompt: LONG_PROMPT,
	llmProvider: 'anthropic',
	llmConfig: {},
	tools: {},
} as const

function newPusher() {
	return new LoopVersionPusher(db, new AgentStorageManager(createMemoryStorage(), db), 60_000)
}

async function publishV2(loopId: string, sourceItemId: string, snapshot: Record<string, unknown>) {
	await db.update(marketplaceLoops).set({ version: '2.0.0' }).where(eq(marketplaceLoops.id, loopId))
	await db
		.update(marketplaceLoopItems)
		.set({ itemSnapshot: snapshot })
		.where(
			and(
				eq(marketplaceLoopItems.loopId, loopId),
				eq(marketplaceLoopItems.sourceItemId, sourceItemId),
			),
		)
}

describe('Loop version pusher system prompt guard', () => {
	let workspaceId: string
	let actorId: string

	beforeEach(async () => {
		await rawSql`TRUNCATE marketplace_loops, marketplace_loop_items CASCADE`
		await rawSql`TRUNCATE installed_loops CASCADE`
		actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		if (!ws) throw new Error('workspace insert returned no row')
		workspaceId = ws.id
		captureMessage.mockClear()
	})

	it('keeps the saved prompt on a locked install update when the catalog copy has none, still writes the other fields, and raises one Sentry issue', async () => {
		const sourceActorId = randomUUID()
		const loop = await seedMarketplaceLoop({
			name: 'Locked install loop',
			actorItems: [{ sourceItemId: sourceActorId, snapshot: BASE_SNAPSHOT }],
		})
		const app = makeApp(actorId)
		expect((await install(app, loop.id, workspaceId)).status).toBe(201)
		const before = await findActor(workspaceId, sourceActorId)
		expect(before?.systemPrompt).toBe(LONG_PROMPT)

		await publishV2(loop.id, sourceActorId, {
			...BASE_SNAPSHOT,
			name: 'Analyst v2',
			description: 'Digs into signal (v2).',
			systemPrompt: null,
		})
		await newPusher().tick()

		const after = await findActor(workspaceId, sourceActorId)
		expect(after?.systemPrompt).toBe(LONG_PROMPT)
		expect(after?.name).toBe('Analyst v2')
		expect(after?.description).toBe('Digs into signal (v2).')

		expect(captureMessage).toHaveBeenCalledTimes(1)
		const [event, hint] = captureMessage.mock.calls[0] ?? []
		expect(event).toBe('system_prompt_corruption_prevented')
		expect(hint).toMatchObject({
			level: 'warning',
			extra: expect.objectContaining({
				cause: 'null_write',
				writePath: 'loop_version_pusher_locked_install',
				actorId: before?.id,
				workspaceId,
				previousLength: LONG_PROMPT.length,
				attemptedLength: 0,
			}),
		})

		// The install still moved to the new version: a field skip, not a skipped tick.
		const [installRow] = await db
			.select({ installedVersion: installedLoops.installedVersion })
			.from(installedLoops)
			.where(eq(installedLoops.sourceLoopId, loop.id))
		expect(installRow?.installedVersion).toBe('2.0.0')
	})

	it('keeps the saved prompt when another flow reuses the agent and the catalog copy has none', async () => {
		const ownActorId = randomUUID()
		const sharedSourceActorId = randomUUID()
		const loopA = await seedMarketplaceLoop({
			name: 'Loop A',
			actorItems: [{ sourceItemId: ownActorId, snapshot: BASE_SNAPSHOT }],
		})
		const loopB = await seedMarketplaceLoop({
			name: 'Loop B',
			actorItems: [{ sourceItemId: sharedSourceActorId, snapshot: BASE_SNAPSHOT }],
		})
		const app = makeApp(actorId)
		await install(app, loopA.id, workspaceId)
		await install(app, loopB.id, workspaceId)
		const before = await findActor(workspaceId, sharedSourceActorId)
		expect(before?.systemPrompt).toBe(LONG_PROMPT)

		// Loop A v2 adds the shared agent with no prompt: the push reuses Loop B's row.
		await db
			.update(marketplaceLoops)
			.set({ version: '2.0.0' })
			.where(eq(marketplaceLoops.id, loopA.id))
		await db.insert(marketplaceLoopItems).values({
			loopId: loopA.id,
			itemType: 'actor',
			sourceItemId: sharedSourceActorId,
			itemSnapshot: { ...BASE_SNAPSHOT, name: 'Analyst v2 dedup', systemPrompt: null },
		})
		await newPusher().tick()

		const after = await findActor(workspaceId, sharedSourceActorId)
		expect(after?.id).toBe(before?.id)
		expect(after?.systemPrompt).toBe(LONG_PROMPT)
		expect(after?.name).toBe('Analyst v2 dedup')

		const dedupCalls = captureMessage.mock.calls.filter(
			([evt, hint]) =>
				evt === 'system_prompt_corruption_prevented' &&
				(hint as { extra?: { writePath?: string } } | undefined)?.extra?.writePath ===
					'loop_version_pusher_dedup',
		)
		expect(dedupCalls).toHaveLength(1)
		expect(dedupCalls[0]?.[1]).toMatchObject({
			extra: expect.objectContaining({
				cause: 'null_write',
				actorId: before?.id,
				previousLength: LONG_PROMPT.length,
			}),
		})
	})

	it('compares against the live prompt, not the installed snapshot, after a manual edit', async () => {
		const sourceActorId = randomUUID()
		const loop = await seedMarketplaceLoop({
			name: 'Manual edit loop',
			actorItems: [{ sourceItemId: sourceActorId, snapshot: BASE_SNAPSHOT }],
		})
		await install(makeApp(actorId), loop.id, workspaceId)
		const before = await findActor(workspaceId, sourceActorId)
		if (!before) throw new Error('expected the installed actor row')
		const editedPrompt = 'Edited by the owner after install.'
		await db.update(actors).set({ systemPrompt: editedPrompt }).where(eq(actors.id, before.id))

		await publishV2(loop.id, sourceActorId, { ...BASE_SNAPSHOT, systemPrompt: null })
		await newPusher().tick()

		const after = await findActor(workspaceId, sourceActorId)
		expect(after?.systemPrompt).toBe(editedPrompt)
		expect(captureMessage).toHaveBeenCalledTimes(1)
		expect(captureMessage.mock.calls[0]?.[1]).toMatchObject({
			extra: expect.objectContaining({ previousLength: editedPrompt.length }),
		})
	})

	it('still writes a shorter non-empty catalog prompt and raises nothing', async () => {
		const sourceActorId = randomUUID()
		const loop = await seedMarketplaceLoop({
			name: 'Shrink loop',
			actorItems: [{ sourceItemId: sourceActorId, snapshot: BASE_SNAPSHOT }],
		})
		await install(makeApp(actorId), loop.id, workspaceId)

		await publishV2(loop.id, sourceActorId, { ...BASE_SNAPSHOT, systemPrompt: 'Be concise.' })
		await newPusher().tick()

		const after = await findActor(workspaceId, sourceActorId)
		expect(after?.systemPrompt).toBe('Be concise.')
		expect(captureMessage).not.toHaveBeenCalled()
	})
})
