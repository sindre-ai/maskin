import { randomUUID } from 'node:crypto'
import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	events,
	actors,
	agentSkills,
	installedLoops,
	marketplaceLoops,
	objects,
	triggers,
	workItems,
	workspaceMembers,
	workspaceSkills,
	workspaces as workspacesTable,
} from '@maskin/db/schema'
import type { PgNotifyBridge } from '@maskin/realtime'
import {
	KNOWLEDGE_WIKI_LOOP_NAME,
	KNOWLEDGE_WIKI_LOOP_SLUG,
	WORKSPACE_IMPROVEMENTS_LOOP_NAME,
	WORKSPACE_IMPROVEMENTS_LOOP_SLUG,
	readLoopViews,
} from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { and, eq } from 'drizzle-orm'
import { onTestFinished } from 'vitest'
import { __resetTeamMemberForTesting, configureTeamMember } from '../../lib/analytics/team-member'
import { seedMarketplaceLoops } from '../../lib/dev-bootstrap'
import { createApiError, formatZodError } from '../../lib/errors'
import { openSecret } from '../../lib/workspace-secrets'
import { insertActor, insertTrigger, insertWorkspace, setWorkspacePlan } from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
import { db, getTestActorId, sql } from './global-setup'

// POST /api/workspaces kicks off the Chief of Staff welcome session
// fire-and-forget (.catch(), not awaited) right after the create transaction
// commits, so the route needs a sessionManager in context even though these
// tests don't assert on session creation itself. It also needs an agentStorage:
// provisionWorkspace() skips skills, triggers and loops entirely when that is
// absent, which would leave the route's own post-commit phase untested.
type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		notifyBridge: PgNotifyBridge
		sessionManager: { createSession: (...args: unknown[]) => Promise<unknown> }
		agentStorage: InstanceType<typeof AgentStorageManager>
		storageProvider?: StorageProvider
	}
}

// PostHog is invoked as `void capturePosthogEvent(...)` from the create route.
// Spy on the module so we can assert emit-once on success and no-emit on
// rollback without hitting the live ingestion endpoint.
const { capturePosthogEventMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: capturePosthogEventMock,
}))

const { default: workspacesRoutes } = await import('../../routes/workspaces')
const { bootstrapDefaultAgents, installDefaultMarketplaceLoops } = await import(
	'../../services/workspace-bootstrap'
)
const { AgentStorageManager } = await import('../../services/agent-storage')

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

const DEFAULT_AGENT_NAMES = ['Workspace Coach', 'Chief of Staff', 'Signal Analyst', 'Researcher']

function createApp(
	agentStorage = new AgentStorageManager(createMemoryStorage(), db),
	storageProvider?: StorageProvider,
) {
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

	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', getTestActorId())
		c.set('actorType', 'human')
		c.set('notifyBridge', {} as PgNotifyBridge)
		c.set('sessionManager', { createSession: vi.fn().mockResolvedValue({}) })
		c.set('agentStorage', agentStorage)
		if (storageProvider) c.set('storageProvider', storageProvider)
		await next()
	})

	app.route('/api/workspaces', workspacesRoutes)
	return app
}

/**
 * Flips the `enterprise_granted` ops grant via the real admin route.
 *
 * The allowlist is scoped to just this call rather than the whole test: it only
 * decides who may set the grant, so leaving it set would let a later assertion
 * pass for the wrong reason.
 */
async function grantEnterpriseAsOps(
	app: ReturnType<typeof createApp>,
	workspaceId: string,
): Promise<Response> {
	const prev = process.env.MASKIN_ENTERPRISE_ACTOR_IDS
	process.env.MASKIN_ENTERPRISE_ACTOR_IDS = getTestActorId()
	try {
		return await app.request(
			jsonRequest('PATCH', `/api/workspaces/admin/${workspaceId}`, { enterprise_granted: true }),
		)
	} finally {
		// '' parses to an empty allowlist, same as unset.
		process.env.MASKIN_ENTERPRISE_ACTOR_IDS = prev ?? ''
	}
}

async function agentNamesFor(workspaceId: string): Promise<string[]> {
	const rows = await db
		.select({ name: actors.name })
		.from(workspaceMembers)
		.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
		.where(eq(workspaceMembers.workspaceId, workspaceId))
	return rows
		.map((r) => r.name)
		.filter((n) => DEFAULT_AGENT_NAMES.includes(n))
		.sort()
}

async function memberActorIdsFor(workspaceId: string): Promise<string[]> {
	const rows = await db
		.select({ actorId: workspaceMembers.actorId })
		.from(workspaceMembers)
		.where(eq(workspaceMembers.workspaceId, workspaceId))
	return rows.map((r) => r.actorId).sort()
}

async function storedSettings(id: string): Promise<Record<string, unknown>> {
	const [row] = await db
		.select({ settings: workspacesTable.settings })
		.from(workspacesTable)
		.where(eq(workspacesTable.id, id))
	return row.settings as Record<string, unknown>
}

describe('Workspaces Integration', () => {
	beforeEach(() => {
		capturePosthogEventMock.mockClear()
	})

	describe('create and list', () => {
		it('creates a workspace with default settings', async () => {
			const app = createApp()

			const res = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Test Workspace' }),
			)

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.name).toBe('Test Workspace')
			expect(body.settings).toBeDefined()
			expect(body.settings.statuses).toBeDefined()
			expect(body.settings.display_names).toBeDefined()
		})

		it('enables the work, knowledge, crm and decisions extensions with their defaults', async () => {
			const app = createApp()

			const res = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Extensions Default' }),
			)

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.settings.enabled_modules).toEqual(['work', 'knowledge', 'crm', 'decisions'])

			// The row that actually landed in Postgres carries each enabled
			// module's own defaults, so the Knowledge/People/Companies tabs have
			// statuses and display names behind them from the first render.
			const [row] = await db
				.select({ settings: workspacesTable.settings })
				.from(workspacesTable)
				.where(eq(workspacesTable.id, body.id))
			const settings = row?.settings as {
				enabled_modules: string[]
				display_names: Record<string, string>
				statuses: Record<string, string[]>
				field_definitions: Record<string, Array<{ name: string }>>
				relationship_types: string[]
			}
			expect(settings.enabled_modules).toEqual(['work', 'knowledge', 'crm', 'decisions'])
			expect(settings.display_names).toMatchObject({
				knowledge: 'Knowledge',
				contact: 'Person',
				company: 'Company',
			})
			expect(settings.statuses.knowledge).toEqual(['draft', 'validated', 'deprecated'])
			expect(settings.statuses.contact).toContain('new_lead')
			expect(settings.statuses.company).toContain('prospect')
			expect(settings.field_definitions.contact?.map((f) => f.name)).toContain('linkedin_url')
			expect(settings.relationship_types).toEqual(
				expect.arrayContaining(['informs', 'about', 'works_at']),
			)
		})

		it('honours an explicit enabled_modules list on create', async () => {
			const app = createApp()

			const res = await app.request(
				jsonRequest('POST', '/api/workspaces', {
					name: 'Work Only',
					settings: { enabled_modules: ['work'] },
				}),
			)

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.settings.enabled_modules).toEqual(['work'])
			expect(body.settings.statuses.contact).toBeUndefined()
		})

		it('lists workspaces for the current actor', async () => {
			const app = createApp()

			// A trial-tier actor may only own one workspace (see
			// workspace-capacity.test.ts) — raise the first to pro before creating
			// a second, so this test exercises listing rather than the ownership
			// cap. Seeded on the row because the API refuses `settings.billing`.
			const first = await app.request(jsonRequest('POST', '/api/workspaces', { name: 'WS 1' }))
			const ws1 = await first.json()
			await setWorkspacePlan(db, ws1.id, 'pro')
			const second = await app.request(jsonRequest('POST', '/api/workspaces', { name: 'WS 2' }))
			expect(second.status).toBe(201)

			const res = await app.request(jsonGet('/api/workspaces'))
			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body).toHaveLength(2)
		})

		it('reports a human member count per workspace, excluding seeded agents', async () => {
			const app = createApp()

			// Creating a workspace also seeds four default agent actors as members.
			// The count is about people, so a solo workspace must still read 1.
			const created = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Counted WS' }),
			)
			const workspace = await created.json()

			const solo = await app.request(jsonGet('/api/workspaces'))
			const soloRow = (await solo.json()).find((w: { id: string }) => w.id === workspace.id) as {
				memberCount: number
			}
			expect(soloRow.memberCount).toBe(1)

			// Add a second human — the count moves; adding an agent would not.
			// Raise the plan first so the add is on a paid seat, then assert the
			// add actually landed — otherwise a rejected member reads here as a
			// wrong count.
			await setWorkspacePlan(db, workspace.id, 'pro')
			const teammate = await insertActor(db)
			// People can't be added by id any more; seed the membership directly.
			await db
				.insert(workspaceMembers)
				.values({ workspaceId: workspace.id, actorId: teammate.id, role: 'member' })

			const paired = await app.request(jsonGet('/api/workspaces'))
			const pairedRow = (await paired.json()).find(
				(w: { id: string }) => w.id === workspace.id,
			) as { memberCount: number }
			expect(pairedRow.memberCount).toBe(2)
		})
	})

	describe('card step for a new workspace (bet "A card to start a 7-day trial")', () => {
		async function billingOf(workspaceId: string) {
			const [row] = await db
				.select({ settings: workspacesTable.settings })
				.from(workspacesTable)
				.where(eq(workspacesTable.id, workspaceId))
			return (row?.settings as { billing?: Record<string, unknown> }).billing ?? {}
		}

		it('makes a workspace that waits for its card', async () => {
			const app = createApp()

			const res = await app.request(jsonRequest('POST', '/api/workspaces', { name: 'Second try' }))

			expect(res.status).toBe(201)
			const created = await res.json()
			expect(await billingOf(created.id)).toMatchObject({
				plan: 'trial',
				trial_state: 'awaiting_card',
			})
		})

		it('makes a workspace that waits for its card after the first one was deleted', async () => {
			const app = createApp()
			const first = await (
				await app.request(jsonRequest('POST', '/api/workspaces', { name: 'First' }))
			).json()
			// A new workspace already has audit events pointing at it, so a bare row delete is refused.
			const removed = await app.request(
				jsonRequest('POST', `/api/workspaces/${first.id}/delete`, { confirm_name: 'First' }),
			)
			expect(removed.status).toBe(200)

			const res = await app.request(jsonRequest('POST', '/api/workspaces', { name: 'Again' }))

			expect(res.status).toBe(201)
			expect((await billingOf((await res.json()).id)).trial_state).toBe('awaiting_card')
		})

		it('lets a person who already pays for a workspace make another without a card step', async () => {
			const app = createApp()
			const first = await (
				await app.request(jsonRequest('POST', '/api/workspaces', { name: 'Paid' }))
			).json()
			await setWorkspacePlan(db, first.id, 'pro')

			const res = await app.request(jsonRequest('POST', '/api/workspaces', { name: 'Another' }))

			expect(res.status).toBe(201)
			expect((await billingOf((await res.json()).id)).trial_state).toBeUndefined()
		})
	})

	describe('team flag for analytics', () => {
		it('marks the caller as team only when they belong to the workspace named by the setting', async () => {
			const app = createApp()
			const created = await app.request(jsonRequest('POST', '/api/workspaces', { name: 'Team WS' }))
			const workspace = await created.json()
			onTestFinished(() => {
				vi.unstubAllEnvs()
				__resetTeamMemberForTesting()
			})
			configureTeamMember(db)

			const flagFor = async (id: string) =>
				(
					(await (await app.request(jsonGet('/api/workspaces'))).json()) as Array<{
						id: string
						isTeam: boolean
					}>
				).find((w) => w.id === id)?.isTeam

			// Unset means nobody is the team.
			vi.stubEnv('POSTHOG_TEAM_WORKSPACE_ID', '')
			expect(await flagFor(workspace.id)).toBe(false)

			// A workspace the caller is not in names no team member.
			vi.stubEnv('POSTHOG_TEAM_WORKSPACE_ID', randomUUID())
			expect(await flagFor(workspace.id)).toBe(false)

			// The caller belongs to this one, so they are the team.
			vi.stubEnv('POSTHOG_TEAM_WORKSPACE_ID', workspace.id)
			expect(await flagFor(workspace.id)).toBe(true)
		})
	})

	describe('internal and paying flags for analytics', () => {
		it('marks our own free workspace internal and an outside paid one paying, for a plain member too', async () => {
			const app = createApp()
			const ours = await (
				await app.request(jsonRequest('POST', '/api/workspaces', { name: 'Ours' }))
			).json()
			// A trial-tier actor may only own one workspace, so raise the first to pro
			// (no subscription, so still not paying) before creating the second.
			await setWorkspacePlan(db, ours.id, 'pro')
			const outside = await (
				await app.request(jsonRequest('POST', '/api/workspaces', { name: 'Outside' }))
			).json()
			onTestFinished(() => vi.unstubAllEnvs())
			vi.stubEnv('POSTHOG_TEAM_WORKSPACE_ID', ours.id)
			await db
				.update(workspacesTable)
				.set({
					settings: {
						billing: { plan: 'pro', status: 'active', stripe_subscription_id: 'sub_test' },
					},
				})
				.where(eq(workspacesTable.id, outside.id))
			// Billing settings are hidden from plain members, the flag must not be.
			await db
				.update(workspaceMembers)
				.set({ role: 'member' })
				.where(
					and(
						eq(workspaceMembers.workspaceId, outside.id),
						eq(workspaceMembers.actorId, getTestActorId()),
					),
				)

			const rows = (await (await app.request(jsonGet('/api/workspaces'))).json()) as Array<{
				id: string
				internal: boolean
				paying: boolean
			}>
			expect(rows.find((w) => w.id === ours.id)).toMatchObject({ internal: true, paying: false })
			expect(rows.find((w) => w.id === outside.id)).toMatchObject({
				internal: false,
				paying: true,
			})
		})
	})

	describe('update settings', () => {
		it('merges settings on update', async () => {
			const app = createApp()

			// Create workspace
			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Merge Test' }),
			)
			const ws = await createRes.json()

			// Update with partial settings
			const updateRes = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					settings: { display_names: { insight: 'Signal' } },
				}),
			)

			expect(updateRes.status).toBe(200)
			const updated = await updateRes.json()
			// Should have merged: new display_names + original statuses
			expect(updated.settings.display_names.insight).toBe('Signal')
			expect(updated.settings.statuses).toBeDefined()
		})

		it('refuses work_items_mode enforce while the shadow report shows a cron losing fires', async () => {
			const app = createApp()
			const human = getTestActorId()
			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Enforce Gate' }),
			)
			const ws = await createRes.json()
			const shadowRes = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					settings: { work_items_mode: 'shadow' },
				}),
			)
			expect(shadowRes.status).toBe(200)

			const agent = await insertActor(db, { type: 'agent' })
			const cron = await insertTrigger(db, ws.id, human, agent.id, { name: 'Sweep', type: 'cron' })
			const base = {
				workspaceId: ws.id,
				assigneeActorId: agent.id,
				cause: 'trigger_cron',
				triggerId: cron.id,
				claimKey: `${agent.id}:x`,
				mode: 'shadow',
			}
			const [holder] = await db
				.insert(workItems)
				.values({ ...base, dedupKey: 'gate:holder' })
				.returning({ id: workItems.id })
			await db.insert(workItems).values([
				{ ...base, dedupKey: 'gate:a', state: 'coalesced', coalescedInto: holder.id },
				{ ...base, dedupKey: 'gate:b', state: 'coalesced', coalescedInto: holder.id },
			])

			const refused = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					settings: { work_items_mode: 'enforce' },
				}),
			)
			expect(refused.status).toBe(409)
			expect((await refused.json()).error.message).toContain('Sweep')
			const [stored] = await db
				.select({ settings: workspacesTable.settings })
				.from(workspacesTable)
				.where(eq(workspacesTable.id, ws.id))
			expect((stored.settings as Record<string, unknown>).work_items_mode).toBe('shadow')

			// Once the cron no longer shows lost fires, enforce goes through.
			await db.delete(workItems).where(eq(workItems.workspaceId, ws.id))
			const allowed = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					settings: { work_items_mode: 'enforce' },
				}),
			)
			expect(allowed.status).toBe(200)
		})

		it('returns 404 for nonexistent workspace', async () => {
			const app = createApp()
			const id = randomUUID()

			const res = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${id}`, {
					settings: { display_names: { insight: 'Signal' } },
				}),
			)

			expect(res.status).toBe(404)
		})

		it('deep-merges llm_keys so a single-provider PATCH preserves siblings', async () => {
			const app = createApp()

			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'LLM Keys Merge' }),
			)
			const ws = await createRes.json()

			// New workspaces default to enterprise: false — grant entitlement so
			// this test can exercise the llm_keys deep-merge itself, not the gate.
			const grant = await grantEnterpriseAsOps(app, ws.id)
			expect(grant.status).toBe(200)

			await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					settings: { llm_keys: { anthropic: 'sk-ant-AAA' } },
				}),
			)
			const second = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					settings: { llm_keys: { openai: 'sk-oai-BBB' } },
				}),
			)
			const afterSet = await second.json()
			// No caller gets a key back; the row holds both, sealed.
			expect(afterSet.settings.llm_keys).toBeUndefined()
			expect(afterSet.llm_configured).toMatchObject({ anthropic: true, openai: true })
			const setKeys = (await storedSettings(ws.id)) as { llm_keys: Record<string, string> }
			expect(openSecret(setKeys.llm_keys.anthropic)).toBe('sk-ant-AAA')
			expect(openSecret(setKeys.llm_keys.openai)).toBe('sk-oai-BBB')

			// `null` inside llm_keys signals deletion; other providers stay.
			const third = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					settings: { llm_keys: { anthropic: null } },
				}),
			)
			const afterDelete = await third.json()
			expect(afterDelete.llm_configured).toMatchObject({ anthropic: false, openai: true })
			const deletedKeys = (await storedSettings(ws.id)) as { llm_keys: Record<string, string> }
			expect(deletedKeys.llm_keys.anthropic).toBeUndefined()
			expect(openSecret(deletedKeys.llm_keys.openai)).toBe('sk-oai-BBB')
		})
	})

	// The by-ID routes are not covered by authMiddleware's header check (the MCP
	// update_workspace tool sends no X-Workspace-Id), so the route itself has to
	// look at the caller. The test caller is the workspace owner; each test
	// changes that one membership row (or the caller's actor type) to become the
	// caller under test, and asserts on the persisted workspace row.
	describe('PATCH /api/workspaces/:id caller check', () => {
		async function createWorkspace(name: string) {
			const app = createApp()
			const res = await app.request(jsonRequest('POST', '/api/workspaces', { name }))
			const ws = await res.json()
			// Entitled, so a 403 in these tests can only come from the caller check.
			expect((await grantEnterpriseAsOps(app, ws.id)).status).toBe(200)
			return { app, ws }
		}

		async function workspaceRow(id: string) {
			const [row] = await db
				.select({ name: workspacesTable.name, settings: workspacesTable.settings })
				.from(workspacesTable)
				.where(eq(workspacesTable.id, id))
			return row
		}

		function setCallerRole(workspaceId: string, role: string) {
			return db
				.update(workspaceMembers)
				.set({ role })
				.where(
					and(
						eq(workspaceMembers.workspaceId, workspaceId),
						eq(workspaceMembers.actorId, getTestActorId()),
					),
				)
		}

		it('returns 404 to a non-member and leaves name and settings unchanged', async () => {
			const { app, ws } = await createWorkspace('Not Yours')
			const before = await workspaceRow(ws.id)
			await db
				.delete(workspaceMembers)
				.where(
					and(
						eq(workspaceMembers.workspaceId, ws.id),
						eq(workspaceMembers.actorId, getTestActorId()),
					),
				)

			const rename = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, { name: 'Hijacked' }),
			)
			const merge = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					settings: { display_names: { insight: 'Hijacked' } },
				}),
			)

			expect(rename.status).toBe(404)
			expect(merge.status).toBe(404)
			expect(await workspaceRow(ws.id)).toEqual(before)
		})

		const STORED_CUSTOM_LLM = {
			enabled: true,
			base_url: 'https://llm.test',
			api_key: 'sk-custom-AAA',
			model: 'model-a',
		}

		// Stores BYO credentials as the owner, then demotes the caller to a plain member.
		async function createWorkspaceWithKeysAndDemote(name: string) {
			const { app, ws } = await createWorkspace(name)
			const stored = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					settings: { llm_keys: { anthropic: 'sk-ant-stored' }, custom_llm: STORED_CUSTOM_LLM },
				}),
			)
			expect(stored.status).toBe(200)
			await setCallerRole(ws.id, 'member')
			return { app, ws }
		}

		it('returns 403 to a plain member changing name, llm_keys or custom_llm, row unchanged', async () => {
			const { app, ws } = await createWorkspaceWithKeysAndDemote('Members Pin Only')
			const before = await workspaceRow(ws.id)

			const bodies = [
				{ name: 'Renamed' },
				{ settings: { llm_keys: { anthropic: 'sk-ant-other' } } },
				{ settings: { llm_keys: { openai: 'sk-oai-new' } } },
				{ settings: { llm_keys: { anthropic: null } } },
				{ settings: { custom_llm: { ...STORED_CUSTOM_LLM, base_url: 'https://other.test' } } },
			]
			for (const body of bodies) {
				const res = await app.request(jsonRequest('PATCH', `/api/workspaces/${ws.id}`, body))
				expect(res.status).toBe(403)
			}
			expect(await workspaceRow(ws.id)).toEqual(before)
		})

		it('lets a plain member re-send llm_keys, custom_llm and name unchanged alongside a member-level edit', async () => {
			const { app, ws } = await createWorkspaceWithKeysAndDemote('Members Spread Settings')
			const before = await workspaceRow(ws.id)
			const pinned = randomUUID()

			const res = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					name: before.name,
					settings: {
						pinned_files: [pinned],
						llm_keys: { anthropic: 'sk-ant-stored', openai: null },
						custom_llm: STORED_CUSTOM_LLM,
					},
				}),
			)

			expect(res.status).toBe(200)
			const after = await workspaceRow(ws.id)
			expect(after.name).toBe(before.name)
			expect(after.settings).toEqual({ ...(before.settings as object), pinned_files: [pinned] })
		})

		it('lets a plain member pin files and change other member-level settings', async () => {
			const { app, ws } = await createWorkspace('Members Pin')
			await setCallerRole(ws.id, 'member')
			const pinned = randomUUID()

			const res = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, { settings: { pinned_files: [pinned] } }),
			)

			expect(res.status).toBe(200)
			expect((await workspaceRow(ws.id)).settings).toMatchObject({ pinned_files: [pinned] })
		})

		it.each(['owner', 'admin'])('lets a human %s rename and merge llm_keys', async (role) => {
			const { app, ws } = await createWorkspace(`Renamed by ${role}`)
			await setCallerRole(ws.id, role)

			const res = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					name: `Renamed by ${role}!`,
					settings: { llm_keys: { openai: 'sk-oai-BBB' } },
				}),
			)

			expect(res.status).toBe(200)
			const row = await workspaceRow(ws.id)
			expect(row.name).toBe(`Renamed by ${role}!`)
			const stored = (row.settings as { llm_keys: { openai: string } }).llm_keys.openai
			expect(stored).not.toContain('sk-oai-BBB')
			expect(openSecret(stored)).toBe('sk-oai-BBB')
		})

		it('returns 403 to an agent member holding the owner role, row unchanged', async () => {
			const { app, ws } = await createWorkspace('Agents Do Not Admin')
			const before = await workspaceRow(ws.id)
			await db.update(actors).set({ type: 'agent' }).where(eq(actors.id, getTestActorId()))
			try {
				const res = await app.request(
					jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
						settings: { llm_keys: { anthropic: 'sk-ant-AAA' } },
					}),
				)
				expect(res.status).toBe(403)
			} finally {
				await db.update(actors).set({ type: 'human' }).where(eq(actors.id, getTestActorId()))
			}
			expect(await workspaceRow(ws.id)).toEqual(before)
		})

		it('returns 403 to an agent member holding the admin role sending name, row unchanged', async () => {
			const { app, ws } = await createWorkspace('Agents Do Not Rename')
			await setCallerRole(ws.id, 'admin')
			const before = await workspaceRow(ws.id)
			await db.update(actors).set({ type: 'agent' }).where(eq(actors.id, getTestActorId()))
			try {
				const res = await app.request(
					jsonRequest('PATCH', `/api/workspaces/${ws.id}`, { name: 'Renamed by agent' }),
				)
				expect(res.status).toBe(403)
			} finally {
				await db.update(actors).set({ type: 'human' }).where(eq(actors.id, getTestActorId()))
			}
			expect(await workspaceRow(ws.id)).toEqual(before)
		})

		it('answers a non-member of an existing workspace and a missing id with the same 404 body', async () => {
			const { app, ws } = await createWorkspace('Same Body')
			await db
				.delete(workspaceMembers)
				.where(
					and(
						eq(workspaceMembers.workspaceId, ws.id),
						eq(workspaceMembers.actorId, getTestActorId()),
					),
				)

			const existing = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, { name: 'Renamed' }),
			)
			const missing = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${randomUUID()}`, { name: 'Renamed' }),
			)

			expect(existing.status).toBe(404)
			expect(missing.status).toBe(404)
			expect(await existing.json()).toEqual(await missing.json())
		})

		it("returns 404 to a key from workspace A against workspace B on PATCH and GET members, B's row unchanged", async () => {
			const app = createApp()
			const wsA = await (
				await app.request(jsonRequest('POST', '/api/workspaces', { name: 'Workspace A' }))
			).json()
			const otherOwner = await insertActor(db, { type: 'human' })
			const wsB = await insertWorkspace(db, otherOwner.id, { name: 'Workspace B' })
			const before = await workspaceRow(wsB.id)
			const membersBefore = await memberActorIdsFor(wsB.id)

			// The caller (owner of A) is not a member of B.
			expect(await memberActorIdsFor(wsB.id)).not.toContain(getTestActorId())
			expect(wsA.id).not.toBe(wsB.id)

			const bodies = [
				{ name: 'Taken over' },
				{ settings: { llm_keys: { anthropic: 'sk-ant-AAA' } } },
				{ settings: { display_names: { insight: 'Taken over' } } },
			]
			for (const body of bodies) {
				const res = await app.request(jsonRequest('PATCH', `/api/workspaces/${wsB.id}`, body))
				expect(res.status).toBe(404)
			}
			const members = await app.request(jsonGet(`/api/workspaces/${wsB.id}/members`))
			expect(members.status).toBe(404)

			expect(await workspaceRow(wsB.id)).toEqual(before)
			expect(await memberActorIdsFor(wsB.id)).toEqual(membersBefore)
		})

		it('still rejects settings.billing and settings.claude_oauth with 400 for an owner', async () => {
			const { app, ws } = await createWorkspace('Stripe Owns Billing')

			const billing = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					settings: { billing: { plan: 'team', status: 'active' } },
				}),
			)
			const oauth = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, { settings: { claude_oauth: {} } }),
			)

			expect(billing.status).toBe(400)
			expect(oauth.status).toBe(400)
		})
	})

	describe('GET /api/workspaces/:id/members caller check', () => {
		it('returns 404 to a non-member and the list to a member', async () => {
			const app = createApp()
			const ws = await (
				await app.request(jsonRequest('POST', '/api/workspaces', { name: 'Member List' }))
			).json()

			const asMember = await app.request(jsonGet(`/api/workspaces/${ws.id}/members`))
			expect(asMember.status).toBe(200)
			expect((await asMember.json()).length).toBeGreaterThan(0)

			await db
				.delete(workspaceMembers)
				.where(
					and(
						eq(workspaceMembers.workspaceId, ws.id),
						eq(workspaceMembers.actorId, getTestActorId()),
					),
				)
			const asStranger = await app.request(jsonGet(`/api/workspaces/${ws.id}/members`))
			expect(asStranger.status).toBe(404)
		})
	})

	describe('enterprise entitlement gate', () => {
		it('defaults new workspaces to enterprise: false', async () => {
			const app = createApp()
			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Entitlement Default' }),
			)
			const ws = await createRes.json()
			expect(ws.enterprise).toBe(false)
		})

		it('returns enterprise on GET /api/workspaces so the settings UI can gate on it', async () => {
			const app = createApp()
			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Entitlement In List' }),
			)
			const ws = await createRes.json()
			const grant = await grantEnterpriseAsOps(app, ws.id)
			expect(grant.status).toBe(200)

			const listRes = await app.request(jsonGet('/api/workspaces'))
			expect(listRes.status).toBe(200)
			const list = (await listRes.json()) as Array<{ id: string; enterprise: boolean }>
			const listed = list.find((w) => w.id === ws.id)
			expect(listed?.enterprise).toBe(true)
		})

		it('does not entitle an allowlisted billing owner without a per-workspace grant', async () => {
			const app = createApp()
			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Ops Owner No Grant' }),
			)
			const ws = await createRes.json()
			expect(ws.enterprise).toBe(false)

			const prev = process.env.MASKIN_ENTERPRISE_ACTOR_IDS
			process.env.MASKIN_ENTERPRISE_ACTOR_IDS = getTestActorId()
			try {
				const listRes = await app.request(jsonGet('/api/workspaces'))
				const list = (await listRes.json()) as Array<{ id: string; enterprise: boolean }>
				expect(list.find((w) => w.id === ws.id)?.enterprise).toBe(false)

				const res = await app.request(
					jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
						settings: { llm_keys: { anthropic: 'sk-ant-enterprise' } },
					}),
				)
				expect(res.status).toBe(403)
			} finally {
				// '' parses to an empty allowlist, same as unset.
				process.env.MASKIN_ENTERPRISE_ACTOR_IDS = prev ?? ''
			}
		})

		it('gives a workspace made by an allowlisted actor the trial card step, with no grant', async () => {
			const app = createApp()
			const prev = process.env.MASKIN_ENTERPRISE_ACTOR_IDS
			process.env.MASKIN_ENTERPRISE_ACTOR_IDS = getTestActorId()
			try {
				const res = await app.request(
					jsonRequest('POST', '/api/workspaces', { name: 'Made By Ops Actor' }),
				)
				expect(res.status).toBe(201)
				const created = await res.json()
				expect(created.enterprise).toBe(false)

				const [row] = await db
					.select({
						settings: workspacesTable.settings,
						enterpriseGranted: workspacesTable.enterpriseGranted,
					})
					.from(workspacesTable)
					.where(eq(workspacesTable.id, created.id))
				expect(row?.enterpriseGranted).toBe(false)
				expect((row?.settings as { billing?: Record<string, unknown> }).billing).toMatchObject({
					plan: 'trial',
					trial_state: 'awaiting_card',
				})
			} finally {
				// '' parses to an empty allowlist, same as unset.
				process.env.MASKIN_ENTERPRISE_ACTOR_IDS = prev ?? ''
			}
		})

		it('leaves non-allowlisted owners blocked while an allowlist is configured', async () => {
			const app = createApp()
			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Non Allowlisted Owner' }),
			)
			const ws = await createRes.json()

			const prev = process.env.MASKIN_ENTERPRISE_ACTOR_IDS
			process.env.MASKIN_ENTERPRISE_ACTOR_IDS = randomUUID()
			try {
				const res = await app.request(
					jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
						settings: { llm_keys: { anthropic: 'sk-ant-blocked' } },
					}),
				)
				expect(res.status).toBe(403)
			} finally {
				// '' parses to an empty allowlist, same as unset.
				process.env.MASKIN_ENTERPRISE_ACTOR_IDS = prev ?? ''
			}
		})

		it('blocks adding a BYO anthropic key when not entitled', async () => {
			const app = createApp()
			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Blocked Anthropic Key' }),
			)
			const ws = await createRes.json()

			const res = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					settings: { llm_keys: { anthropic: 'sk-ant-blocked' } },
				}),
			)
			expect(res.status).toBe(403)

			const [row] = await db.select().from(workspacesTable).where(eq(workspacesTable.id, ws.id))
			const llmKeys = (row.settings as Record<string, unknown>).llm_keys as Record<string, unknown>
			expect(llmKeys.anthropic).toBeUndefined()
		})

		it('blocks adding a BYO openai key when not entitled', async () => {
			const app = createApp()
			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Blocked OpenAI Key' }),
			)
			const ws = await createRes.json()

			const res = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					settings: { llm_keys: { openai: 'sk-oai-blocked' } },
				}),
			)
			expect(res.status).toBe(403)
		})

		it('blocks enabling custom_llm when not entitled', async () => {
			const app = createApp()
			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Blocked Custom LLM' }),
			)
			const ws = await createRes.json()

			const res = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					settings: {
						custom_llm: {
							enabled: true,
							base_url: 'https://openrouter.ai/api',
							api_key: 'sk-or-blocked',
							model: 'deepseek/deepseek-v4-flash',
						},
					},
				}),
			)
			expect(res.status).toBe(403)
		})

		it('allows adding BYO credentials once an admin flips enterprise_granted', async () => {
			const app = createApp()
			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Allowed After Admin Flip' }),
			)
			const ws = await createRes.json()

			// Granted as ops, then read back as an ordinary owner: the PATCH below
			// must succeed on the strength of the per-workspace grant alone.
			const adminRes = await grantEnterpriseAsOps(app, ws.id)
			expect(adminRes.status).toBe(200)
			const adminBody = await adminRes.json()
			expect(adminBody.enterprise).toBe(true)

			const res = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					settings: { llm_keys: { anthropic: 'sk-ant-allowed' } },
				}),
			)
			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.settings.llm_keys).toBeUndefined()
			expect(body.llm_configured.anthropic).toBe(true)
		})

		it('does not block deleting an existing (pre-entitlement) BYO key', async () => {
			const app = createApp()
			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Delete Still Allowed' }),
			)
			const ws = await createRes.json()

			// Grant, add a key, then revoke entitlement while the key is still set.
			await app.request(
				jsonRequest('PATCH', `/api/workspaces/admin/${ws.id}`, { enterprise_granted: true }),
			)
			await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					settings: { llm_keys: { anthropic: 'sk-ant-old' } },
				}),
			)
			await app.request(
				jsonRequest('PATCH', `/api/workspaces/admin/${ws.id}`, { enterprise_granted: false }),
			)

			const res = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}`, {
					settings: { llm_keys: { anthropic: null } },
				}),
			)
			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.settings.llm_keys).toBeUndefined()
			expect(body.llm_configured.anthropic).toBe(false)
			const stored = (await storedSettings(ws.id)) as { llm_keys?: Record<string, string> }
			expect(stored.llm_keys?.anthropic).toBeUndefined()
		})
	})

	describe('members', () => {
		it('adds and lists members', async () => {
			const app = createApp()

			// Create workspace
			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Members Test' }),
			)
			const ws = await createRes.json()
			// Trial's seat cap is 1 (owner only) — bump to pro so a second member
			// can actually be added (see workspace-capacity.test.ts for cap coverage).
			await setWorkspacePlan(db, ws.id, 'pro')

			// Create another actor to add as member
			const newActor = await insertActor(db, {
				type: 'agent',
				name: 'New Member',
				createdBy: getTestActorId(),
			})

			// Add member
			const addRes = await app.request(
				jsonRequest('POST', `/api/workspaces/${ws.id}/members`, {
					actor_id: newActor.id,
					role: 'member',
				}),
			)
			expect(addRes.status).toBe(201)

			// List members
			const listRes = await app.request(jsonGet(`/api/workspaces/${ws.id}/members`))
			expect(listRes.status).toBe(200)
			const members = await listRes.json()
			// Creator (owner) + all 4 default agents (seeded atomically inside the
			// create transaction) + the newly-added member = 6.
			expect(members).toHaveLength(6)
			const roles = members.map((m: { role: string }) => m.role).sort()
			expect(roles).toEqual(['member', 'member', 'member', 'member', 'member', 'owner'])
		})
	})

	// Every guard on this route depends on DB semantics a mocked db cannot
	// express — a FOR UPDATE re-read, a COUNT over the owner rows, and an audit
	// insert that has to share the update's transaction. The mocked unit tests
	// in __tests__/routes/workspaces.test.ts cover request shape only.
	describe('PATCH /api/workspaces/:id/members/:actorId', () => {
		/** Creates a pro workspace owned by the test actor, plus one extra human member. */
		async function workspaceWithMember() {
			const app = createApp()
			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Role Change' }),
			)
			const ws = await createRes.json()
			await setWorkspacePlan(db, ws.id, 'pro')
			const member = await insertActor(db, { name: 'Member', email: `${randomUUID()}@test.com` })
			await db
				.insert(workspaceMembers)
				.values({ workspaceId: ws.id, actorId: member.id, role: 'member' })
			return { app, ws, member }
		}

		function setRole(workspaceId: string, actorId: string, role: string) {
			return db
				.update(workspaceMembers)
				.set({ role })
				.where(
					and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.actorId, actorId)),
				)
		}

		function roleOf(workspaceId: string, actorId: string) {
			return db
				.select({ role: workspaceMembers.role })
				.from(workspaceMembers)
				.where(
					and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.actorId, actorId)),
				)
				.limit(1)
				.then((rows) => rows[0]?.role)
		}

		it('promotes a member to admin and writes the audit event in the same transaction', async () => {
			const { app, ws, member } = await workspaceWithMember()

			const res = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}/members/${member.id}`, { role: 'admin' }),
			)

			expect(res.status).toBe(200)
			expect(await roleOf(ws.id, member.id)).toBe('admin')

			// The audit row is the half most easily dropped — it lives inside the
			// transaction, so a rollback must take it with the role change.
			// Scoped to 'updated': adding the member in the fixture already wrote a
			// 'created' row for the same entity, and this assertion is about the
			// role change specifically.
			const audit = await db
				.select({ action: events.action, data: events.data })
				.from(events)
				.where(
					and(
						eq(events.entityType, 'workspace_member'),
						eq(events.entityId, member.id),
						eq(events.action, 'updated'),
					),
				)
			expect(audit).toHaveLength(1)
			expect(audit[0].action).toBe('updated')
			expect(audit[0].data).toMatchObject({ role: { from: 'member', to: 'admin' } })
		})

		it('shows the new role in the members list', async () => {
			const { app, ws, member } = await workspaceWithMember()

			await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}/members/${member.id}`, { role: 'viewer' }),
			)
			const res = await app.request(jsonGet(`/api/workspaces/${ws.id}/members`))

			const rows = (await res.json()) as Array<{ actorId: string; role: string }>
			expect(rows.find((r) => r.actorId === member.id)?.role).toBe('viewer')
		})

		it('refuses to demote the last owner and leaves the role untouched', async () => {
			const { app, ws, member } = await workspaceWithMember()
			// Hand the sole ownership to `member` and drop the caller to admin —
			// the caller can't reach this branch by targeting themselves (that is a
			// separate 400), so the only route in is an admin demoting the owner.
			await setRole(ws.id, member.id, 'owner')
			await setRole(ws.id, getTestActorId(), 'admin')

			const res = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}/members/${member.id}`, { role: 'member' }),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toMatch(/last owner/i)
			expect(await roleOf(ws.id, member.id)).toBe('owner')

			// A rejected demotion must not leave an audit row behind. Scoped to
			// 'updated' so the fixture's own 'created' row for this member doesn't
			// mask a regression here.
			const audit = await db
				.select({ id: events.id })
				.from(events)
				.where(
					and(
						eq(events.entityType, 'workspace_member'),
						eq(events.entityId, member.id),
						eq(events.action, 'updated'),
					),
				)
			expect(audit).toHaveLength(0)
		})

		it('refuses to change the billing owner, so billing_owner_id can never point at a non-owner', async () => {
			const { app, ws, member } = await workspaceWithMember()
			await db
				.update(workspacesTable)
				.set({ billingOwnerId: member.id })
				.where(eq(workspacesTable.id, ws.id))

			const res = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}/members/${member.id}`, { role: 'admin' }),
			)

			expect(res.status).toBe(400)
			expect(await roleOf(ws.id, member.id)).toBe('member')
		})

		it('rejects a plain member changing someone else’s role with 403', async () => {
			const { app, ws, member } = await workspaceWithMember()
			await setRole(ws.id, getTestActorId(), 'member')

			const res = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}/members/${member.id}`, { role: 'admin' }),
			)

			expect(res.status).toBe(403)
			expect(await roleOf(ws.id, member.id)).toBe('member')
		})

		it('rejects targeting yourself with 400', async () => {
			const { app, ws } = await workspaceWithMember()

			const res = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}/members/${getTestActorId()}`, {
					role: 'admin',
				}),
			)

			expect(res.status).toBe(400)
			expect(await roleOf(ws.id, getTestActorId())).toBe('owner')
		})

		it('returns 404 for an actor who is not a member of this workspace', async () => {
			const { app, ws } = await workspaceWithMember()
			const stranger = await insertActor(db, { email: `${randomUUID()}@test.com` })

			const res = await app.request(
				jsonRequest('PATCH', `/api/workspaces/${ws.id}/members/${stranger.id}`, { role: 'admin' }),
			)

			expect(res.status).toBe(404)
		})
	})

	// Regression cover for the merge this PR widened. `applyModuleDefaults()` in
	// workspace-bootstrap previously folded in only `display_names` and
	// `statuses`, silently discarding the `field_definitions` and
	// `relationship_types` that crm/knowledge/work all declare — so every
	// workspace was created missing them. Asserting on the persisted row (not the
	// response body) is the point: the drop happened on the way into the DB.
	describe('module default settings applied at creation', () => {
		it('persists field_definitions and relationship_types from every enabled module', async () => {
			const app = createApp()
			const res = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Module Defaults' }),
			)
			expect(res.status).toBe(201)
			const ws = await res.json()

			const [row] = await db
				.select({ settings: workspacesTable.settings })
				.from(workspacesTable)
				.where(eq(workspacesTable.id, ws.id))
				.limit(1)
			const settings = row?.settings as {
				enabled_modules?: string[]
				display_names?: Record<string, string>
				field_definitions?: Record<string, unknown[]>
				relationship_types?: string[]
			}

			// Guards the premise: without crm enabled the assertions below would
			// pass vacuously against a workspace that never had those types.
			expect(settings.enabled_modules).toEqual(expect.arrayContaining(['work', 'knowledge', 'crm']))

			// crm and knowledge each contribute field definitions — the key that
			// used to be dropped entirely.
			expect(Object.keys(settings.field_definitions ?? {})).toEqual(
				expect.arrayContaining(['contact', 'company', 'knowledge']),
			)
			expect(settings.field_definitions?.contact?.length).toBeGreaterThan(0)

			// relationship_types is unioned across modules rather than overwritten,
			// so crm's entries survive alongside knowledge's.
			expect(settings.relationship_types).toEqual(
				expect.arrayContaining(['works_at', 'decision_maker_at']),
			)
			// Unioned, not duplicated.
			expect(new Set(settings.relationship_types).size).toBe(settings.relationship_types?.length)

			// The keys that already worked must keep working.
			expect(Object.keys(settings.display_names ?? {})).toEqual(
				expect.arrayContaining(['contact', 'company']),
			)
		})
	})

	describe('default agent seeding', () => {
		it('seeds all default agents atomically inside the create transaction', async () => {
			const app = createApp()

			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Default Agents' }),
			)
			expect(createRes.status).toBe(201)
			const ws = await createRes.json()

			expect(await agentNamesFor(ws.id)).toEqual([...DEFAULT_AGENT_NAMES].sort())
		})

		it('creates two workspaces for the same creator with default agents each and no cross-contamination', async () => {
			const app = createApp()

			// A trial-tier actor may only own one workspace, so raise the first to pro
			// before creating the second. This test is about agent-seed isolation, not
			// the ownership cap.
			const first = await (
				await app.request(jsonRequest('POST', '/api/workspaces', { name: 'Same Tenant A' }))
			).json()
			await setWorkspacePlan(db, first.id, 'pro')
			const second = await (
				await app.request(jsonRequest('POST', '/api/workspaces', { name: 'Same Tenant B' }))
			).json()

			expect(first.id).not.toBe(second.id)
			expect(await agentNamesFor(first.id)).toEqual([...DEFAULT_AGENT_NAMES].sort())
			expect(await agentNamesFor(second.id)).toEqual([...DEFAULT_AGENT_NAMES].sort())

			// Agent actor rows are distinct between workspaces — a workspace's
			// members must not overlap another workspace's, otherwise
			// permissions/skills would leak across tenants.
			const firstAgentIds = new Set(
				(
					await db
						.select({ actorId: workspaceMembers.actorId })
						.from(workspaceMembers)
						.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
						.where(eq(workspaceMembers.workspaceId, first.id))
				)
					.map((r) => r.actorId)
					.filter((id) => id !== getTestActorId()),
			)
			const secondAgentIds = (
				await db
					.select({ actorId: workspaceMembers.actorId })
					.from(workspaceMembers)
					.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
					.where(eq(workspaceMembers.workspaceId, second.id))
			)
				.map((r) => r.actorId)
				.filter((id) => id !== getTestActorId())
			for (const id of secondAgentIds) expect(firstAgentIds.has(id)).toBe(false)
		})

		it('re-invoking the seeding path against an already-seeded workspace inserts zero new agent rows', async () => {
			const app = createApp()

			const first = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Idempotent Seed' }),
			)
			const ws = await first.json()

			const initial = await db
				.select({ actorId: workspaceMembers.actorId })
				.from(workspaceMembers)
				.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
				.where(eq(workspaceMembers.workspaceId, ws.id))
			const initialAgents = initial.filter(() => true)

			const { seedDefaultAgentActors } = await import('../../services/workspace-bootstrap')
			await seedDefaultAgentActors(db, ws.id, getTestActorId())

			const after = await db
				.select({ actorId: workspaceMembers.actorId })
				.from(workspaceMembers)
				.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
				.where(eq(workspaceMembers.workspaceId, ws.id))

			expect(after.length).toBe(initialAgents.length)
		})

		it('attaches the continuous-onboarding and maskin-way-of-working workspace skills and creates all 15 triggers', async () => {
			const app = createApp()

			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Skills And Triggers' }),
			)
			const ws = await createRes.json()

			// No manual bootstrapDefaultAgents call: provisionWorkspace awaits it
			// post-commit, so everything below must already be queryable by the
			// time the 201 lands. That is the property under test — asserting it
			// here is what covers the route -> provisionWorkspace -> bootstrap
			// wiring rather than bootstrapDefaultAgents in isolation.
			const [chief] = await db
				.select({ id: actors.id })
				.from(workspaceMembers)
				.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
				.where(and(eq(workspaceMembers.workspaceId, ws.id), eq(actors.name, 'Chief of Staff')))
				.limit(1)
			expect(chief).toBeDefined()

			const skillRows = await db
				.select({ id: workspaceSkills.id, name: workspaceSkills.name })
				.from(workspaceSkills)
				.where(
					and(
						eq(workspaceSkills.workspaceId, ws.id),
						eq(workspaceSkills.name, 'continuous-onboarding'),
					),
				)
			expect(skillRows).toHaveLength(1)

			const continuousOnboardingSkillId = skillRows[0]?.id
			if (!continuousOnboardingSkillId) throw new Error('continuous-onboarding skill not seeded')
			const attachRows = await db
				.select({ actorId: agentSkills.actorId })
				.from(agentSkills)
				.where(eq(agentSkills.workspaceSkillId, continuousOnboardingSkillId))
			expect(attachRows.map((r) => r.actorId)).toContain(chief?.id)

			// The shared "Maskin way of working" skill is attached to every default
			// agent (mirrored from the Template workspace) — Coach, Chief of Staff,
			// Signal Analyst, Researcher.
			const [wayOfWorkingSkill] = await db
				.select({ id: workspaceSkills.id })
				.from(workspaceSkills)
				.where(
					and(
						eq(workspaceSkills.workspaceId, ws.id),
						eq(workspaceSkills.name, 'maskin-way-of-working'),
					),
				)
				.limit(1)
			const wayOfWorkingSkillId = wayOfWorkingSkill?.id
			if (!wayOfWorkingSkillId) throw new Error('maskin-way-of-working skill not seeded')
			const wayOfWorkingAttachRows = await db
				.select({ actorId: agentSkills.actorId })
				.from(agentSkills)
				.where(eq(agentSkills.workspaceSkillId, wayOfWorkingSkillId))
			expect(wayOfWorkingAttachRows).toHaveLength(4)

			const triggerRows = await db
				.select({ name: triggers.name })
				.from(triggers)
				.where(eq(triggers.workspaceId, ws.id))
			// Bumped from 13 to 14 with the addition of the Beat 6 chained
			// "Deep-research brief validated → Signal Analyst clustering" trigger
			// in DEFAULT_WORKSPACE_TRIGGERS, to 15 with the Chief of Staff's
			// "Daily briefing" cron, and to 16 with its hourly "For You — curate
			// the list" cron, then down to 12 when the Bet discovery loop's four
			// triggers were dropped from the seed, then to 10 when the Knowledge Wiki's two
			// moved out of the seed into the marketplace install, to 9 when the
			// Driver's daily sweep left with the Driver agent, then to 5 when the four
			// Workspace improvements triggers moved into its marketplace install.
			expect(triggerRows).toHaveLength(5)
		})

		it('gives the Researcher the cited deep research mode and the deep-research-subagents skill', async () => {
			const app = createApp()

			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Researcher Deep Research' }),
			)
			const ws = await createRes.json()

			const [researcher] = await db
				.select({ id: actors.id, systemPrompt: actors.systemPrompt })
				.from(workspaceMembers)
				.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
				.where(and(eq(workspaceMembers.workspaceId, ws.id), eq(actors.name, 'Researcher')))
				.limit(1)
			expect(researcher).toBeDefined()
			expect(researcher?.systemPrompt).toContain('# Cited deep research mode')

			const [skill] = await db
				.select({ id: workspaceSkills.id })
				.from(workspaceSkills)
				.where(
					and(
						eq(workspaceSkills.workspaceId, ws.id),
						eq(workspaceSkills.name, 'deep-research-subagents'),
					),
				)
				.limit(1)
			if (!skill) throw new Error('deep-research-subagents skill not seeded')
			const attachRows = await db
				.select({ actorId: agentSkills.actorId })
				.from(agentSkills)
				.where(eq(agentSkills.workspaceSkillId, skill.id))
			expect(attachRows.map((r) => r.actorId)).toEqual([researcher?.id])
		})

		it('gives a fresh workspace the pdf, docx, xlsx and webapp-testing skills on Chief of Staff and Researcher', async () => {
			const app = createApp()

			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'File Skills' }),
			)
			const ws = await createRes.json()

			for (const name of ['pdf-files', 'docx-files', 'xlsx-files', 'webapp-testing']) {
				const [skill] = await db
					.select({ id: workspaceSkills.id, content: workspaceSkills.content })
					.from(workspaceSkills)
					.where(and(eq(workspaceSkills.workspaceId, ws.id), eq(workspaceSkills.name, name)))
					.limit(1)
				if (!skill) throw new Error(`${name} skill not seeded`)
				if (name === 'pdf-files') {
					expect(skill.content).toContain('HTML first, PDF last')
					expect(skill.content).toContain('Do not write PDF by hand')
					expect(skill.content).toContain('Visual diff: prove the PDF matches what you built')
				}

				const attached = await db
					.select({ name: actors.name })
					.from(agentSkills)
					.innerJoin(actors, eq(agentSkills.actorId, actors.id))
					.where(eq(agentSkills.workspaceSkillId, skill.id))
				expect(attached.map((r) => r.name).sort()).toEqual(['Chief of Staff', 'Researcher'])
			}
		})

		it('gives a fresh workspace the gmail, hubspot, microsoft and wordpress skills, attached to no agent', async () => {
			const app = createApp()

			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Integration Skills' }),
			)
			const ws = await createRes.json()

			for (const name of [
				'gmail-mail',
				'hubspot-crm',
				'icloud-mail',
				'microsoft-365',
				'wordpress-site',
			]) {
				const [skill] = await db
					.select({ id: workspaceSkills.id, isValid: workspaceSkills.isValid })
					.from(workspaceSkills)
					.where(and(eq(workspaceSkills.workspaceId, ws.id), eq(workspaceSkills.name, name)))
					.limit(1)
				if (!skill) throw new Error(`${name} skill not seeded`)
				expect(skill.isValid).toBe(true)

				const attached = await db
					.select({ name: actors.name })
					.from(agentSkills)
					.innerJoin(actors, eq(agentSkills.actorId, actors.id))
					.where(eq(agentSkills.workspaceSkillId, skill.id))
				expect(attached).toEqual([])
			}
		})

		it('seeds no hand-made loops: Workspace improvements and Knowledge Wiki come from the marketplace', async () => {
			const app = createApp()

			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Loops Seeded' }),
			)
			const ws = await createRes.json()

			// No marketplace seeded in this test, so nothing is installed and nothing is seeded by hand.
			const loopRows = await db
				.select({ id: objects.id, title: objects.title })
				.from(objects)
				.where(and(eq(objects.workspaceId, ws.id), eq(objects.type, 'loop')))
			expect(loopRows).toEqual([])
		})

		describe('Knowledge Wiki marketplace install', () => {
			async function knowledgeWikiRows(workspaceId: string) {
				return db
					.select({ id: installedLoops.id, objectId: installedLoops.objectId })
					.from(installedLoops)
					.innerJoin(marketplaceLoops, eq(installedLoops.sourceLoopId, marketplaceLoops.id))
					.where(
						and(
							eq(installedLoops.workspaceId, workspaceId),
							eq(marketplaceLoops.slug, KNOWLEDGE_WIKI_LOOP_SLUG),
						),
					)
			}

			async function curatorsIn(workspaceId: string) {
				return db
					.select({ id: actors.id, metadata: actors.metadata })
					.from(workspaceMembers)
					.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
					.where(
						and(
							eq(workspaceMembers.workspaceId, workspaceId),
							eq(actors.name, 'Knowledge Curator'),
						),
					)
			}

			it('installs the marketplace Knowledge Wiki into a new workspace, with one Curator and both tabs', async () => {
				onTestFinished(async () => {
					await sql`TRUNCATE marketplace_loops, marketplace_loop_items CASCADE`
				})
				await sql`TRUNCATE marketplace_loops, marketplace_loop_items CASCADE`
				await seedMarketplaceLoops(db)

				const storage = createMemoryStorage()
				const agentStorage = new AgentStorageManager(storage, db)
				const app = createApp(agentStorage, storage)

				const createRes = await app.request(
					jsonRequest('POST', '/api/workspaces', { name: 'Wiki Install' }),
				)
				expect(createRes.status).toBe(201)
				const ws = await createRes.json()

				const installs = await knowledgeWikiRows(ws.id)
				expect(installs).toHaveLength(1)

				const curators = await curatorsIn(ws.id)
				expect(curators).toHaveLength(1)
				expect(
					(curators[0]?.metadata as { source_item_id?: string } | null)?.source_item_id,
				).toBeTruthy()

				const [loopObject] = await db
					.select({ title: objects.title, metadata: objects.metadata })
					.from(objects)
					.where(and(eq(objects.workspaceId, ws.id), eq(objects.id, installs[0]?.objectId ?? '')))
				expect(loopObject?.title).toBe(KNOWLEDGE_WIKI_LOOP_NAME)
				expect(readLoopViews(loopObject?.metadata ?? {})).toHaveLength(2)

				// The old hand-made copy is gone: the install is the only Knowledge Wiki loop.
				const wikiLoops = await db
					.select({ id: objects.id })
					.from(objects)
					.where(
						and(
							eq(objects.workspaceId, ws.id),
							eq(objects.type, 'loop'),
							eq(objects.title, 'Knowledge Wiki → digest'),
						),
					)
				expect(wikiLoops).toHaveLength(0)

				// Running the bootstrap again installs nothing new and adds no second Curator.
				await bootstrapDefaultAgents(db, agentStorage, ws.id, getTestActorId())
				await installDefaultMarketplaceLoops(db, agentStorage, storage, ws.id, getTestActorId())
				expect(await knowledgeWikiRows(ws.id)).toHaveLength(1)
				expect(await curatorsIn(ws.id)).toHaveLength(1)
			})

			it('still creates the workspace when the marketplace has no Knowledge Wiki yet', async () => {
				await sql`TRUNCATE marketplace_loops, marketplace_loop_items CASCADE`

				const storage = createMemoryStorage()
				const app = createApp(new AgentStorageManager(storage, db), storage)

				const createRes = await app.request(
					jsonRequest('POST', '/api/workspaces', { name: 'No Marketplace Yet' }),
				)
				expect(createRes.status).toBe(201)
				const ws = await createRes.json()

				expect(await knowledgeWikiRows(ws.id)).toHaveLength(0)
				expect(await curatorsIn(ws.id)).toHaveLength(0)
			})
		})

		describe('Workspace improvements marketplace install', () => {
			it("installs it into a new workspace on the workspace's own Coach and Chief of Staff, with no second agent", async () => {
				onTestFinished(async () => {
					await sql`TRUNCATE marketplace_loops, marketplace_loop_items CASCADE`
				})
				await sql`TRUNCATE marketplace_loops, marketplace_loop_items CASCADE`
				await seedMarketplaceLoops(db)

				const storage = createMemoryStorage()
				const agentStorage = new AgentStorageManager(storage, db)
				const app = createApp(agentStorage, storage)

				const createRes = await app.request(
					jsonRequest('POST', '/api/workspaces', { name: 'Improvements Install' }),
				)
				expect(createRes.status).toBe(201)
				const ws = await createRes.json()

				const installs = await db
					.select({ id: installedLoops.id, objectId: installedLoops.objectId })
					.from(installedLoops)
					.innerJoin(marketplaceLoops, eq(installedLoops.sourceLoopId, marketplaceLoops.id))
					.where(
						and(
							eq(installedLoops.workspaceId, ws.id),
							eq(marketplaceLoops.slug, WORKSPACE_IMPROVEMENTS_LOOP_SLUG),
						),
					)
				expect(installs).toHaveLength(1)

				// One flow with that name, linked to the marketplace, with its Results tab.
				const flows = await db
					.select({ id: objects.id, metadata: objects.metadata })
					.from(objects)
					.where(
						and(
							eq(objects.workspaceId, ws.id),
							eq(objects.type, 'loop'),
							eq(objects.title, WORKSPACE_IMPROVEMENTS_LOOP_NAME),
						),
					)
				expect(flows).toHaveLength(1)
				expect(flows[0]?.id).toBe(installs[0]?.objectId)
				expect(readLoopViews(flows[0]?.metadata ?? {}).map((v) => v.name)).toEqual(['Results'])

				// Its two triggers run on the workspace's own agents, and no agent was cloned.
				const members = await db
					.select({ id: actors.id, name: actors.name })
					.from(workspaceMembers)
					.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
					.where(eq(workspaceMembers.workspaceId, ws.id))
				const idOf = (name: string) => {
					const rows = members.filter((m) => m.name === name)
					expect(rows).toHaveLength(1)
					return rows[0]?.id
				}
				const flowTriggers = (
					await db
						.select({
							name: triggers.name,
							targetActorId: triggers.targetActorId,
							metadata: triggers.metadata,
						})
						.from(triggers)
						.where(eq(triggers.workspaceId, ws.id))
				).filter(
					(t) =>
						(t.metadata as { installed_loop_id?: string } | null)?.installed_loop_id ===
						installs[0]?.id,
				)
				expect(Object.fromEntries(flowTriggers.map((t) => [t.name, t.targetActorId]))).toEqual({
					'Coach sweep (Mon, Wed, Fri 23:15 UTC)': idOf('Workspace Coach'),
					'Owner heartbeat (daily 08:10 UTC)': idOf('Chief of Staff'),
				})

				// Running the bootstrap again installs nothing new.
				await installDefaultMarketplaceLoops(db, agentStorage, storage, ws.id, getTestActorId())
				const again = await db
					.select({ id: installedLoops.id })
					.from(installedLoops)
					.where(eq(installedLoops.workspaceId, ws.id))
				expect(again.filter((r) => r.id === installs[0]?.id)).toHaveLength(1)
			})
		})

		it('re-invoking bootstrapDefaultAgents inserts zero new loop objects', async () => {
			const app = createApp()

			const createRes = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Idempotent Loop Seed' }),
			)
			const ws = await createRes.json()

			const agentStorage = new AgentStorageManager(createMemoryStorage(), db)
			await bootstrapDefaultAgents(db, agentStorage, ws.id, getTestActorId())
			await bootstrapDefaultAgents(db, agentStorage, ws.id, getTestActorId())

			const loopRows = await db
				.select({ id: objects.id })
				.from(objects)
				.where(and(eq(objects.workspaceId, ws.id), eq(objects.type, 'loop')))

			// No flow is seeded by the bootstrap any more: Workspace improvements arrives as a marketplace install.
			expect(loopRows).toHaveLength(0)
		})

		it('leaves three pre-existing workspaces byte-identical when a new workspace is seeded', async () => {
			// Create three workspaces with their own actor lists directly, bypassing
			// the seed path — these represent workspaces that existed before the T2
			// code path shipped.
			const preExistingIds: string[] = []
			const snapshots = new Map<string, string[]>()
			for (let i = 0; i < 3; i++) {
				const [ws] = await db
					.insert(workspacesTable)
					.values({ name: `Pre-existing ${i}`, createdBy: getTestActorId() })
					.returning()
				if (!ws) throw new Error('failed to insert pre-existing workspace')
				preExistingIds.push(ws.id)
				await db.insert(workspaceMembers).values({
					workspaceId: ws.id,
					actorId: getTestActorId(),
					role: 'owner',
				})
				// Attach a couple of arbitrary actors to make the snapshot non-trivial.
				for (let k = 0; k < 2; k++) {
					const extra = await insertActor(db, {
						name: `Legacy Actor ${i}-${k}`,
						email: `legacy-${i}-${k}@test.com`,
					})
					if (!extra) throw new Error('failed to insert legacy actor')
					await db.insert(workspaceMembers).values({
						workspaceId: ws.id,
						actorId: extra.id,
						role: 'member',
					})
				}
				snapshots.set(ws.id, await memberActorIdsFor(ws.id))
			}

			// Now create a fresh workspace via the route.
			const app = createApp()
			const res = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Fresh Workspace' }),
			)
			expect(res.status).toBe(201)

			// Every pre-existing workspace's member list is byte-identical to its
			// snapshot — creating a new workspace didn't touch them.
			for (const id of preExistingIds) {
				const now = await memberActorIdsFor(id)
				expect(now).toEqual(snapshots.get(id))
			}
		})

		it('returns 500 naming the failed agent and rolls back workspace/member/actor rows when seeding fails on the 4th agent', async () => {
			// Agents seed in DEFAULT_AGENT_IDS order — Workspace Coach, Chief of
			// Staff, Driver, then Signal Analyst. A trigger that rejects the Signal Analyst
			// actor insert fails the 4th agent after agents 1-3 are already written
			// into the transaction, running the real seed code. Everything —
			// including those three partial actor inserts — must roll back.
			onTestFinished(async () => {
				await sql`drop trigger if exists test_reject_signal_analyst on actors`
				await sql`drop function if exists test_reject_signal_analyst()`
			})
			await sql`
				create function test_reject_signal_analyst() returns trigger as $$
				begin
					if new.name = 'Signal Analyst' then
						raise exception 'mock failure on 4th agent';
					end if;
					return new;
				end;
				$$ language plpgsql
			`
			await sql`
				create trigger test_reject_signal_analyst before insert on actors
				for each row execute function test_reject_signal_analyst()
			`

			const workspacesBefore = await db.select({ id: workspacesTable.id }).from(workspacesTable)
			const membersBefore = await db
				.select({ actorId: workspaceMembers.actorId, workspaceId: workspaceMembers.workspaceId })
				.from(workspaceMembers)
			const actorsBefore = await db.select({ id: actors.id }).from(actors)

			const app = createApp()
			const res = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Should Rollback' }),
			)

			expect(res.status).toBe(500)
			const body = (await res.json()) as {
				error: { code: string; message: string; details?: { field: string; message: string }[] }
			}
			expect(body.error.code).toBe('INTERNAL_ERROR')
			expect(body.error.message).toContain('signal_analyst')
			expect(body.error.details).toEqual(
				expect.arrayContaining([{ field: 'agent_id', message: 'signal_analyst' }]),
			)

			// No workspace row, no member row, no actor row survived the aborted request.
			const workspacesAfter = await db.select({ id: workspacesTable.id }).from(workspacesTable)
			expect(workspacesAfter.length).toBe(workspacesBefore.length)

			const membersAfter = await db
				.select({ actorId: workspaceMembers.actorId, workspaceId: workspaceMembers.workspaceId })
				.from(workspaceMembers)
			expect(membersAfter.length).toBe(membersBefore.length)

			const actorsAfter = await db.select({ id: actors.id }).from(actors)
			expect(actorsAfter.length).toBe(actorsBefore.length)

			// PostHog `workspace_created` must NOT fire — the workspace never
			// committed. Emitting on the rollback path would poison the activation
			// cohort with phantom workspaces.
			expect(capturePosthogEventMock).not.toHaveBeenCalled()
		})

		it('emits the workspace_created PostHog event exactly once per successful creation with workspace_id in properties', async () => {
			const app = createApp()

			const res = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'PostHog Emit' }),
			)
			expect(res.status).toBe(201)
			const ws = await res.json()

			// Workspace setup also sends first_agent_created, so look at the
			// workspace_created calls only.
			const created = capturePosthogEventMock.mock.calls.filter(
				([name]) => name === 'workspace_created',
			)
			expect(created).toHaveLength(1)
			const [event, distinctId, properties] = created[0] as [
				string,
				string,
				Record<string, unknown>,
			]
			expect(event).toBe('workspace_created')
			expect(distinctId).toBe(ws.id)
			expect(properties.workspace_id).toBe(ws.id)
		})
	})

	describe('POST /api/workspaces/:id/members', () => {
		it('is idempotent when the actor is already a member', async () => {
			const app = createApp()

			const created = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Member Dedup' }),
			)
			expect(created.status).toBe(201)
			const ws = await created.json()
			// Trial seats exactly one human (the owner); this test is about the
			// re-add being a no-op, not about the cap.
			await setWorkspacePlan(db, ws.id, 'pro')

			const newMember = await insertActor(db, { type: 'agent', createdBy: getTestActorId() })

			const first = await app.request(
				jsonRequest('POST', `/api/workspaces/${ws.id}/members`, { actor_id: newMember.id }),
			)
			expect(first.status).toBe(201)
			expect(await first.json()).toEqual({ added: true })

			// Re-adding used to violate workspace_members_workspace_id_actor_id_pk
			// and surface as an unhandled 500 (Sentry MASKIN-DEV-9).
			const second = await app.request(
				jsonRequest('POST', `/api/workspaces/${ws.id}/members`, { actor_id: newMember.id }),
			)
			expect(second.status).toBe(201)
			expect(await second.json()).toEqual({ added: false })

			const rows = await db
				.select({ role: workspaceMembers.role })
				.from(workspaceMembers)
				.where(
					and(eq(workspaceMembers.workspaceId, ws.id), eq(workspaceMembers.actorId, newMember.id)),
				)
			expect(rows).toHaveLength(1)
			expect(rows[0]?.role).toBe('member')
		})

		it('does not downgrade an existing admin when re-added as a member', async () => {
			const app = createApp()

			const created = await app.request(
				jsonRequest('POST', '/api/workspaces', { name: 'Member No Downgrade' }),
			)
			expect(created.status).toBe(201)
			const ws = await created.json()
			await setWorkspacePlan(db, ws.id, 'pro')

			const admin = await insertActor(db, { type: 'agent', createdBy: getTestActorId() })

			const first = await app.request(
				jsonRequest('POST', `/api/workspaces/${ws.id}/members`, {
					actor_id: admin.id,
					role: 'admin',
				}),
			)
			expect(first.status).toBe(201)
			expect(await first.json()).toEqual({ added: true })

			// This is the reason the route uses onConflictDoNothing rather than
			// onConflictDoUpdate: a re-add carrying the default role must not
			// silently strip an existing admin of their privileges. With DoUpdate
			// this second call rewrites role to 'member' and the assertion below
			// fails.
			const second = await app.request(
				jsonRequest('POST', `/api/workspaces/${ws.id}/members`, {
					actor_id: admin.id,
					role: 'member',
				}),
			)
			expect(second.status).toBe(201)
			expect(await second.json()).toEqual({ added: false })

			const rows = await db
				.select({ role: workspaceMembers.role })
				.from(workspaceMembers)
				.where(and(eq(workspaceMembers.workspaceId, ws.id), eq(workspaceMembers.actorId, admin.id)))
			expect(rows).toHaveLength(1)
			expect(rows[0]?.role).toBe('admin')
		})
	})

	describe('default chat agent', () => {
		async function chiefOfStaffIdFor(workspaceId: string): Promise<string | undefined> {
			const rows = await db
				.select({ actorId: actors.id, name: actors.name })
				.from(workspaceMembers)
				.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
				.where(eq(workspaceMembers.workspaceId, workspaceId))
			return rows.find((r) => r.name === 'Chief of Staff')?.actorId
		}

		it('defaults a newly created workspace to its own Chief of Staff actor', async () => {
			const app = createApp()

			const res = await app.request(jsonRequest('POST', '/api/workspaces', { name: 'Default CoS' }))
			expect(res.status).toBe(201)
			const ws = await res.json()

			const chiefId = await chiefOfStaffIdFor(ws.id)
			expect(chiefId).toBeDefined()
			expect(ws.settings.default_agent_id).toBe(chiefId)
		})

		it('does not overwrite an explicit default_agent_id supplied at creation', async () => {
			const app = createApp()
			const explicitAgentId = randomUUID()

			const res = await app.request(
				jsonRequest('POST', '/api/workspaces', {
					name: 'Explicit Default',
					settings: { default_agent_id: explicitAgentId },
				}),
			)
			expect(res.status).toBe(201)
			const ws = await res.json()

			expect(ws.settings.default_agent_id).toBe(explicitAgentId)

			const [row] = await db
				.select({ settings: workspacesTable.settings })
				.from(workspacesTable)
				.where(eq(workspacesTable.id, ws.id))
			expect((row?.settings as { default_agent_id?: string })?.default_agent_id).toBe(
				explicitAgentId,
			)
		})
	})
})
