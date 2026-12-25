import { randomUUID } from 'node:crypto'
import { hashApiKey } from '@maskin/auth'
import { PLATFORM_MCP_PRESET, WORKSPACE_COACH_DEFAULT } from '@maskin/shared'
import { PlanCapExceededError } from '../../lib/llm-routing'
import { heartbeatCronExpression } from '../../services/default-heartbeat'
import { DEFAULT_AGENT_IDS } from '../../services/workspace-bootstrap'
import { buildActor, buildCreateActorBody, buildSession, buildWorkspaceMember } from '../factories'
import { jsonDelete, jsonGet, jsonRequest } from '../helpers'
import { createMockAgentStorage, createSessionTestApp, createTestApp } from '../setup'

const desktopRemove = vi.hoisted(() => vi.fn())
vi.mock('../../services/workspace-desktop', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/workspace-desktop')>()),
	createWorkspaceDesktopService: () => ({ remove: desktopRemove }),
}))

const authEvents = vi.hoisted(() => vi.fn())
vi.mock('../../lib/sign-in', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/sign-in')>()),
	trackAuthCompleted: authEvents,
}))

const { default: actorsRoutes } = await import('../../routes/actors')

describe('Actors Routes', () => {
	describe('POST /api/actors', () => {
		it('creates a human actor and returns 201', async () => {
			const actor = buildActor()
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			// insert returns the created actor
			mockResults.insert = [actor]

			const res = await app.request(jsonRequest('POST', '/api/actors', buildCreateActorBody()))

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.id).toBe(actor.id)
			expect(body.api_key).toBeDefined()
			expect(body.type).toBe('human')
		})

		it('saves a human email trimmed and lower-case', async () => {
			const actor = buildActor()
			const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.insert = [actor]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/actors',
					buildCreateActorBody({ email: 'Ann@Test.COM', auto_create_workspace: false }),
				),
			)

			expect(res.status).toBe(201)
			expect(calls.inserts[0]).toMatchObject({ email: 'ann@test.com' })
		})

		it('refuses a human sign-up when the email exists in another case', async () => {
			const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.select = [{ id: randomUUID() }]

			const res = await app.request(
				jsonRequest('POST', '/api/actors', buildCreateActorBody({ email: 'ann@test.com' })),
			)

			expect(res.status).toBe(409)
			expect(calls.inserts).toHaveLength(0)
		})

		it('counts a password sign-up once, with kind and method only', async () => {
			authEvents.mockReset()
			const actor = buildActor()
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.insert = [actor]

			const res = await app.request(
				jsonRequest('POST', '/api/actors', buildCreateActorBody({ auto_create_workspace: false })),
			)

			expect(res.status).toBe(201)
			expect(authEvents).toHaveBeenCalledTimes(1)
			expect(authEvents).toHaveBeenCalledWith(actor.id, { kind: 'signup', method: 'password' })
		})

		it('stores only the hash of the primary key it returns', async () => {
			const actor = buildActor()
			const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.insert = [actor]

			const res = await app.request(
				jsonRequest('POST', '/api/actors', buildCreateActorBody({ auto_create_workspace: false })),
			)

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.api_key).toMatch(/^ank_/)
			// inserts: [actor, api key]
			expect(calls.inserts[0]).not.toHaveProperty('apiKey')
			expect(calls.inserts[1]).toMatchObject({
				actorId: actor.id,
				kind: 'primary',
				keyHash: hashApiKey(body.api_key),
			})
			expect(JSON.stringify(calls.inserts)).not.toContain(body.api_key)
		})

		it('never returns passwordHash (or any undeclared column) on signup', async () => {
			const actor = buildActor({ passwordHash: 'argon2id$secret-hash', metadata: { internal: 1 } })
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.insert = [actor]

			const res = await app.request(jsonRequest('POST', '/api/actors', buildCreateActorBody()))

			expect(res.status).toBe(201)
			const text = await res.text()
			const body = JSON.parse(text)
			expect(body.passwordHash).toBeUndefined()
			expect(body.password_hash).toBeUndefined()
			expect(body.apiKey).toBeUndefined()
			expect(body.metadata).toBeUndefined()
			expect(text).not.toContain('argon2id$secret-hash')
			expect(body.api_key).toMatch(/^ank_/)
		})

		describe('creating an agent', () => {
			const CALLER_ID = '00000000-0000-0000-0000-0000000000c1'
			const WORKSPACE_ID = '00000000-0000-0000-0000-0000000000a1'
			const bearer = { Authorization: 'Bearer ank_testcaller' }

			function createAgentRequest(
				overrides: Record<string, unknown> = {},
				headers: Record<string, string> | undefined = bearer,
			) {
				return jsonRequest(
					'POST',
					'/api/actors',
					buildCreateActorBody({ type: 'agent', workspace_id: WORKSPACE_ID, ...overrides }),
					headers,
				)
			}

			// Select order in the handler: the API key lookup, the caller's membership
			// of workspace_id, then (only when tools/llm_config are sent) the caller's
			// role.
			function callerIsMember(
				mockResults: Record<string, unknown[]>,
				callerType = 'human',
				role?: 'owner' | 'admin' | 'member',
			) {
				mockResults.selectQueue = [
					[{ id: CALLER_ID, type: callerType }],
					[{ actorId: CALLER_ID, role: 'member' }],
					...(role ? [[{ role, type: callerType }]] : []),
				]
			}

			it('creates an agent for a member caller, born as a member of the workspace', async () => {
				const actor = buildActor({ type: 'agent' })
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
				mockResults.insert = [actor]
				callerIsMember(mockResults)

				const res = await app.request(createAgentRequest({ system_prompt: 'You are a test agent' }))

				expect(res.status).toBe(201)
				const body = await res.json()
				expect(body.type).toBe('agent')
				expect(body.workspace_id).toBe(WORKSPACE_ID)
				// inserts: [actor, api key, workspace member, workspace_member event]
				expect(calls.inserts[0]).toMatchObject({ type: 'agent', createdBy: CALLER_ID })
				expect(calls.inserts[1]).toMatchObject({ actorId: actor.id, kind: 'primary' })
				expect(calls.inserts[2]).toMatchObject({
					workspaceId: WORKSPACE_ID,
					actorId: actor.id,
					role: 'member',
				})
			})

			it('gives the new agent a daily Heartbeat trigger, written in the same transaction', async () => {
				const actor = buildActor({ type: 'agent' })
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
				mockResults.insert = [actor]
				callerIsMember(mockResults)

				const res = await app.request(createAgentRequest())

				expect(res.status).toBe(201)
				// inserts: [actor, api key, workspace member, workspace_member event, Heartbeat trigger, trigger event]
				expect(calls.inserts[4]).toMatchObject({
					workspaceId: WORKSPACE_ID,
					name: 'Heartbeat',
					type: 'cron',
					targetActorId: actor.id,
					enabled: true,
					config: { expression: heartbeatCronExpression(actor.id) },
				})
				expect(calls.inserts[5]).toMatchObject({
					entityType: 'trigger',
					action: 'created',
					workspaceId: WORKSPACE_ID,
				})
			})

			it('lets an agent caller create an agent', async () => {
				const actor = buildActor({ type: 'agent' })
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
				mockResults.insert = [actor]
				callerIsMember(mockResults, 'agent')

				const res = await app.request(createAgentRequest())

				expect(res.status).toBe(201)
				expect(calls.inserts[0]).toMatchObject({ createdBy: CALLER_ID })
				expect(calls.inserts[2]).toMatchObject({ role: 'member' })
			})

			it('defaults the Maskin MCP into tools when creating an agent without tools', async () => {
				const actor = buildActor({ type: 'agent' })
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
				mockResults.insert = [actor]
				callerIsMember(mockResults)

				const res = await app.request(createAgentRequest())

				expect(res.status).toBe(201)
				const inserted = calls.inserts[0] as { tools?: { mcpServers: Record<string, unknown> } }
				expect(inserted.tools?.mcpServers.maskin).toEqual(PLATFORM_MCP_PRESET)
			})

			it('preserves a caller-provided maskin MCP entry for a human admin', async () => {
				const actor = buildActor({ type: 'agent' })
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
				mockResults.insert = [actor]
				callerIsMember(mockResults, 'human', 'admin')
				const custom = { type: 'http' as const, url: 'https://custom/mcp', headers: {} }

				const res = await app.request(
					createAgentRequest({ tools: { mcpServers: { maskin: custom } } }),
				)

				expect(res.status).toBe(201)
				const inserted = calls.inserts[0] as {
					tools?: { mcpServers: { maskin: { url: string } } }
				}
				expect(inserted.tools?.mcpServers.maskin.url).toBe('https://custom/mcp')
			})

			it('returns 401 and writes nothing without an Authorization header', async () => {
				const { app, calls } = createTestApp(actorsRoutes, '/api/actors')

				const res = await app.request(createAgentRequest({}, undefined))

				expect(res.status).toBe(401)
				expect(calls.inserts).toHaveLength(0)
			})

			it('returns 401 and writes nothing for an unknown API key', async () => {
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
				mockResults.selectQueue = [[]]

				const res = await app.request(createAgentRequest())

				expect(res.status).toBe(401)
				expect(calls.inserts).toHaveLength(0)
			})

			it('returns 404 and writes nothing when the caller is not a member of workspace_id', async () => {
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
				mockResults.selectQueue = [[{ id: CALLER_ID, type: 'human' }], []]

				const res = await app.request(createAgentRequest())

				expect(res.status).toBe(404)
				expect(calls.inserts).toHaveLength(0)
			})

			it('returns 400 when an agent names no workspace and does not ask for its own', async () => {
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
				mockResults.selectQueue = [[{ id: CALLER_ID, type: 'human' }]]

				const res = await app.request(createAgentRequest({ workspace_id: undefined }))

				expect(res.status).toBe(400)
				expect(calls.inserts).toHaveLength(0)
			})

			it('returns 400 when workspace_id is sent together with auto_create_workspace', async () => {
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
				mockResults.selectQueue = [[{ id: CALLER_ID, type: 'human' }]]

				const res = await app.request(createAgentRequest({ auto_create_workspace: true }))

				expect(res.status).toBe(400)
				expect(calls.inserts).toHaveLength(0)
			})

			it('returns 400 and writes nothing when an agent caller asks for auto_create_workspace', async () => {
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
				mockResults.selectQueue = [[{ id: CALLER_ID, type: 'agent' }]]

				const res = await app.request(
					createAgentRequest({ workspace_id: undefined, auto_create_workspace: true }),
				)

				expect(res.status).toBe(400)
				const body = await res.json()
				expect(body.error.details?.[0]?.field).toBe('auto_create_workspace')
				expect(calls.inserts).toHaveLength(0)
			})

			it('still lets a human caller create an agent with its own workspace', async () => {
				const actor = buildActor({ type: 'agent' })
				const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
				mockResults.selectQueue = [[{ id: CALLER_ID, type: 'human' }]]
				// actor insert, then the new workspace row; the default roster that
				// provisionWorkspace seeds after it falls through to the static fallback.
				mockResults.insertQueue = [[actor], [{}], [{ id: randomUUID(), name: 'ws' }], [{}]]
				mockResults.insert = [{ id: randomUUID() }]

				const res = await app.request(
					createAgentRequest({ workspace_id: undefined, auto_create_workspace: true }),
				)

				expect(res.status).toBe(201)
				const body = (await res.json()) as { workspace_id?: string }
				expect(body.workspace_id).toBeDefined()
			})

			it.each([
				['tools', { tools: { mcpServers: {} } }],
				['llm_config', { llm_config: { model: 'fake-model' } }],
			])('returns 403 and writes nothing when a human member sends %s', async (_name, extra) => {
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
				callerIsMember(mockResults, 'human', 'member')

				const res = await app.request(createAgentRequest(extra))

				expect(res.status).toBe(403)
				expect(calls.inserts).toHaveLength(0)
			})

			it('returns 403 and writes nothing when an agent caller with the admin role sends tools', async () => {
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
				callerIsMember(mockResults, 'agent', 'admin')

				const res = await app.request(createAgentRequest({ tools: { mcpServers: {} } }))

				expect(res.status).toBe(403)
				expect(calls.inserts).toHaveLength(0)
			})
		})

		it('rejects workspace_id on a human signup', async () => {
			const { app, calls } = createTestApp(actorsRoutes, '/api/actors')

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/actors',
					buildCreateActorBody({
						type: 'human',
						workspace_id: '00000000-0000-0000-0000-0000000000a1',
					}),
				),
			)

			expect(res.status).toBe(400)
			expect(calls.inserts).toHaveLength(0)
		})

		it('seeds Workspace Coach without a stored key when auto-creating a workspace', async () => {
			const actor = buildActor({ type: 'human' })
			const coach = buildActor({ type: 'agent', name: 'Workspace Coach', isSystem: true })
			const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
			// provisionWorkspace seeds the FULL default roster in-transaction, one
			// actor insert + one workspaceMembers insert per DEFAULT_AGENT_IDS
			// entry, in that order. The queue must cover every one of them: if it
			// runs dry mid-roster the seed throws SeedAgentError, the transaction
			// rolls back, and signup returns 201 with no workspace — which still
			// satisfies a naive status assertion, so the queue length is what
			// actually keeps this test honest.
			mockResults.insertQueue = [
				[actor], // human actor insert
				[{}], // human primary api_keys insert
				[{}], // human email-on notification_preferences insert
				[{ id: randomUUID(), name: 'ws' }], // workspaces insert
				[{}], // owner workspaceMembers insert
				[coach], // workspace_coach actor insert
				[{}], // workspace_coach workspaceMembers insert
				...DEFAULT_AGENT_IDS.slice(1).flatMap((agentId) => [
					[buildActor({ type: 'agent', name: agentId, isSystem: false })],
					[{}],
				]),
			]

			const res = await app.request(
				jsonRequest('POST', '/api/actors', buildCreateActorBody({ type: 'human' })),
			)

			expect(res.status).toBe(201)
			// The workspace must have actually been provisioned — a rolled-back
			// transaction surfaces here as a missing id plus the failure flag.
			const body = (await res.clone().json()) as {
				workspace_id?: string
				workspace_provisioning_failed?: boolean
			}
			expect(body.workspace_id).toBeDefined()
			expect(body.workspace_provisioning_failed).toBeUndefined()
			// inserts: [actor, api key, email prefs, workspace, owner-member, coach, coach-member]
			const coachInsert = calls.inserts[5] as { apiKey?: string; isSystem?: boolean }
			expect(coachInsert.isSystem).toBe(true)
			// Seeded agents get a key per session launch, never a stored one.
			expect(coachInsert).not.toHaveProperty('apiKey')
			expect(calls.inserts[1]).toMatchObject({ actorId: actor.id, kind: 'primary' })
		})

		it('does not default tools when creating a human actor', async () => {
			const actor = buildActor({ type: 'human' })
			const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.insert = [actor]

			const res = await app.request(
				jsonRequest('POST', '/api/actors', buildCreateActorBody({ type: 'human' })),
			)

			expect(res.status).toBe(201)
			const inserted = calls.inserts[0] as { tools?: unknown }
			expect(inserted.tools).toBeUndefined()
		})
	})

	describe('GET /api/actors', () => {
		it('returns 200 with list of actors annotated with workspace memberships', async () => {
			const a1 = buildActor({ type: 'human', name: 'Alice', email: 'a@test.com' })
			const a2 = buildActor({ type: 'agent', name: 'Bot', email: null })
			const wsId = '00000000-0000-0000-0000-000000000001'
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			// Without pagination: caller's workspaces, then membership rows.
			mockResults.selectQueue = [
				[{ workspaceId: wsId }],
				[
					{
						id: a1.id,
						type: a1.type,
						name: a1.name,
						email: a1.email,
						workspaceId: wsId,
						workspaceName: 'Acme',
						role: 'owner',
					},
					{
						id: a2.id,
						type: a2.type,
						name: a2.name,
						email: a2.email,
						workspaceId: wsId,
						workspaceName: 'Acme',
						role: 'member',
					},
				],
			]

			const res = await app.request(jsonGet('/api/actors'))

			expect(res.status).toBe(200)
			expect(res.headers.get('x-total-count')).toBe('2')
			const body = await res.json()
			expect(body).toHaveLength(2)
			expect(body[0].workspaces).toEqual([{ id: wsId, name: 'Acme', role: 'owner' }])
			expect(body[1].workspaces).toEqual([{ id: wsId, name: 'Acme', role: 'member' }])
		})

		it('groups workspace memberships per actor when an actor belongs to multiple workspaces', async () => {
			const actor = buildActor({ type: 'agent', name: 'Bot', email: null })
			const ws1 = '00000000-0000-0000-0000-000000000001'
			const ws2 = '00000000-0000-0000-0000-000000000002'
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[{ workspaceId: ws1 }, { workspaceId: ws2 }],
				[
					{
						id: actor.id,
						type: actor.type,
						name: actor.name,
						email: actor.email,
						workspaceId: ws1,
						workspaceName: 'Acme',
						role: 'member',
					},
					{
						id: actor.id,
						type: actor.type,
						name: actor.name,
						email: actor.email,
						workspaceId: ws2,
						workspaceName: 'Beta',
						role: 'owner',
					},
				],
			]

			const res = await app.request(jsonGet('/api/actors'))

			expect(res.status).toBe(200)
			expect(res.headers.get('x-total-count')).toBe('1')
			const body = await res.json()
			expect(body).toHaveLength(1)
			expect(body[0].workspaces).toEqual([
				{ id: ws1, name: 'Acme', role: 'member' },
				{ id: ws2, name: 'Beta', role: 'owner' },
			])
		})

		it('returns empty list when actor has no workspaces', async () => {
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.select = []

			const res = await app.request(jsonGet('/api/actors'))

			expect(res.status).toBe(200)
			expect(res.headers.get('x-total-count')).toBe('0')
			const body = await res.json()
			expect(body).toHaveLength(0)
		})

		it('paginates workspace-scoped listing and surfaces total count beyond the page cap', async () => {
			const wsId = '00000000-0000-0000-0000-000000000001'
			const a1 = buildActor({ type: 'human', name: 'Alice', email: null })
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			// Workspace-scoped paginated path runs two parallel queries: page + count.
			mockResults.selectQueue = [
				[
					{
						id: a1.id,
						type: a1.type,
						name: a1.name,
						email: a1.email,
						isSystem: a1.isSystem,
						role: 'member',
					},
				],
				[{ value: 1234 }],
			]

			const res = await app.request(
				jsonGet('/api/actors?limit=1&offset=0', { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			expect(res.headers.get('x-total-count')).toBe('1234')
			const body = await res.json()
			expect(body).toHaveLength(1)
			expect(body[0].id).toBe(a1.id)
		})

		it('rejects oversized limit query at the boundary', async () => {
			const wsId = '00000000-0000-0000-0000-000000000001'
			const { app } = createTestApp(actorsRoutes, '/api/actors')

			const res = await app.request(jsonGet('/api/actors?limit=999', { 'x-workspace-id': wsId }))

			expect(res.status).toBe(400)
		})

		describe('with ?ids= filter', () => {
			const id1 = '11111111-1111-1111-1111-111111111111'
			const id2 = '22222222-2222-2222-2222-222222222222'
			const wsId = '00000000-0000-0000-0000-000000000001'

			it('returns only the requested actors (workspace-scoped branch)', async () => {
				const a1 = buildActor({ id: id1, type: 'human', name: 'Alice', email: 'a@test.com' })
				const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
				mockResults.select = [{ ...a1, role: 'owner' }]

				const res = await app.request(
					jsonGet(`/api/actors?ids=${id1},${id2}`, { 'x-workspace-id': wsId }),
				)

				expect(res.status).toBe(200)
				const body = await res.json()
				expect(body).toHaveLength(1)
				expect(body[0].id).toBe(id1)
			})

			it('returns only the requested actors (cross-workspace branch)', async () => {
				const a1 = buildActor({ id: id1, type: 'human', name: 'Alice', email: 'a@test.com' })
				const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
				mockResults.selectQueue = [
					[{ workspaceId: wsId }],
					[
						{
							id: a1.id,
							type: a1.type,
							name: a1.name,
							email: a1.email,
							workspaceId: wsId,
							workspaceName: 'Acme',
							role: 'owner',
						},
					],
				]

				const res = await app.request(jsonGet(`/api/actors?ids=${id1}`))

				expect(res.status).toBe(200)
				const body = await res.json()
				expect(body).toHaveLength(1)
				expect(body[0].id).toBe(a1.id)
			})

			it('returns 400 when ids contains a non-UUID value', async () => {
				const { app } = createTestApp(actorsRoutes, '/api/actors')

				const res = await app.request(jsonGet(`/api/actors?ids=${id1},not-a-uuid`))

				expect(res.status).toBe(400)
			})

			it('returns 400 when ids exceeds the 200 entry cap', async () => {
				const { app } = createTestApp(actorsRoutes, '/api/actors')

				const overflow = Array.from(
					{ length: 201 },
					(_, i) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`,
				).join(',')
				const res = await app.request(jsonGet(`/api/actors?ids=${overflow}`))

				expect(res.status).toBe(400)
			})

			it('returns an empty list when ids is empty after trimming', async () => {
				const { app } = createTestApp(actorsRoutes, '/api/actors')

				const res = await app.request(jsonGet('/api/actors?ids=,,'))

				expect(res.status).toBe(200)
				const body = await res.json()
				expect(body).toEqual([])
			})
		})
	})

	describe('GET /api/actors/:id', () => {
		it('returns 200 when actor found', async () => {
			const actor = buildActor()
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.select = [actor]

			const res = await app.request(jsonGet(`/api/actors/${actor.id}`))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.id).toBe(actor.id)
		})

		it('returns 404 when actor not found', async () => {
			const { app } = createTestApp(actorsRoutes, '/api/actors')

			const res = await app.request(jsonGet('/api/actors/00000000-0000-0000-0000-000000000099'))

			expect(res.status).toBe(404)
		})

		it('exposes is_system field on the response', async () => {
			const systemActor = buildActor({ isSystem: true, type: 'agent', name: 'Workspace Coach' })
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.select = [systemActor]

			const res = await app.request(jsonGet(`/api/actors/${systemActor.id}`))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.isSystem).toBe(true)
		})

		it('exposes isSystem=false for non-system actors', async () => {
			const actor = buildActor()
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.select = [actor]

			const res = await app.request(jsonGet(`/api/actors/${actor.id}`))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.isSystem).toBe(false)
		})

		it('includes id and name of attached workspace skills', async () => {
			const actor = buildActor()
			const skill = { id: randomUUID(), name: 'PDF Extraction' }
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[{ workspaceId: randomUUID() }],
				[{ actorId: actor.id }],
				[actor],
				[skill],
			]

			const res = await app.request(jsonGet(`/api/actors/${actor.id}`))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.skills).toEqual([skill])
		})

		it('returns an empty skills array when no skills are attached', async () => {
			const actor = buildActor()
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[{ workspaceId: randomUUID() }],
				[{ actorId: actor.id }],
				[actor],
				[],
			]

			const res = await app.request(jsonGet(`/api/actors/${actor.id}`))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.skills).toEqual([])
		})

		it('omits role when no X-Workspace-Id header is provided', async () => {
			const actor = buildActor()
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[{ workspaceId: randomUUID() }],
				[{ actorId: actor.id }],
				[actor],
				[],
			]

			const res = await app.request(jsonGet(`/api/actors/${actor.id}`))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.role).toBeUndefined()
		})

		it("returns the actor's membership role when X-Workspace-Id is provided", async () => {
			const wsId = randomUUID()
			const actor = buildActor()
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[{ actorId: 'test-actor-id' }], // caller is a member of the header workspace
				[{ actorId: actor.id }], // target is a member of the header workspace
				[actor],
				[],
				[{ role: 'admin' }],
			]

			const res = await app.request(jsonGet(`/api/actors/${actor.id}`, { 'x-workspace-id': wsId }))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.role).toBe('admin')
		})

		it('returns role: null when the actor is not a member of the given workspace', async () => {
			const wsId = randomUUID()
			const actor = buildActor()
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[{ actorId: 'test-actor-id' }],
				[{ actorId: actor.id }],
				[actor],
				[],
				[],
			]

			const res = await app.request(jsonGet(`/api/actors/${actor.id}`, { 'x-workspace-id': wsId }))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.role).toBeNull()
		})

		it('returns 404 when the caller shares no workspace with the actor', async () => {
			const actor = buildActor({ type: 'agent' })
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			// Caller belongs to workspace A; the actor has no membership in A.
			mockResults.selectQueue = [[{ workspaceId: randomUUID() }], []]
			mockResults.select = []

			const res = await app.request(jsonGet(`/api/actors/${actor.id}`))

			expect(res.status).toBe(404)
		})

		it('returns 404 when the caller belongs to no workspace', async () => {
			const actor = buildActor({ type: 'agent' })
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.select = []

			const res = await app.request(jsonGet(`/api/actors/${actor.id}`))

			expect(res.status).toBe(404)
		})

		it('returns 404 when the actor is not a member of the X-Workspace-Id workspace', async () => {
			const wsId = randomUUID()
			const actor = buildActor({ type: 'agent' })
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [[{ actorId: 'test-actor-id' }], []]
			mockResults.select = [actor]

			const res = await app.request(jsonGet(`/api/actors/${actor.id}`, { 'x-workspace-id': wsId }))

			expect(res.status).toBe(404)
		})

		it('returns 200 when the caller reads their own actor without a shared workspace', async () => {
			const actor = buildActor({ type: 'human' })
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors', actor.id)
			mockResults.select = [actor]

			const res = await app.request(jsonGet(`/api/actors/${actor.id}`))

			expect(res.status).toBe(200)
		})
	})

	describe('PATCH /api/actors/:id', () => {
		it('returns 404 when an agent actor shares no workspace with the caller', async () => {
			const agent = buildActor({ type: 'agent' })
			const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors', 'caller-id')
			// actor type lookup, caller's workspaces, target membership in them (none)
			mockResults.selectQueue = [[{ type: 'agent' }], [{ workspaceId: randomUUID() }], []]
			mockResults.update = [agent]

			const res = await app.request(
				jsonRequest('PATCH', `/api/actors/${agent.id}`, { name: 'Renamed' }),
			)

			expect(res.status).toBe(404)
			expect(calls.updates).toHaveLength(0)
		})

		it('returns 404 when the agent is not a member of the X-Workspace-Id workspace', async () => {
			const agent = buildActor({ type: 'agent' })
			const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors', 'caller-id')
			mockResults.selectQueue = [[{ type: 'agent' }], [{ actorId: 'caller-id' }], []]
			mockResults.update = [agent]

			const res = await app.request(
				jsonRequest(
					'PATCH',
					`/api/actors/${agent.id}`,
					{ name: 'Renamed' },
					{ 'X-Workspace-Id': '00000000-0000-0000-0000-000000000001' },
				),
			)

			expect(res.status).toBe(404)
			expect(calls.updates).toHaveLength(0)
		})

		it('returns 200 when a workspace member updates an agent in the same workspace', async () => {
			const agent = buildActor({ type: 'agent' })
			const updated = { ...agent, name: 'Renamed' }
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors', 'caller-id')
			mockResults.selectQueue = [
				[{ type: 'agent' }],
				[{ workspaceId: '00000000-0000-0000-0000-000000000001' }],
				[{ actorId: agent.id }],
			]
			mockResults.update = [updated]

			const res = await app.request(
				jsonRequest('PATCH', `/api/actors/${agent.id}`, { name: 'Renamed' }),
			)

			expect(res.status).toBe(200)
		})

		describe('tools and llm_config writes on another actor', () => {
			const sharedWs = '00000000-0000-0000-0000-000000000001'
			const otherWs = '00000000-0000-0000-0000-000000000002'
			const toolsBody = {
				tools: {
					mcpServers: { fake: { type: 'http' as const, url: 'https://example.invalid/mcp' } },
				},
			}
			const llmBody = { llm_config: { model: 'fake-model' } }

			it.each([
				['tools', toolsBody],
				['llm_config', llmBody],
			])(
				'returns 403 and leaves the row alone when a non-admin member changes %s',
				async (_n, body) => {
					const agent = buildActor({ type: 'agent' })
					const { app, mockResults, calls } = createTestApp(
						actorsRoutes,
						'/api/actors',
						'caller-id',
					)
					mockResults.selectQueue = [
						[{ type: 'agent' }],
						[{ workspaceId: sharedWs }], // caller's workspaces
						[{ actorId: agent.id }], // target shares one
						[], // caller holds no owner/admin role anywhere
					]
					mockResults.update = [agent]

					const res = await app.request(jsonRequest('PATCH', `/api/actors/${agent.id}`, body))

					expect(res.status).toBe(403)
					expect(calls.updates).toHaveLength(0)
				},
			)

			it('returns 403 when the caller is admin only in a workspace the target is not in', async () => {
				const agent = buildActor({ type: 'agent' })
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors', 'caller-id')
				mockResults.selectQueue = [
					[{ type: 'agent' }],
					[{ workspaceId: sharedWs }, { workspaceId: otherWs }],
					[{ actorId: agent.id }], // shared membership exists in sharedWs
					[{ workspaceId: otherWs }], // but the caller is admin only in otherWs
					[], // target is not in otherWs
				]
				mockResults.update = [agent]

				const res = await app.request(jsonRequest('PATCH', `/api/actors/${agent.id}`, toolsBody))

				expect(res.status).toBe(403)
				expect(calls.updates).toHaveLength(0)
			})

			it('returns 403 when the header workspace is the one the caller is not admin in', async () => {
				const agent = buildActor({ type: 'agent' })
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors', 'caller-id')
				mockResults.selectQueue = [
					[{ type: 'agent' }],
					[{ actorId: 'caller-id' }], // caller is a member of the header workspace
					[{ actorId: agent.id }], // target too
					[], // but holds only the member role there
				]
				mockResults.update = [agent]

				const res = await app.request(
					jsonRequest('PATCH', `/api/actors/${agent.id}`, toolsBody, {
						'X-Workspace-Id': sharedWs,
					}),
				)

				expect(res.status).toBe(403)
				expect(calls.updates).toHaveLength(0)
			})

			it('returns 200 when a workspace admin changes tools of an agent in that workspace', async () => {
				const agent = buildActor({ type: 'agent' })
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors', 'admin-id')
				mockResults.selectQueue = [
					[{ type: 'agent' }],
					[{ workspaceId: sharedWs }],
					[{ actorId: agent.id }],
					[{ workspaceId: sharedWs }], // caller is owner or admin there
					[{ actorId: agent.id }], // target is in it
				]
				mockResults.update = [{ ...agent, tools: toolsBody.tools }]

				const res = await app.request(jsonRequest('PATCH', `/api/actors/${agent.id}`, toolsBody))

				expect(res.status).toBe(200)
				expect(calls.updates).toHaveLength(1)
			})

			it('returns 200 when the actor changes its own tools without any membership lookup', async () => {
				const agent = buildActor({ type: 'agent' })
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors', agent.id)
				mockResults.selectQueue = [[{ type: 'agent' }]]
				mockResults.update = [{ ...agent, tools: toolsBody.tools }]

				const res = await app.request(jsonRequest('PATCH', `/api/actors/${agent.id}`, toolsBody))

				expect(res.status).toBe(200)
				expect(calls.updates).toHaveLength(1)
			})

			it('returns 200 when a plain member changes only the system prompt of an agent', async () => {
				const agent = buildActor({ type: 'agent' })
				const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors', 'caller-id')
				mockResults.selectQueue = [
					[{ type: 'agent' }],
					[{ workspaceId: sharedWs }],
					[{ actorId: agent.id }],
				]
				mockResults.update = [{ ...agent, systemPrompt: 'New prompt' }]

				const res = await app.request(
					jsonRequest('PATCH', `/api/actors/${agent.id}`, { system_prompt: 'New prompt' }),
				)

				expect(res.status).toBe(200)
				expect(calls.updates).toHaveLength(1)
			})
		})

		it('returns 200 when actor updated', async () => {
			const actor = buildActor()
			const updated = { ...actor, name: 'Updated Name' }
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors', actor.id)
			mockResults.select = [{ type: actor.type }]
			mockResults.update = [updated]

			const res = await app.request(
				jsonRequest('PATCH', `/api/actors/${actor.id}`, { name: 'Updated Name' }),
			)

			expect(res.status).toBe(200)
		})

		it('returns 403 when a non-admin updates another human', async () => {
			const actor = buildActor({ type: 'human' })
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors', 'caller-id')
			mockResults.selectQueue = [[{ type: actor.type }], [{ role: 'member' }]]

			const res = await app.request(
				jsonRequest(
					'PATCH',
					`/api/actors/${actor.id}`,
					{ description: 'Teammate context' },
					{ 'X-Workspace-Id': '00000000-0000-0000-0000-000000000001' },
				),
			)

			expect(res.status).toBe(403)
		})

		it('returns 200 when a workspace admin updates another human in the workspace', async () => {
			const actor = buildActor({ type: 'human' })
			const updated = { ...actor, description: 'Teammate context' }
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors', 'caller-id')
			mockResults.selectQueue = [
				[{ type: actor.type }],
				[{ role: 'admin' }],
				[{ actorId: actor.id }],
			]
			mockResults.update = [updated]

			const res = await app.request(
				jsonRequest(
					'PATCH',
					`/api/actors/${actor.id}`,
					{ description: 'Teammate context' },
					{ 'X-Workspace-Id': '00000000-0000-0000-0000-000000000001' },
				),
			)

			expect(res.status).toBe(200)
		})

		it('returns 404 when actor not found', async () => {
			const { app } = createTestApp(actorsRoutes, '/api/actors')

			const res = await app.request(
				jsonRequest('PATCH', '/api/actors/00000000-0000-0000-0000-000000000099', {
					name: 'Nope',
				}),
			)

			expect(res.status).toBe(404)
		})
	})

	describe('POST /api/actors/:id/api-keys', () => {
		const selfId = '00000000-0000-0000-0000-000000000001'
		const otherId = '00000000-0000-0000-0000-000000000002'

		it('returns 200 with a new API key when the caller rotates its own key', async () => {
			const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors', selfId)
			// First update is the actor touch (returning its id), second is the key revoke.
			mockResults.updateQueue = [[{ id: selfId }], []]

			const res = await app.request(jsonRequest('POST', `/api/actors/${selfId}/api-keys`))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.api_key).toMatch(/^ank_/)
			expect(calls.updates).toHaveLength(2)
			expect(calls.updates[0]).not.toHaveProperty('apiKey')
			expect(calls.updates[1]).toHaveProperty('revokedAt')
			expect(calls.inserts).toHaveLength(1)
			expect(calls.inserts[0]).toMatchObject({
				actorId: selfId,
				kind: 'primary',
				keyHash: hashApiKey(body.api_key),
			})
		})

		it('returns 404 and mints no key when the actor row is gone', async () => {
			const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors', selfId)
			mockResults.update = []

			const res = await app.request(jsonRequest('POST', `/api/actors/${selfId}/api-keys`))

			expect(res.status).toBe(404)
			expect(calls.inserts).toHaveLength(0)
		})

		it('returns 403 with no key and writes nothing when the id is another actor', async () => {
			const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors', selfId)
			mockResults.update = [{ id: otherId }]

			const res = await app.request(jsonRequest('POST', `/api/actors/${otherId}/api-keys`))

			expect(res.status).toBe(403)
			const body = await res.json()
			expect(body.api_key).toBeUndefined()
			expect(calls.updates).toHaveLength(0)
		})
	})

	describe('POST /api/actors - validation', () => {
		it('returns 400 when human actor has no email', async () => {
			const { app } = createTestApp(actorsRoutes, '/api/actors')

			const res = await app.request(
				jsonRequest('POST', '/api/actors', {
					type: 'human',
					name: 'No Email',
					password: 'testpassword123',
				}),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toContain('Email is required')
		})

		it('returns 400 when human actor has no password', async () => {
			const { app } = createTestApp(actorsRoutes, '/api/actors')

			const res = await app.request(
				jsonRequest('POST', '/api/actors', {
					type: 'human',
					name: 'No Password',
					email: 'test@example.com',
				}),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toContain('Password is required')
		})

		it('returns 409 with field error when email already exists', async () => {
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			const emailError = Object.assign(
				new Error('duplicate key value violates unique constraint "actors_email_unique"'),
				{ code: '23505', constraint_name: 'actors_email_unique' },
			)
			mockResults.insertError = emailError

			const res = await app.request(
				jsonRequest('POST', '/api/actors', buildCreateActorBody({ type: 'human' })),
			)

			expect(res.status).toBe(409)
			const body = await res.json()
			expect(body.error.message).toBe('Email already exists')
			expect(body.error.details[0].field).toBe('email')
		})
	})

	describe('GET /api/actors with X-Workspace-Id', () => {
		it('returns workspace members with role field', async () => {
			const wsId = randomUUID()
			const a1 = {
				id: randomUUID(),
				type: 'human',
				name: 'Alice',
				email: 'alice@test.com',
				role: 'owner',
			}
			const a2 = { id: randomUUID(), type: 'agent', name: 'Bot', email: null, role: 'member' }
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			// When X-Workspace-Id is provided, the route does an innerJoin query
			mockResults.select = [a1, a2]

			const res = await app.request(jsonGet('/api/actors', { 'x-workspace-id': wsId }))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body).toHaveLength(2)
			expect(body[0].role).toBeDefined()
		})
	})

	describe('DELETE /api/actors/:id', () => {
		const wsId = randomUUID()

		it('returns 200 when agent actor deleted successfully', async () => {
			const agentActor = buildActor({ type: 'agent' })
			const agentStorage = createMockAgentStorage()
			const { app, mockResults } = createTestApp(
				actorsRoutes,
				'/api/actors',
				'test-actor-id',
				'human',
				agentStorage,
			)
			// isWorkspaceMember (requester), actor lookup, isWorkspaceMember (target)
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agentActor],
				[buildWorkspaceMember({ actorId: agentActor.id, workspaceId: wsId })],
				[], // actorSessions in transaction
			]

			const res = await app.request(
				jsonDelete(`/api/actors/${agentActor.id}`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.deleted).toBe(true)
			expect(agentStorage.deleteAllAgentFiles).toHaveBeenCalledWith(agentActor.id, wsId)
		})

		describe('when the caller is an agent', () => {
			const agentCaller = (selectQueue: (agentId: string) => unknown[][]) => {
				const target = buildActor({ type: 'agent' })
				const agentStorage = createMockAgentStorage()
				const { app, mockResults } = createTestApp(
					actorsRoutes,
					'/api/actors',
					'test-actor-id',
					'agent',
					agentStorage,
				)
				mockResults.selectQueue = selectQueue(target.id)
				return { app, target, agentStorage }
			}
			const members = (targetId: string) => [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[buildActor({ id: targetId, type: 'agent' })],
				[buildWorkspaceMember({ actorId: targetId, workspaceId: wsId })],
			]

			it('returns 403 and deletes nothing without a person’s approval', async () => {
				const { app, target, agentStorage } = agentCaller((id) => [...members(id), []])

				const res = await app.request(
					jsonDelete(`/api/actors/${target.id}`, { 'x-workspace-id': wsId }),
				)

				expect(res.status).toBe(403)
				expect((await res.json()).error.message).toContain('has not approved')
				expect(agentStorage.deleteAllAgentFiles).not.toHaveBeenCalled()
			})

			it('returns 403 when the approval was given to a different agent', async () => {
				const { app, target } = agentCaller((id) => [
					...members(id),
					[{ data: { requested_by: 'some-other-agent' } }],
				])

				const res = await app.request(
					jsonDelete(`/api/actors/${target.id}`, { 'x-workspace-id': wsId }),
				)

				expect(res.status).toBe(403)
			})

			it('deletes the agent when a person approved this agent asking', async () => {
				const { app, target, agentStorage } = agentCaller((id) => [
					...members(id),
					[{ data: { requested_by: 'test-actor-id' } }],
					[], // actorSessions in transaction
				])

				const res = await app.request(
					jsonDelete(`/api/actors/${target.id}`, { 'x-workspace-id': wsId }),
				)

				expect(res.status).toBe(200)
				expect((await res.json()).deleted).toBe(true)
				expect(agentStorage.deleteAllAgentFiles).toHaveBeenCalledWith(target.id, wsId)
			})

			it('refuses an agent deleting itself even with an approval', async () => {
				const selfId = buildActor({ type: 'agent' }).id
				const { app, mockResults } = createTestApp(
					actorsRoutes,
					'/api/actors',
					selfId,
					'agent',
					createMockAgentStorage(),
				)
				mockResults.selectQueue = [
					[buildWorkspaceMember({ actorId: selfId, workspaceId: wsId })],
					[buildActor({ id: selfId, type: 'agent' })],
					[buildWorkspaceMember({ actorId: selfId, workspaceId: wsId })],
				]

				const res = await app.request(
					jsonDelete(`/api/actors/${selfId}`, { 'x-workspace-id': wsId }),
				)

				expect(res.status).toBe(403)
				expect((await res.json()).error.message).toContain('itself')
			})
		})

		it("removes the deleted agent's computer on the agent server", async () => {
			desktopRemove.mockReset().mockResolvedValue(true)
			const agentActor = buildActor({ type: 'agent' })
			const { app, mockResults } = createTestApp(
				actorsRoutes,
				'/api/actors',
				'test-actor-id',
				'human',
				createMockAgentStorage(),
			)
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agentActor],
				[buildWorkspaceMember({ actorId: agentActor.id, workspaceId: wsId })],
				[],
			]

			const res = await app.request(
				jsonDelete(`/api/actors/${agentActor.id}`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			expect(desktopRemove).toHaveBeenCalledWith(wsId, agentActor.id)
		})

		it('still deletes the agent when its computer cannot be removed', async () => {
			desktopRemove.mockReset().mockRejectedValue(new Error('agent-server down'))
			const agentActor = buildActor({ type: 'agent' })
			const { app, mockResults } = createTestApp(
				actorsRoutes,
				'/api/actors',
				'test-actor-id',
				'human',
				createMockAgentStorage(),
			)
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agentActor],
				[buildWorkspaceMember({ actorId: agentActor.id, workspaceId: wsId })],
				[],
			]

			const res = await app.request(
				jsonDelete(`/api/actors/${agentActor.id}`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			expect((await res.json()).deleted).toBe(true)
		})

		it('returns 500 and does not delete the agent when its storage files cannot be removed', async () => {
			const agentActor = buildActor({ type: 'agent' })
			const agentStorage = createMockAgentStorage({
				deleteAllAgentFiles: vi.fn().mockRejectedValue(new Error('s3 down')),
			})
			const { app, mockResults, calls } = createTestApp(
				actorsRoutes,
				'/api/actors',
				'test-actor-id',
				'human',
				agentStorage,
			)
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agentActor],
				[buildWorkspaceMember({ actorId: agentActor.id, workspaceId: wsId })],
			]

			const res = await app.request(
				jsonDelete(`/api/actors/${agentActor.id}`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(500)
			const body = await res.json()
			expect(body.deleted).toBeUndefined()
			expect(body.error.message).toContain('agent not deleted')
			// No deleted event was recorded, so the failure is not reported as success.
			expect(
				calls.inserts.find((v) => (v as { action?: string }).action === 'deleted'),
			).toBeUndefined()
		})

		it('records only identity fields in the deleted event, never tools, llm_config or credentials', async () => {
			const agentActor = buildActor({
				type: 'agent',
				name: 'Doomed Agent',
				apiKey: 'fake-api-key-for-test',
				systemPrompt: 'fake system prompt for test',
				tools: {
					mcpServers: {
						fake: {
							command: 'fake-cmd',
							env: { FAKE_TOKEN: 'fake-env-secret-for-test' },
							headers: { Authorization: 'fake-header-secret-for-test' },
						},
					},
				},
				llmConfig: { api_key: 'fake-llm-key-for-test', model: 'fake-model' },
				memory: { notes: 'fake memory for test' },
			})
			const { app, mockResults, calls } = createTestApp(
				actorsRoutes,
				'/api/actors',
				'test-actor-id',
				'human',
				createMockAgentStorage(),
			)
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agentActor],
				[buildWorkspaceMember({ actorId: agentActor.id, workspaceId: wsId })],
				[], // actorSessions in transaction
			]

			const res = await app.request(
				jsonDelete(`/api/actors/${agentActor.id}`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const event = calls.inserts.find((v) => (v as { action?: string }).action === 'deleted') as {
				entityType: string
				entityId: string
				data: unknown
			}
			expect(event).toBeDefined()
			expect(event.entityType).toBe('agent')
			expect(event.entityId).toBe(agentActor.id)
			expect(event.data).toEqual({
				id: agentActor.id,
				type: 'agent',
				name: 'Doomed Agent',
				is_system: false,
			})
			const stored = JSON.stringify(event.data)
			for (const fake of [
				'fake-api-key-for-test',
				'fake system prompt for test',
				'fake-env-secret-for-test',
				'fake-header-secret-for-test',
				'fake-llm-key-for-test',
				'fake memory for test',
			]) {
				expect(stored).not.toContain(fake)
			}
		})

		it('returns 404 when requesting actor is not a workspace member', async () => {
			const { app } = createTestApp(actorsRoutes, '/api/actors')
			// isWorkspaceMember returns empty — requester not a member

			const res = await app.request(
				jsonDelete(`/api/actors/${randomUUID()}`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(404)
		})

		it('returns 404 when target actor not found', async () => {
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			// isWorkspaceMember (requester) passes, actor lookup fails
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[], // actor not found
			]

			const res = await app.request(
				jsonDelete(`/api/actors/${randomUUID()}`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(404)
		})

		it('returns 404 when target actor is not in the workspace', async () => {
			const agentActor = buildActor({ type: 'agent' })
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			// isWorkspaceMember (requester) passes, actor found, isWorkspaceMember (target) fails
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agentActor],
				[], // target not a workspace member
			]

			const res = await app.request(
				jsonDelete(`/api/actors/${agentActor.id}`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(404)
		})

		it('returns 403 when trying to delete a system actor and leaves the actor intact', async () => {
			const systemActor = buildActor({ type: 'agent', isSystem: true })
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			// DELETE: requester member, target actor, target member.
			// Follow-up GET: same actor row — proves the record was not removed.
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[systemActor],
				[buildWorkspaceMember({ actorId: systemActor.id, workspaceId: wsId })],
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })], // GET: caller's workspaces
				[buildWorkspaceMember({ actorId: systemActor.id, workspaceId: wsId })], // GET: target shares one
				[systemActor],
			]

			const deleteRes = await app.request(
				jsonDelete(`/api/actors/${systemActor.id}`, { 'x-workspace-id': wsId }),
			)

			expect(deleteRes.status).toBe(403)
			const deleteBody = await deleteRes.json()
			expect(deleteBody.error.message).toContain('System agents cannot be deleted')

			const getRes = await app.request(jsonGet(`/api/actors/${systemActor.id}`))

			expect(getRes.status).toBe(200)
			const getBody = await getRes.json()
			expect(getBody.id).toBe(systemActor.id)
		})

		it('returns 403 when trying to delete a human actor', async () => {
			const humanActor = buildActor({ type: 'human' })
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[humanActor],
				[buildWorkspaceMember({ actorId: humanActor.id, workspaceId: wsId })],
			]

			const res = await app.request(
				jsonDelete(`/api/actors/${humanActor.id}`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(403)
			const body = await res.json()
			expect(body.error.message).toContain('Only agent actors can be deleted')
		})
	})

	describe('POST /api/actors/:id/reset', () => {
		const wsId = randomUUID()

		it('returns 200 and restores system_prompt, llm_provider, llm_config, tools for a system actor', async () => {
			const systemActor = buildActor({
				type: 'agent',
				isSystem: true,
				systemPrompt: 'edited prompt',
				llmProvider: 'openai',
				llmConfig: { model: 'gpt-4' },
				tools: { mcpServers: {} },
			})
			// Matches the .returning({ system_prompt: actors.systemPrompt, ... }) shape.
			const resetActor = {
				...systemActor,
				system_prompt: WORKSPACE_COACH_DEFAULT.systemPrompt,
				llm_provider: WORKSPACE_COACH_DEFAULT.llmProvider,
				llm_config: WORKSPACE_COACH_DEFAULT.llmConfig,
				tools: WORKSPACE_COACH_DEFAULT.tools,
			}
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[systemActor],
				[buildWorkspaceMember({ actorId: systemActor.id, workspaceId: wsId })],
			]
			mockResults.update = [resetActor]

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${systemActor.id}/reset`, undefined, {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.system_prompt).toBe(WORKSPACE_COACH_DEFAULT.systemPrompt)
			expect(body.llm_provider).toBe(WORKSPACE_COACH_DEFAULT.llmProvider)
			expect(body.llm_config).toEqual(WORKSPACE_COACH_DEFAULT.llmConfig)
			expect(body.tools).toEqual(WORKSPACE_COACH_DEFAULT.tools)
		})

		it('records only identity fields in the reset event, never tools, llm_config or memory', async () => {
			const systemActor = buildActor({ type: 'agent', name: 'Workspace Coach', isSystem: true })
			const resetActor = {
				...systemActor,
				tools: { mcpServers: { fake: { env: { FAKE_TOKEN: 'fake-env-secret-for-test' } } } },
				llm_config: { api_key: 'fake-llm-key-for-test' },
				memory: { notes: 'fake memory for test' },
			}
			const { app, mockResults, calls } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[systemActor],
				[buildWorkspaceMember({ actorId: systemActor.id, workspaceId: wsId })],
			]
			mockResults.update = [resetActor]

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${systemActor.id}/reset`, undefined, {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(200)
			const event = calls.inserts.find((v) => (v as { action?: string }).action === 'reset') as {
				data: unknown
			}
			expect(event).toBeDefined()
			expect(event.data).toEqual({
				id: systemActor.id,
				type: 'agent',
				name: 'Workspace Coach',
				is_system: true,
			})
		})

		it('returns 403 when the actor is not a system actor', async () => {
			const regularActor = buildActor({ type: 'agent', isSystem: false })
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[regularActor],
				[buildWorkspaceMember({ actorId: regularActor.id, workspaceId: wsId })],
			]

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${regularActor.id}/reset`, undefined, {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(403)
			const body = await res.json()
			expect(body.error.message).toContain('Only system actors can be reset')
		})

		it('returns 404 when actor does not exist', async () => {
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[], // actor not found
			]

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${randomUUID()}/reset`, undefined, {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(404)
		})

		it('returns 404 when requesting actor is not a workspace member', async () => {
			const { app } = createTestApp(actorsRoutes, '/api/actors')
			// isWorkspaceMember returns empty — requester not a member

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${randomUUID()}/reset`, undefined, {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(404)
		})

		it('returns 404 when the target actor is not in the workspace', async () => {
			const systemActor = buildActor({ type: 'agent', isSystem: true })
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[systemActor],
				[], // target not a workspace member
			]

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${systemActor.id}/reset`, undefined, {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(404)
		})

		it('returns the full updated actor row with identity and memory fields preserved', async () => {
			const systemActor = buildActor({
				type: 'agent',
				name: 'Workspace Coach',
				email: 'workspace-coach@maskin',
				isSystem: true,
				systemPrompt: 'edited prompt',
				llmProvider: 'openai',
				llmConfig: { model: 'gpt-4' },
				tools: { mcpServers: {} },
				memory: { notes: 'user preference: concise replies' },
			})
			// Drizzle returns the post-update row in the .returning() shape (snake_case).
			const resetActor = {
				...systemActor,
				system_prompt: WORKSPACE_COACH_DEFAULT.systemPrompt,
				llm_provider: WORKSPACE_COACH_DEFAULT.llmProvider,
				llm_config: WORKSPACE_COACH_DEFAULT.llmConfig,
				tools: WORKSPACE_COACH_DEFAULT.tools,
			}
			const { app, mockResults } = createTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[systemActor],
				[buildWorkspaceMember({ actorId: systemActor.id, workspaceId: wsId })],
			]
			mockResults.update = [resetActor]

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${systemActor.id}/reset`, undefined, {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.id).toBe(systemActor.id)
			expect(body.type).toBe('agent')
			expect(body.name).toBe('Workspace Coach')
			expect(body.email).toBe('workspace-coach@maskin')
			expect(body.memory).toEqual({ notes: 'user preference: concise replies' })
		})
	})

	describe('POST /api/actors/:id/pause', () => {
		const wsId = randomUUID()

		it('pauses the agent and any running session', async () => {
			const agent = buildActor({ type: 'agent', agentState: 'running' })
			const runningSession = buildSession({
				actorId: agent.id,
				workspaceId: wsId,
				status: 'running',
			})
			const updated = { ...agent, agentState: 'paused', agentStateUpdatedAt: new Date() }
			const { app, mockResults, sessionManager } = createSessionTestApp(actorsRoutes, '/api/actors')
			// isWorkspaceMember (requester), actor lookup, isWorkspaceMember (target),
			// live sessions select.
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agent],
				[buildWorkspaceMember({ actorId: agent.id, workspaceId: wsId })],
				[runningSession],
			]
			mockResults.update = [updated]

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${agent.id}/pause`, undefined, {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.agentState).toBe('paused')
			expect(sessionManager.pauseSession).toHaveBeenCalledWith(runningSession.id)
		})

		it('pauses the agent with no live session — just sets state', async () => {
			const agent = buildActor({ type: 'agent', agentState: 'idle' })
			const updated = { ...agent, agentState: 'paused', agentStateUpdatedAt: new Date() }
			const { app, mockResults, sessionManager } = createSessionTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agent],
				[buildWorkspaceMember({ actorId: agent.id, workspaceId: wsId })],
				[], // no live sessions
			]
			mockResults.update = [updated]

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${agent.id}/pause`, undefined, {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.agentState).toBe('paused')
			expect(sessionManager.pauseSession).not.toHaveBeenCalled()
			expect(sessionManager.stopSession).not.toHaveBeenCalled()
		})

		it('stops a non-running live session (e.g. starting) instead of pausing it', async () => {
			const agent = buildActor({ type: 'agent', agentState: 'running' })
			const startingSession = buildSession({
				actorId: agent.id,
				workspaceId: wsId,
				status: 'starting',
			})
			const updated = { ...agent, agentState: 'paused', agentStateUpdatedAt: new Date() }
			const { app, mockResults, sessionManager } = createSessionTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agent],
				[buildWorkspaceMember({ actorId: agent.id, workspaceId: wsId })],
				[startingSession],
			]
			mockResults.update = [updated]

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${agent.id}/pause`, undefined, {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(200)
			expect(sessionManager.stopSession).toHaveBeenCalledWith(startingSession.id)
			expect(sessionManager.pauseSession).not.toHaveBeenCalled()
		})

		it('returns 404 when requester is not a workspace member', async () => {
			const { app } = createSessionTestApp(actorsRoutes, '/api/actors')

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${randomUUID()}/pause`, undefined, {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(404)
		})

		it('returns 404 when target actor is not in the workspace', async () => {
			const agent = buildActor({ type: 'agent' })
			const { app, mockResults } = createSessionTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agent],
				[], // target not a member
			]

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${agent.id}/pause`, undefined, {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(404)
		})

		it('still pauses the agent even when sessionManager.pauseSession fails', async () => {
			const agent = buildActor({ type: 'agent', agentState: 'running' })
			const runningSession = buildSession({
				actorId: agent.id,
				workspaceId: wsId,
				status: 'running',
			})
			const updated = { ...agent, agentState: 'paused', agentStateUpdatedAt: new Date() }
			const { app, mockResults, sessionManager } = createSessionTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agent],
				[buildWorkspaceMember({ actorId: agent.id, workspaceId: wsId })],
				[runningSession],
			]
			mockResults.update = [updated]
			;(sessionManager.pauseSession as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
				new Error('snapshot failed'),
			)

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${agent.id}/pause`, undefined, {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.agentState).toBe('paused')
		})

		it('attempts all sessions and still pauses the agent when multiple sessions fail', async () => {
			const agent = buildActor({ type: 'agent', agentState: 'running' })
			const session1 = buildSession({ actorId: agent.id, workspaceId: wsId, status: 'running' })
			const session2 = buildSession({ actorId: agent.id, workspaceId: wsId, status: 'running' })
			const updated = { ...agent, agentState: 'paused', agentStateUpdatedAt: new Date() }
			const { app, mockResults, sessionManager } = createSessionTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agent],
				[buildWorkspaceMember({ actorId: agent.id, workspaceId: wsId })],
				[session1, session2],
			]
			mockResults.update = [updated]
			;(sessionManager.pauseSession as ReturnType<typeof vi.fn>)
				.mockRejectedValueOnce(new Error('first failed'))
				.mockRejectedValueOnce(new Error('second failed'))

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${agent.id}/pause`, undefined, {
					'x-workspace-id': wsId,
				}),
			)

			// Both sessions were attempted despite failures
			expect(sessionManager.pauseSession).toHaveBeenCalledTimes(2)
			// Actor is still marked paused
			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.agentState).toBe('paused')
		})
	})

	describe('POST /api/actors/:id/run', () => {
		const wsId = randomUUID()

		it('propagates a plan-cap rejection instead of flattening it to 400', async () => {
			// Regression: the handler's catch turned every createSession failure into
			// `400 BAD_REQUEST` with a bare message, discarding the PLAN_CAP_EXCEEDED
			// code and plan/used/cap context. The client could then only toast the raw
			// string instead of the typed upgrade CTA. The error must escape the
			// handler so app-factory's onError can emit the structured 402 (that
			// mapping is covered in error-handling.test.ts).
			const agent = buildActor({ type: 'agent', agentState: 'idle' })
			const { app, mockResults, sessionManager } = createSessionTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agent],
				[buildWorkspaceMember({ actorId: agent.id, workspaceId: wsId })],
				[], // no live session
				[], // no paused session
				[{ id: agent.id }], // startSession: the agent is a workspace member
			]
			sessionManager.createSession.mockRejectedValueOnce(
				new PlanCapExceededError({
					plan: 'trial',
					used: 600,
					cap: 500,
					periodEnd: null,
				}),
			)

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${agent.id}/run`, {}, { 'x-workspace-id': wsId }),
			)

			expect(res.status).not.toBe(400)
		})

		it('starts a fresh session when no paused or running session exists', async () => {
			const agent = buildActor({ type: 'agent', agentState: 'idle' })
			const updated = { ...agent, agentState: 'running', agentStateUpdatedAt: new Date() }
			const { app, mockResults, sessionManager } = createSessionTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agent],
				[buildWorkspaceMember({ actorId: agent.id, workspaceId: wsId })],
				[], // no live session
				[], // no paused session
				[{ id: agent.id }], // startSession: the agent is a workspace member
			]
			mockResults.update = [updated]
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
				id: 'session-1',
			})

			const res = await app.request(
				jsonRequest(
					'POST',
					`/api/actors/${agent.id}/run`,
					{ action_prompt: 'Pick up where you left off' },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.agentState).toBe('running')
			expect(sessionManager.createSession).toHaveBeenCalledWith(
				wsId,
				expect.objectContaining({
					actorId: agent.id,
					actionPrompt: 'Pick up where you left off',
					createdBy: 'test-actor-id',
				}),
			)
			expect(sessionManager.resumeSession).not.toHaveBeenCalled()
		})

		it('uses a default action_prompt when none provided', async () => {
			const agent = buildActor({ type: 'agent', agentState: 'idle' })
			const updated = { ...agent, agentState: 'running', agentStateUpdatedAt: new Date() }
			const { app, mockResults, sessionManager } = createSessionTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agent],
				[buildWorkspaceMember({ actorId: agent.id, workspaceId: wsId })],
				[],
				[],
				[{ id: agent.id }], // startSession: the agent is a workspace member
			]
			mockResults.update = [updated]
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
				id: 'session-1',
			})

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${agent.id}/run`, {}, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const created = (sessionManager.createSession as ReturnType<typeof vi.fn>).mock.calls[0][1]
			expect(typeof created.actionPrompt).toBe('string')
			expect(created.actionPrompt.length).toBeGreaterThan(0)
		})

		it('resumes the most recent paused session', async () => {
			const agent = buildActor({ type: 'agent', agentState: 'paused' })
			const pausedSession = buildSession({
				actorId: agent.id,
				workspaceId: wsId,
				status: 'paused',
			})
			const updated = { ...agent, agentState: 'running', agentStateUpdatedAt: new Date() }
			const { app, mockResults, sessionManager } = createSessionTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agent],
				[buildWorkspaceMember({ actorId: agent.id, workspaceId: wsId })],
				[], // no live session
				[pausedSession],
			]
			mockResults.update = [updated]

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${agent.id}/run`, {}, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.agentState).toBe('running')
			expect(sessionManager.resumeSession).toHaveBeenCalledWith(pausedSession.id)
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('is a no-op for live sessions — does not create or resume', async () => {
			const agent = buildActor({ type: 'agent', agentState: 'running' })
			const liveSession = buildSession({
				actorId: agent.id,
				workspaceId: wsId,
				status: 'running',
			})
			const updated = { ...agent, agentState: 'running', agentStateUpdatedAt: new Date() }
			const { app, mockResults, sessionManager } = createSessionTestApp(actorsRoutes, '/api/actors')
			mockResults.selectQueue = [
				[buildWorkspaceMember({ actorId: 'test-actor-id', workspaceId: wsId })],
				[agent],
				[buildWorkspaceMember({ actorId: agent.id, workspaceId: wsId })],
				[liveSession],
			]
			mockResults.update = [updated]

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${agent.id}/run`, {}, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			expect(sessionManager.createSession).not.toHaveBeenCalled()
			expect(sessionManager.resumeSession).not.toHaveBeenCalled()
		})

		it('returns 404 when requester is not a workspace member', async () => {
			const { app } = createSessionTestApp(actorsRoutes, '/api/actors')

			const res = await app.request(
				jsonRequest('POST', `/api/actors/${randomUUID()}/run`, {}, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(404)
		})

		it('returns 400 with empty action_prompt', async () => {
			const { app } = createSessionTestApp(actorsRoutes, '/api/actors')

			const res = await app.request(
				jsonRequest(
					'POST',
					`/api/actors/${randomUUID()}/run`,
					{ action_prompt: '' },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
		})
	})
})
