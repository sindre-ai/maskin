import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	events,
	actors,
	installedLoops,
	marketplaceLoops,
	objects,
	relationships,
	triggers,
	workspaceMembers,
	workspaces,
} from '@maskin/db/schema'
import { readLoopViews } from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { and, eq, inArray } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { seedMarketplaceLoops } from '../../lib/dev-bootstrap'
import { createApiError, formatZodError } from '../../lib/errors'
import { readLoopSettings } from '../../lib/marketplace-loops/loop-settings'
import { AgentStorageManager } from '../../services/agent-storage'
import { provisionLoopChecklist } from '../../services/loop-checklist-provisioning'
import { bootstrapDefaultAgents } from '../../services/workspace-bootstrap'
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
		storageProvider: StorageProvider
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
	const storage = createMemoryStorage()
	const agentStorage = new AgentStorageManager(storage, db)
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		c.set('actorType', 'human')
		c.set('agentStorage', agentStorage)
		c.set('storageProvider', storage)
		await next()
	})
	app.route('/api/installed-loops', installedLoopsRoutes)
	return app
}

// End-to-end coverage of the marketplace install path for every seeded loop
// bundle (the ones dev-bootstrap.ts publishes on startup) — the exact path a
// user hits from the marketplace detail view's Install button. This is the
// regression gate for the "bundle install 500s on the first seeded loop" bug:
// each seeded bundle must install into a fresh workspace and return 201.
describe('Marketplace install — seeded bundle end-to-end', () => {
	let seededLoops: Array<{ id: string; slug: string; name: string; loopSettings: unknown }>

	beforeAll(async () => {
		await rawSql`TRUNCATE marketplace_loops, marketplace_loop_items CASCADE`
		await seedMarketplaceLoops(db)
		seededLoops = await db
			.select({
				id: marketplaceLoops.id,
				slug: marketplaceLoops.slug,
				name: marketplaceLoops.name,
				loopSettings: marketplaceLoops.loopSettings,
			})
			.from(marketplaceLoops)
		if (seededLoops.length === 0) throw new Error('expected seeded marketplace loops')
	})

	beforeEach(async () => {
		await rawSql`TRUNCATE installed_loops CASCADE`
	})

	// Seeded slugs come from packages/shared/src/constants (matches
	// dev-bootstrap.ts's MARKETPLACE_SEED_CONFIGS). Naming the slug in the test
	// title (not just the DB row) means a CI failure names the exact bundle
	// that broke rather than a generic "install failed" line.
	const BUNDLE_SLUGS = [
		'market-competitor-watch-loop',
		'product-discovery-loop',
		'meeting-loop',
		'presentation-designer',
		'product-release-loop',
		'product-delivery-loop',
		'customer-voice-loop',
		'content-marketing-loop',
		'knowledge-wiki-loop',
		'product-usage-loop',
		'accounting-loop',
		'signal-intake-flow',
		'supplier-watch-loop',
		'packaging-compliance-loop',
	] as const

	for (const slug of BUNDLE_SLUGS) {
		it(`installs the ${slug} bundle into a fresh workspace`, async () => {
			const actorId = getTestActorId()
			const ws = await insertWorkspace(db, actorId)
			if (!ws) throw new Error('workspace insert returned no row')
			// Match the real UI path: `POST /api/actors` seeds every fresh
			// workspace with the built-in default agents + their bundled skills
			// (workspace-context, maskin-voice, deep-research, …). A bundle
			// install then has to reconcile skill-name collisions against those
			// existing rows — the exact scenario the failing e2e run hit.
			const agentStorage = new AgentStorageManager(createMemoryStorage(), db)
			await bootstrapDefaultAgents(db, agentStorage, ws.id, actorId)

			const loop = seededLoops.find((l) => l.slug === slug)
			if (!loop) throw new Error(`seeded loop ${slug} not found`)

			const app = makeApp(actorId)
			const res = await app.request(
				jsonRequest('POST', '/api/installed-loops', {
					loopId: loop.id,
					workspaceId: ws.id,
				}),
			)

			if (res.status !== 201) {
				const body = await res.text()
				throw new Error(`install of ${slug} returned ${res.status}: ${body}`)
			}
			const body = (await res.json()) as {
				id: string
				objectId: string | null
				provisioned: { actors: number; triggers: number; skills: number; integrations: number }
			}
			expect(body.id).toBeTruthy()
			expect(
				body.provisioned.actors + body.provisioned.triggers + body.provisioned.skills,
			).toBeGreaterThan(0)

			if (slug === 'presentation-designer') {
				// An agent-only listing installs the agent and its skills, with no flow page and no triggers.
				expect(body.objectId).toBeNull()
				expect(body.provisioned.actors).toBe(1)
				expect(body.provisioned.triggers).toBe(0)
				const [agent] = await db
					.select({ id: actors.id })
					.from(actors)
					.where(eq(actors.name, 'Presentation Designer'))
				expect(agent).toBeTruthy()
				return
			}

			expect(body.objectId).toBeTruthy()

			// A bundle that ships custom views leaves their tabs on the loop page.
			const [loopObject] = await db
				.select({ metadata: objects.metadata })
				.from(objects)
				.where(eq(objects.id, body.objectId as string))
			const tabs = readLoopViews(loopObject?.metadata as Record<string, unknown>).map((v) => v.name)
			expect(tabs).toEqual(
				slug === 'product-discovery-loop'
					? ['Radar', 'Learning', 'Briefing', 'Opportunities', 'Opportunity shortlist', 'Pipeline']
					: slug === 'customer-voice-loop'
						? ['Results']
						: slug === 'content-marketing-loop'
							? ['Calendar', 'Ideas', 'Results']
							: slug === 'product-usage-loop'
								? ['Dashboard', 'Health']
								: slug === 'knowledge-wiki-loop'
									? ['Results', 'Strategic context']
									: slug === 'workspace-improvements-loop'
										? ['Results']
										: [],
			)
		})
	}

	// The fold-in trigger links each new page into the flow by the flow's name, so the installed flow
	// must carry exactly that name, and the targets the weekly prune recounts must be on it.
	it('installs the knowledge-wiki-loop flow under the name its triggers look it up by', async () => {
		const actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		if (!ws) throw new Error('workspace insert returned no row')
		const agentStorage = new AgentStorageManager(createMemoryStorage(), db)
		await bootstrapDefaultAgents(db, agentStorage, ws.id, actorId)

		const loop = seededLoops.find((l) => l.slug === 'knowledge-wiki-loop')
		if (!loop) throw new Error('seeded loop knowledge-wiki-loop not found')

		const res = await makeApp(actorId).request(
			jsonRequest('POST', '/api/installed-loops', { loopId: loop.id, workspaceId: ws.id }),
		)
		expect(res.status).toBe(201)
		const body = (await res.json()) as { objectId: string | null }
		const [flow] = await db
			.select({ title: objects.title, type: objects.type, metadata: objects.metadata })
			.from(objects)
			.where(eq(objects.id, body.objectId as string))
		expect(flow?.type).toBe('loop')
		expect(flow?.title).toBe('Knowledge Wiki')

		const meta = flow?.metadata as { trigger_ids: string[]; targets: Array<{ label: string }> }
		expect(meta.targets.map((t) => t.label)).toEqual(['Idle drafts', 'Stale pages'])

		const rows = await db
			.select({ name: triggers.name, actionPrompt: triggers.actionPrompt })
			.from(triggers)
			.where(inArray(triggers.id, meta.trigger_ids))
		expect(rows).toHaveLength(4)
		const fold = rows.find((r) => r.name === 'Fold new knowledge into the wiki')
		expect(fold?.actionPrompt).toContain(flow?.title)
		expect(fold?.actionPrompt).toContain('list_loops')
		expect(fold?.actionPrompt).toContain('in_loop')
		for (const row of rows) expect(row.actionPrompt).toContain(flow?.title)
	})

	// Supplier watch brings the Products type with it and asks for suppliers, then products, first.
	it('installs the supplier-watch-loop with the Products type and its onboarding checklist', async () => {
		const actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		if (!ws) throw new Error('workspace insert returned no row')
		const agentStorage = new AgentStorageManager(createMemoryStorage(), db)
		await bootstrapDefaultAgents(db, agentStorage, ws.id, actorId)

		const loop = seededLoops.find((l) => l.slug === 'supplier-watch-loop')
		if (!loop) throw new Error('seeded loop supplier-watch-loop not found')

		const res = await makeApp(actorId).request(
			jsonRequest('POST', '/api/installed-loops', { loopId: loop.id, workspaceId: ws.id }),
		)
		expect(res.status).toBe(201)
		const body = (await res.json()) as { objectId: string }

		const [workspace] = await db
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, ws.id))
		const settings = workspace?.settings as {
			statuses: Record<string, string[]>
			custom_extensions: Record<string, { types: string[]; enabled: boolean }>
			relationship_types: string[]
		}
		expect(settings.statuses.product).toEqual(['active', 'changing', 'end_of_life', 'archived'])
		expect(settings.custom_extensions.products).toMatchObject({ types: ['product'], enabled: true })
		expect(settings.relationship_types).toEqual(
			expect.arrayContaining(['supplied_by', 'made_from', 'described_by']),
		)

		const [flow] = await db
			.select({ title: objects.title, metadata: objects.metadata })
			.from(objects)
			.where(eq(objects.id, body.objectId))
		expect(flow?.title).toBe('Supplier watch')
		const meta = flow?.metadata as { trigger_ids: string[] }
		const rows = await db
			.select({ name: triggers.name, enabled: triggers.enabled })
			.from(triggers)
			.where(inArray(triggers.id, meta.trigger_ids))
		expect(rows).toHaveLength(3)
		expect(rows.find((r) => /^Supplier mail sweep/.test(r.name))?.enabled).toBe(false)

		const tasks = await db
			.select()
			.from(objects)
			.where(and(eq(objects.workspaceId, ws.id), eq(objects.type, 'task')))
		expect(tasks.map((t) => t.title)).toEqual(
			expect.arrayContaining([
				'Supplier Manager onboarding checklist',
				'Get supplier list',
				'Get product list or ERP and PIM link',
			]),
		)

		// Installing into a workspace that already has the type leaves it alone.
		const second = await insertWorkspace(db, actorId)
		if (!second) throw new Error('workspace insert returned no row')
		await db
			.update(workspaces)
			.set({
				settings: {
					statuses: { product: ['new', 'old'] },
					custom_extensions: { shop: { name: 'Shop', types: ['product'], enabled: true } },
				},
			})
			.where(eq(workspaces.id, second.id))
		await bootstrapDefaultAgents(db, agentStorage, second.id, actorId)
		const again = await makeApp(actorId).request(
			jsonRequest('POST', '/api/installed-loops', { loopId: loop.id, workspaceId: second.id }),
		)
		expect(again.status).toBe(201)
		const [kept] = await db
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, second.id))
		const keptSettings = kept?.settings as {
			statuses: Record<string, string[]>
			custom_extensions: Record<string, unknown>
		}
		expect(keptSettings.statuses.product).toEqual(['new', 'old'])
		expect(keptSettings.custom_extensions.products).toBeUndefined()
	})

	// The Knowledge Wiki flow ships an onboarding checklist: one parent task and one child per
	// prerequisite, driven by the installed Curator, each moved from backlog to todo.
	it('installs the knowledge-wiki-loop onboarding checklist as tasks driven by the Curator', async () => {
		const actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		if (!ws) throw new Error('workspace insert returned no row')
		const agentStorage = new AgentStorageManager(createMemoryStorage(), db)
		await bootstrapDefaultAgents(db, agentStorage, ws.id, actorId)

		const loop = seededLoops.find((l) => l.slug === 'knowledge-wiki-loop')
		if (!loop) throw new Error('seeded loop knowledge-wiki-loop not found')

		const res = await makeApp(actorId).request(
			jsonRequest('POST', '/api/installed-loops', { loopId: loop.id, workspaceId: ws.id }),
		)
		expect(res.status).toBe(201)
		const body = (await res.json()) as { objectId: string }

		const tasks = await db
			.select()
			.from(objects)
			.where(and(eq(objects.workspaceId, ws.id), eq(objects.type, 'task')))
		const parent = tasks.find((t) => t.title === 'Knowledge onboarding checklist')
		if (!parent) throw new Error('checklist parent task not found')
		const children = tasks.filter((t) => t.id !== parent.id)
		expect(children).toHaveLength(11)
		for (const task of tasks) expect(task.status).toBe('todo')

		const curatorIds = (await db.select({ id: actors.id, name: actors.name }).from(actors))
			.filter((a) => a.name === 'Knowledge Curator')
			.map((a) => a.id)
		expect(curatorIds.length).toBeGreaterThan(0)
		for (const task of tasks) expect(curatorIds).toContain(task.driver)

		const edges = await db
			.select()
			.from(relationships)
			.where(
				inArray(
					relationships.targetId,
					tasks.map((t) => t.id),
				),
			)
		const breaksInto = edges.filter((e) => e.type === 'breaks_into')
		expect(breaksInto).toHaveLength(11)
		for (const edge of breaksInto) expect(edge.sourceId).toBe(parent.id)
		const inLoop = edges.filter((e) => e.type === 'in_loop')
		expect(inLoop).toHaveLength(12)
		for (const edge of inLoop) expect(edge.sourceId).toBe(body.objectId)

		// Created at backlog, then a real move to todo, so the task triggers see both events.
		const taskEvents = await db
			.select({ action: events.action })
			.from(events)
			.where(inArray(events.entityId, [parent.id, ...children.map((c) => c.id)]))
		expect(taskEvents.filter((e) => e.action === 'created')).toHaveLength(12)
		expect(taskEvents.filter((e) => e.action === 'status_changed')).toHaveLength(12)

		// A second call for the same install creates nothing.
		const [install] = await db
			.select({ id: installedLoops.id })
			.from(installedLoops)
			.where(eq(installedLoops.objectId, body.objectId))
		const checklist = readLoopSettings(loop.loopSettings)?.checklist
		if (!install || !checklist) throw new Error('install or checklist missing')
		const again = await provisionLoopChecklist({
			db,
			workspaceId: ws.id,
			actorId,
			installId: install.id,
			loopObjectId: body.objectId,
			checklist,
			driverActorId: null,
		})
		expect(again.created).toBe(0)
		const after = await db
			.select({ id: objects.id })
			.from(objects)
			.where(and(eq(objects.workspaceId, ws.id), eq(objects.type, 'task')))
		expect(after).toHaveLength(12)
	})

	// The Competitor watch flow ships a research checklist: one parent task and eight children,
	// driven by the installed Market Researcher, each moved from backlog to todo.
	it('installs the market-competitor-watch-loop research checklist as tasks driven by the Market Researcher', async () => {
		const actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		if (!ws) throw new Error('workspace insert returned no row')
		const agentStorage = new AgentStorageManager(createMemoryStorage(), db)
		await bootstrapDefaultAgents(db, agentStorage, ws.id, actorId)

		const loop = seededLoops.find((l) => l.slug === 'market-competitor-watch-loop')
		if (!loop) throw new Error('seeded loop market-competitor-watch-loop not found')

		const res = await makeApp(actorId).request(
			jsonRequest('POST', '/api/installed-loops', { loopId: loop.id, workspaceId: ws.id }),
		)
		expect(res.status).toBe(201)
		const body = (await res.json()) as { objectId: string }

		const tasks = await db
			.select()
			.from(objects)
			.where(and(eq(objects.workspaceId, ws.id), eq(objects.type, 'task')))
		const parent = tasks.find((t) => t.title === 'Competitor research checklist')
		if (!parent) throw new Error('checklist parent task not found')
		const children = tasks.filter((t) => t.id !== parent.id)
		expect(children).toHaveLength(8)
		for (const task of tasks) expect(task.status).toBe('todo')

		const researcherIds = (await db.select({ id: actors.id, name: actors.name }).from(actors))
			.filter((a) => a.name === 'Market Researcher')
			.map((a) => a.id)
		expect(researcherIds.length).toBeGreaterThan(0)
		for (const task of tasks) expect(researcherIds).toContain(task.driver)

		const edges = await db
			.select()
			.from(relationships)
			.where(
				inArray(
					relationships.targetId,
					tasks.map((t) => t.id),
				),
			)
		const breaksInto = edges.filter((e) => e.type === 'breaks_into')
		expect(breaksInto).toHaveLength(8)
		for (const edge of breaksInto) expect(edge.sourceId).toBe(parent.id)
		const inLoop = edges.filter((e) => e.type === 'in_loop')
		expect(inLoop).toHaveLength(9)
		for (const edge of inLoop) expect(edge.sourceId).toBe(body.objectId)

		// A second call for the same install creates nothing.
		const [install] = await db
			.select({ id: installedLoops.id })
			.from(installedLoops)
			.where(eq(installedLoops.objectId, body.objectId))
		const checklist = readLoopSettings(loop.loopSettings)?.checklist
		if (!install || !checklist) throw new Error('install or checklist missing')
		const again = await provisionLoopChecklist({
			db,
			workspaceId: ws.id,
			actorId,
			installId: install.id,
			loopObjectId: body.objectId,
			checklist,
			driverActorId: null,
		})
		expect(again.created).toBe(0)
		const after = await db
			.select({ id: objects.id })
			.from(objects)
			.where(and(eq(objects.workspaceId, ws.id), eq(objects.type, 'task')))
		expect(after).toHaveLength(9)
	})

	// The Accounting flow ships a setup checklist: one parent task and six children, driven by
	// the installed Bookkeeper, each moved from backlog to todo. A second call creates nothing.
	it('installs the accounting-loop setup checklist as tasks driven by the Bookkeeper', async () => {
		const actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		if (!ws) throw new Error('workspace insert returned no row')
		const agentStorage = new AgentStorageManager(createMemoryStorage(), db)
		await bootstrapDefaultAgents(db, agentStorage, ws.id, actorId)

		const loop = seededLoops.find((l) => l.slug === 'accounting-loop')
		if (!loop) throw new Error('seeded loop accounting-loop not found')

		const res = await makeApp(actorId).request(
			jsonRequest('POST', '/api/installed-loops', { loopId: loop.id, workspaceId: ws.id }),
		)
		expect(res.status).toBe(201)
		const body = (await res.json()) as { objectId: string }

		const tasks = await db
			.select()
			.from(objects)
			.where(and(eq(objects.workspaceId, ws.id), eq(objects.type, 'task')))
		const parent = tasks.find((t) => t.title === 'Accounting setup checklist')
		if (!parent) throw new Error('checklist parent task not found')
		const children = tasks.filter((t) => t.id !== parent.id)
		expect(children).toHaveLength(6)
		for (const task of tasks) expect(task.status).toBe('todo')

		const bookkeeperIds = (await db.select({ id: actors.id, name: actors.name }).from(actors))
			.filter((a) => a.name === 'Bookkeeper')
			.map((a) => a.id)
		expect(bookkeeperIds.length).toBeGreaterThan(0)
		for (const task of tasks) expect(bookkeeperIds).toContain(task.driver)

		const edges = await db
			.select()
			.from(relationships)
			.where(
				inArray(
					relationships.targetId,
					tasks.map((t) => t.id),
				),
			)
		const breaksInto = edges.filter((e) => e.type === 'breaks_into')
		expect(breaksInto).toHaveLength(6)
		for (const edge of breaksInto) expect(edge.sourceId).toBe(parent.id)
		const inLoop = edges.filter((e) => e.type === 'in_loop')
		expect(inLoop).toHaveLength(7)
		for (const edge of inLoop) expect(edge.sourceId).toBe(body.objectId)

		const [install] = await db
			.select({ id: installedLoops.id })
			.from(installedLoops)
			.where(eq(installedLoops.objectId, body.objectId))
		const checklist = readLoopSettings(loop.loopSettings)?.checklist
		if (!install || !checklist) throw new Error('install or checklist missing')
		const again = await provisionLoopChecklist({
			db,
			workspaceId: ws.id,
			actorId,
			installId: install.id,
			loopObjectId: body.objectId,
			checklist,
			driverActorId: null,
		})
		expect(again.created).toBe(0)
		const after = await db
			.select({ id: objects.id })
			.from(objects)
			.where(and(eq(objects.workspaceId, ws.id), eq(objects.type, 'task')))
		expect(after).toHaveLength(7)
	})

	// The Accounting flow ships a Monday money briefing. An install must carry it as an enabled cron
	// trigger, aimed at the installed Bookkeeper, whose prompt finds the flow by the name Accounting.
	it('installs the accounting-loop Monday money briefing for the Bookkeeper', async () => {
		const actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		if (!ws) throw new Error('workspace insert returned no row')
		const agentStorage = new AgentStorageManager(createMemoryStorage(), db)
		await bootstrapDefaultAgents(db, agentStorage, ws.id, actorId)

		const loop = seededLoops.find((l) => l.slug === 'accounting-loop')
		if (!loop) throw new Error('seeded loop accounting-loop not found')

		const res = await makeApp(actorId).request(
			jsonRequest('POST', '/api/installed-loops', { loopId: loop.id, workspaceId: ws.id }),
		)
		expect(res.status).toBe(201)
		const body = (await res.json()) as { objectId: string }
		const [flow] = await db
			.select({ title: objects.title, metadata: objects.metadata })
			.from(objects)
			.where(eq(objects.id, body.objectId))
		expect(flow?.title).toBe('Accounting')

		const bookkeepers = await db
			.select({ id: actors.id })
			.from(workspaceMembers)
			.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
			.where(and(eq(workspaceMembers.workspaceId, ws.id), eq(actors.name, 'Bookkeeper')))
		expect(bookkeepers).toHaveLength(1)

		const meta = flow?.metadata as { trigger_ids: string[] }
		const rows = await db
			.select({
				name: triggers.name,
				type: triggers.type,
				config: triggers.config,
				enabled: triggers.enabled,
				targetActorId: triggers.targetActorId,
				actionPrompt: triggers.actionPrompt,
			})
			.from(triggers)
			.where(and(eq(triggers.workspaceId, ws.id), inArray(triggers.id, meta.trigger_ids)))
		const briefing = rows.filter((r) => r.name === 'Weekly money briefing (Mon 07:00 UTC)')
		expect(briefing).toHaveLength(1)
		expect(briefing[0]?.type).toBe('cron')
		expect(briefing[0]?.config).toMatchObject({ expression: '0 7 * * 1' })
		expect(briefing[0]?.enabled).toBe(true)
		expect(briefing[0]?.targetActorId).toBe(bookkeepers[0]?.id)
		expect(briefing[0]?.actionPrompt).toContain(`flow named ${flow?.title}`)
	})

	// Every sweep trigger finds the flow by its name, and the first sweep files a note into it with an
	// in_loop edge. The install must carry that name and wire all four triggers to the one agent.
	it('installs the signal-intake-flow flow under the name its triggers look it up by', async () => {
		const actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		if (!ws) throw new Error('workspace insert returned no row')
		const agentStorage = new AgentStorageManager(createMemoryStorage(), db)
		await bootstrapDefaultAgents(db, agentStorage, ws.id, actorId)

		const loop = seededLoops.find((l) => l.slug === 'signal-intake-flow')
		if (!loop) throw new Error('seeded loop signal-intake-flow not found')

		const res = await makeApp(actorId).request(
			jsonRequest('POST', '/api/installed-loops', { loopId: loop.id, workspaceId: ws.id }),
		)
		expect(res.status).toBe(201)
		const body = (await res.json()) as {
			objectId: string | null
			provisioned: { actors: number; triggers: number }
		}
		expect(body.provisioned).toMatchObject({ actors: 1, triggers: 4 })
		const [flow] = await db
			.select({ title: objects.title, type: objects.type, metadata: objects.metadata })
			.from(objects)
			.where(eq(objects.id, body.objectId as string))
		expect(flow?.type).toBe('loop')
		expect(flow?.title).toBe('Signal Intake Flow')

		const meta = flow?.metadata as { trigger_ids: string[] }
		const rows = await db
			.select({ name: triggers.name, actionPrompt: triggers.actionPrompt })
			.from(triggers)
			.where(inArray(triggers.id, meta.trigger_ids))
		expect(rows).toHaveLength(4)
		for (const row of rows) {
			expect(row.actionPrompt).toContain(flow?.title)
			expect(row.actionPrompt).toContain('list_loops')
		}
	})
})
