import { randomUUID } from 'node:crypto'
import {
	buildCreateObjectBody,
	buildEvent,
	buildFile,
	buildObject,
	buildRelationship,
	buildUpdateObjectBody,
	buildWorkspace,
	buildWorkspaceMember,
} from '../factories'
import { jsonDelete, jsonGet, jsonRequest } from '../helpers'
import { createTestApp } from '../setup'

// Spy on the backend PostHog capture so the knowledge-instrumentation tests
// can assert the ship-metric events fire without hitting the network. Hoisted
// so the mock is in place before the dynamic route import below evaluates
// `apps/dev/src/lib/analytics/knowledge-events.ts`.
const { capturePosthogEventMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: capturePosthogEventMock,
}))

// The mock db answers every select with the same rows, so the next step lookup on the single
// read would be handed the object itself. The lookup has its own integration test.
vi.mock('../../lib/next-steps', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/next-steps')>()),
	getLiveNextStep: vi.fn().mockResolvedValue(null),
}))

// Same for the go-ahead lookup. It has its own integration test.
vi.mock('../../lib/go-aheads', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/go-aheads')>()),
	getLiveGoAhead: vi.fn().mockResolvedValue(null),
}))

// Same for the attempts summary on the object. It has its own integration test.
vi.mock('../../services/work-read-service', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/work-read-service')>()),
	getObjectWork: vi.fn().mockResolvedValue({ current: null, last: null, history_count: 0 }),
}))

// The runs-today read takes its own entries from the mock db queue for tasks and bets. It stays the
// real read by default, because the task read tests count on that. The graph file tests below feed
// a hand-ordered queue, so they answer this read themselves (see stubContinuationSummary).
const { readContinuationSummaryMock } = vi.hoisted(() => ({
	readContinuationSummaryMock: vi.fn(),
}))
vi.mock('../../services/session-continuation', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../services/session-continuation')>()
	readContinuationSummaryMock.mockImplementation(actual.readContinuationSummary)
	return { ...actual, readContinuationSummary: readContinuationSummaryMock }
})
const stubContinuationSummary = () => readContinuationSummaryMock.mockResolvedValueOnce(null)

// Import the route module directly (not index.ts)
const { default: objectsRoutes } = await import('../../routes/objects')

const wsId = '00000000-0000-0000-0000-000000000001'

describe('Objects Routes', () => {
	describe('POST /api/objects', () => {
		it('creates an object and returns 201', async () => {
			const ws = buildWorkspace({ id: wsId })
			const obj = buildObject({ workspaceId: wsId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[ws]]
			mockResults.insert = [obj]

			const res = await app.request(
				jsonRequest('POST', '/api/objects', buildCreateObjectBody(), {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.id).toBe(obj.id)
			expect(body.type).toBe('task')
		})

		it('lists the closest items in the answer and reports how many to analytics', async () => {
			capturePosthogEventMock.mockClear()
			const ws = buildWorkspace({ id: wsId })
			const obj = buildObject({ workspaceId: wsId })
			const close = [
				{ id: randomUUID(), title: 'Similar one', status: 'todo' },
				{ id: randomUUID(), title: 'Similar two', status: 'done' },
			]
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// workspace lookup, then the similar-item lookup
			mockResults.selectQueue = [[ws], close]
			mockResults.insert = [obj]

			const res = await app.request(
				jsonRequest('POST', '/api/objects', buildCreateObjectBody(), {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(201)
			expect((await res.json()).similar_items).toEqual(close)
			expect(capturePosthogEventMock).toHaveBeenCalledWith(
				'duplicate_candidates_returned',
				expect.any(String),
				expect.objectContaining({ object_id: obj.id, object_type: obj.type, match_count: 2 }),
			)
		})

		it('answers with an empty similar_items list when nothing is close', async () => {
			const ws = buildWorkspace({ id: wsId })
			const obj = buildObject({ workspaceId: wsId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[ws], []]
			mockResults.insert = [obj]

			const res = await app.request(
				jsonRequest('POST', '/api/objects', buildCreateObjectBody(), {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(201)
			expect((await res.json()).similar_items).toEqual([])
		})

		it('still creates the object when the similar-item lookup fails', async () => {
			const ws = buildWorkspace({ id: wsId })
			const obj = buildObject({ workspaceId: wsId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[ws]]
			mockResults.selectErrorQueue = [undefined, new Error('db hiccup')]
			mockResults.insert = [obj]

			const res = await app.request(
				jsonRequest('POST', '/api/objects', buildCreateObjectBody(), {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(201)
			expect((await res.json()).similar_items).toEqual([])
		})

		it('writes a pending duplicates link when possible_duplicate_of names a same-type object', async () => {
			const ws = buildWorkspace({ id: wsId })
			const obj = buildObject({ workspaceId: wsId })
			const existingId = randomUUID()
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			// workspace, the possible duplicate's type, the similar-item lookup
			mockResults.selectQueue = [[ws], [{ type: 'task' }], []]
			mockResults.insert = [obj]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects',
					buildCreateObjectBody({ possible_duplicate_of: existingId }),
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			expect(calls.inserts).toContainEqual(
				expect.objectContaining({
					sourceId: obj.id,
					targetId: existingId,
					type: 'duplicates',
					metadata: { pending: true },
				}),
			)
		})

		it('refuses possible_duplicate_of of another type with 400 and creates nothing', async () => {
			const ws = buildWorkspace({ id: wsId })
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[ws], [{ type: 'insight' }]]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects',
					buildCreateObjectBody({ possible_duplicate_of: randomUUID() }),
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
			expect(calls.inserts).toHaveLength(0)
		})

		it('answers 404 for a possible_duplicate_of that does not exist, creating nothing', async () => {
			const ws = buildWorkspace({ id: wsId })
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[ws], []]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects',
					buildCreateObjectBody({ possible_duplicate_of: randomUUID() }),
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(404)
			expect(calls.inserts).toHaveLength(0)
		})

		it('returns 404 when workspace not found', async () => {
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[]]

			const res = await app.request(
				jsonRequest('POST', '/api/objects', buildCreateObjectBody(), {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(404)
			const body = await res.json()
			expect(body.error.message).toContain('Workspace not found')
		})

		it('returns 400 for invalid status', async () => {
			const ws = buildWorkspace({ id: wsId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[ws]]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects',
					buildCreateObjectBody({ status: 'nonexistent_status' }),
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toContain('Invalid status')
		})

		it('returns 400 for invalid object type', async () => {
			const ws = buildWorkspace({ id: wsId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[ws]]

			const res = await app.request(
				jsonRequest('POST', '/api/objects', buildCreateObjectBody({ type: 'nonexistent' }), {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toContain('Invalid object type')
		})

		describe('task initial status', () => {
			beforeEach(() => {
				capturePosthogEventMock.mockClear()
				capturePosthogEventMock.mockResolvedValue(undefined)
			})

			it('rejects a task created at in_progress, naming todo and backlog, and emits one event', async () => {
				const ws = buildWorkspace({ id: wsId })
				const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
				mockResults.selectQueue = [[ws]]

				const res = await app.request(
					jsonRequest(
						'POST',
						'/api/objects',
						buildCreateObjectBody({ status: 'in_progress', title: 'Secret title' }),
						{ 'x-workspace-id': wsId },
					),
				)

				expect(res.status).toBe(400)
				const body = await res.json()
				expect(body.error.message).toContain('todo')
				expect(body.error.message).toContain('backlog')
				const calls = capturePosthogEventMock.mock.calls.filter(
					([name]) => name === 'task_created_invalid_initial_status',
				)
				expect(calls).toHaveLength(1)
				expect(calls[0]).toEqual([
					'task_created_invalid_initial_status',
					'test-actor-id',
					{ attempted_status: 'in_progress', actor_id: 'test-actor-id' },
				])
			})

			it.each(['todo', 'backlog'])('accepts a task created at %s', async (status) => {
				const base = buildWorkspace({ id: wsId })
				const ws = {
					...base,
					settings: {
						...base.settings,
						statuses: { ...base.settings.statuses, task: ['backlog', 'todo', 'in_progress'] },
					},
				}
				const obj = buildObject({ workspaceId: wsId, type: 'task', status })
				const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
				mockResults.selectQueue = [[ws]]
				mockResults.insert = [obj]

				const res = await app.request(
					jsonRequest('POST', '/api/objects', buildCreateObjectBody({ status }), {
						'x-workspace-id': wsId,
					}),
				)

				expect(res.status).toBe(201)
				expect(capturePosthogEventMock).not.toHaveBeenCalledWith(
					'task_created_invalid_initial_status',
					expect.anything(),
					expect.anything(),
				)
			})

			it('accepts a task created at a custom workspace status', async () => {
				const base = buildWorkspace({ id: wsId })
				const ws = {
					...base,
					settings: {
						...base.settings,
						statuses: { ...base.settings.statuses, task: ['todo', 'awaiting_legal'] },
					},
				}
				const obj = buildObject({ workspaceId: wsId, type: 'task', status: 'awaiting_legal' })
				const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
				mockResults.selectQueue = [[ws]]
				mockResults.insert = [obj]

				const res = await app.request(
					jsonRequest('POST', '/api/objects', buildCreateObjectBody({ status: 'awaiting_legal' }), {
						'x-workspace-id': wsId,
					}),
				)

				expect(res.status).toBe(201)
			})

			it('leaves non-task objects unchanged at any status', async () => {
				const base = buildWorkspace({ id: wsId })
				const ws = {
					...base,
					settings: {
						...base.settings,
						statuses: { ...base.settings.statuses, insight: ['new', 'in_progress'] },
					},
				}
				const obj = buildObject({ workspaceId: wsId, type: 'insight', status: 'in_progress' })
				const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
				mockResults.selectQueue = [[ws]]
				mockResults.insert = [obj]

				const res = await app.request(
					jsonRequest(
						'POST',
						'/api/objects',
						buildCreateObjectBody({ type: 'insight', status: 'in_progress' }),
						{ 'x-workspace-id': wsId },
					),
				)

				expect(res.status).toBe(201)
				expect(capturePosthogEventMock).not.toHaveBeenCalledWith(
					'task_created_invalid_initial_status',
					expect.anything(),
					expect.anything(),
				)
			})
		})
	})

	describe('GET /api/objects', () => {
		it('returns 200 with list of objects', async () => {
			const obj1 = buildObject({ workspaceId: wsId })
			const obj2 = buildObject({ workspaceId: wsId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.select = [obj1, obj2]

			const res = await app.request(jsonGet('/api/objects', { 'x-workspace-id': wsId }))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body).toHaveLength(2)
		})

		it('returns 200 with sort and order params', async () => {
			const obj = buildObject({ workspaceId: wsId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.select = [obj]

			const res = await app.request(
				jsonGet('/api/objects?sort=title&order=asc', { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
		})

		it('returns 200 (fallback sort) for invalid sort field with special chars', async () => {
			const { app } = createTestApp(objectsRoutes, '/api/objects')

			const res = await app.request(
				jsonGet('/api/objects?sort=;DROP TABLE', { 'x-workspace-id': wsId }),
			)

			// Unknown/unsafe sort fields fall back to createdAt rather than returning 400,
			// so objects are always shown even when a custom field name is unsortable.
			expect(res.status).toBe(200)
		})

		it('returns 200 for metadata sort field', async () => {
			const obj = buildObject({ workspaceId: wsId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.select = [obj]

			const res = await app.request(
				jsonGet('/api/objects?sort=metadata.priority', { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
		})

		it('returns 200 (fallback sort) for unknown sort field', async () => {
			const { app } = createTestApp(objectsRoutes, '/api/objects')

			const res = await app.request(jsonGet('/api/objects?sort=foobar', { 'x-workspace-id': wsId }))

			expect(res.status).toBe(200)
		})

		it('returns 200 (fallback sort) for metadata sort field with dots', async () => {
			const { app } = createTestApp(objectsRoutes, '/api/objects')

			const res = await app.request(
				jsonGet('/api/objects?sort=metadata.a.b', { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
		})

		it('returns 400 for invalid order value', async () => {
			const { app } = createTestApp(objectsRoutes, '/api/objects')

			const res = await app.request(
				jsonGet('/api/objects?order=invalid', { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(400)
		})
	})

	describe('GET /api/objects/:id', () => {
		it('returns 200 when object found', async () => {
			const obj = buildObject()
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.select = [obj]

			const res = await app.request(jsonGet(`/api/objects/${obj.id}`))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.id).toBe(obj.id)
		})

		it('includes is_subscribed / unread_count / subscriber_count fields', async () => {
			const obj = buildObject()
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.select = [obj]

			const res = await app.request(jsonGet(`/api/objects/${obj.id}`))

			expect(res.status).toBe(200)
			const body = await res.json()
			// Fields are always present, even when storage is empty (defaults zeroed).
			expect(body).toHaveProperty('is_subscribed')
			expect(body).toHaveProperty('unread_count')
			expect(body).toHaveProperty('subscriber_count')
			expect(typeof body.unread_count).toBe('number')
			expect(typeof body.subscriber_count).toBe('number')
		})

		it('returns 404 when object not found', async () => {
			const { app } = createTestApp(objectsRoutes, '/api/objects')

			const res = await app.request(jsonGet('/api/objects/00000000-0000-0000-0000-000000000099'))

			expect(res.status).toBe(404)
		})

		it('returns null activeSessionCurrentActivity when object has no active session', async () => {
			const obj = buildObject()
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.select = [obj]

			const res = await app.request(jsonGet(`/api/objects/${obj.id}`))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.activeSessionCurrentActivity).toBeNull()
		})

		it('embeds activeSessionCurrentActivity when session is active', async () => {
			const sessionId = randomUUID()
			const obj = buildObject({ activeSessionId: sessionId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [
				[obj], // object lookup
				[obj], // isWorkspaceMember
				[], // isSubscribed
				[], // getUnreadCount
				[], // getSubscriberCount
				[{ currentActivity: 'Searching codebase' }], // session currentActivity query
			]

			const res = await app.request(jsonGet(`/api/objects/${obj.id}`))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.activeSessionCurrentActivity).toBe('Searching codebase')
		})
	})

	describe('PATCH /api/objects/:id', () => {
		it('returns 200 when object updated', async () => {
			const existing = buildObject()
			const updated = { ...existing, title: 'Updated title' }
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// First select: existing object, second: workspace membership, third:
			// the in-transaction FOR UPDATE re-read used to derive the event action
			// and the terminal-notification guard.
			mockResults.selectQueue = [[existing], [buildWorkspaceMember()], [existing]]
			mockResults.update = [updated]
			mockResults.insert = [{}] // event insert

			const res = await app.request(
				jsonRequest('PATCH', `/api/objects/${existing.id}`, buildUpdateObjectBody()),
			)

			expect(res.status).toBe(200)
		})

		it('answers 409 and writes nothing when expected_status no longer holds', async () => {
			const existing = buildObject({ status: 'active' })
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			// existing, membership, then the in-transaction re-read, which finds the object already moved on.
			mockResults.selectQueue = [[existing], [buildWorkspaceMember()], [existing]]
			mockResults.update = [existing]
			mockResults.insert = [{}]

			const res = await app.request(
				jsonRequest('PATCH', `/api/objects/${existing.id}`, {
					title: 'New title',
					expected_status: 'opportunity',
				}),
			)

			expect(res.status).toBe(409)
			expect(await res.json()).toMatchObject({ error: { code: 'CONFLICT' } })
			expect(calls.inserts).toHaveLength(0)
		})

		it('applies the update when expected_status still holds', async () => {
			const existing = buildObject({ status: 'opportunity' })
			const updated = { ...existing, title: 'New title' }
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[existing], [buildWorkspaceMember()], [existing]]
			mockResults.update = [updated]
			mockResults.insert = [{}]

			const res = await app.request(
				jsonRequest('PATCH', `/api/objects/${existing.id}`, {
					title: 'New title',
					expected_status: 'opportunity',
				}),
			)

			expect(res.status).toBe(200)
		})

		it("emits an 'updated' event with data.changes for a single-field edit", async () => {
			const existing = buildObject({ title: 'Old title' })
			const updated = { ...existing, title: 'New title' }
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			// First select: existing object, second: workspace membership, third:
			// the in-transaction FOR UPDATE re-read used to derive the event action
			// and the terminal-notification guard.
			mockResults.selectQueue = [[existing], [buildWorkspaceMember()], [existing]]
			mockResults.update = [updated]
			mockResults.insert = [{}]

			await app.request(jsonRequest('PATCH', `/api/objects/${existing.id}`, { title: 'New title' }))

			const eventInsert = calls.inserts.find(
				(row): row is { action: string; entityId: string; data: unknown } =>
					typeof row === 'object' &&
					row !== null &&
					(row as { entityId?: unknown }).entityId === existing.id,
			)
			expect(eventInsert).toBeDefined()
			expect(eventInsert?.action).toBe('updated')
			expect(eventInsert?.data).toEqual({
				changes: [{ field: 'title', old: 'Old title', new: 'New title' }],
			})
			expect(eventInsert?.data).not.toHaveProperty('previous')
			expect(eventInsert?.data).not.toHaveProperty('updated')
		})

		it("emits a 'status_changed' event with data.changes = [{field: 'status', …}] on status-only edit", async () => {
			const existing = buildObject({ status: 'opportunity' })
			const updated = { ...existing, status: 'active' }
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			const ws = buildWorkspace({
				id: existing.workspaceId,
				settings: { statuses: { [existing.type]: ['opportunity', 'active'] } },
			})
			// First select: existing object, second: workspace membership, third:
			// workspace settings, fourth: the in-transaction FOR UPDATE re-read.
			mockResults.selectQueue = [[existing], [buildWorkspaceMember()], [ws], [existing]]
			mockResults.update = [updated]
			mockResults.insert = [{}]

			await app.request(jsonRequest('PATCH', `/api/objects/${existing.id}`, { status: 'active' }))

			const eventInsert = calls.inserts.find(
				(row): row is { action: string; entityId: string; data: unknown } =>
					typeof row === 'object' &&
					row !== null &&
					(row as { entityId?: unknown }).entityId === existing.id,
			)
			expect(eventInsert?.action).toBe('status_changed')
			expect(eventInsert?.data).toEqual({
				changes: [{ field: 'status', old: 'opportunity', new: 'active' }],
			})
		})

		it('emits N-element data.changes for a multi-field edit', async () => {
			const existing = buildObject({ title: 'Old', status: 'opportunity' })
			const updated = { ...existing, title: 'New', status: 'active' }
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			const ws = buildWorkspace({
				id: existing.workspaceId,
				settings: { statuses: { [existing.type]: ['opportunity', 'active'] } },
			})
			// First select: existing object, second: workspace membership, third:
			// workspace settings, fourth: the in-transaction FOR UPDATE re-read.
			mockResults.selectQueue = [[existing], [buildWorkspaceMember()], [ws], [existing]]
			mockResults.update = [updated]
			mockResults.insert = [{}]

			await app.request(
				jsonRequest('PATCH', `/api/objects/${existing.id}`, {
					title: 'New',
					status: 'active',
				}),
			)

			const eventInsert = calls.inserts.find(
				(row): row is { action: string; data: { changes: unknown[] } } =>
					typeof row === 'object' &&
					row !== null &&
					(row as { entityId?: unknown }).entityId === existing.id,
			)
			expect(eventInsert?.action).toBe('status_changed')
			expect(eventInsert?.data.changes).toEqual(
				expect.arrayContaining([
					{ field: 'status', old: 'opportunity', new: 'active' },
					{ field: 'title', old: 'Old', new: 'New' },
				]),
			)
			expect(eventInsert?.data.changes).toHaveLength(2)
		})

		it('returns 404 when object not found', async () => {
			const { app } = createTestApp(objectsRoutes, '/api/objects')

			const res = await app.request(
				jsonRequest(
					'PATCH',
					'/api/objects/00000000-0000-0000-0000-000000000099',
					buildUpdateObjectBody(),
				),
			)

			expect(res.status).toBe(404)
		})

		it('returns 400 for invalid status update', async () => {
			const existing = buildObject()
			const ws = buildWorkspace({ id: existing.workspaceId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// First select: existing object, second: workspace membership, third: workspace settings
			mockResults.selectQueue = [[existing], [buildWorkspaceMember()], [ws]]

			const res = await app.request(
				jsonRequest('PATCH', `/api/objects/${existing.id}`, { status: 'bogus_status' }),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toContain('Invalid status')
		})

		it('merges metadata instead of replacing it', async () => {
			const existing = buildObject({
				metadata: { linkedin_url: 'https://linkedin.com/in/test', company: 'Acme' },
			})
			const merged = {
				...existing,
				metadata: {
					linkedin_url: 'https://linkedin.com/in/test',
					company: 'Acme',
					priority: 'hot',
				},
			}
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// First select: existing object, second: workspace membership, third:
			// the workspace (type rules), fourth: the in-transaction FOR UPDATE re-read.
			mockResults.selectQueue = [
				[existing],
				[buildWorkspaceMember()],
				[buildWorkspace({ id: existing.workspaceId })],
				[existing],
			]
			mockResults.update = [merged]
			mockResults.insert = [{}] // event insert

			const res = await app.request(
				jsonRequest('PATCH', `/api/objects/${existing.id}`, {
					metadata: { priority: 'hot' },
				}),
			)

			expect(res.status).toBe(200)
			// Verify the update was called with merged metadata (existing + new)
			const body = await res.json()
			expect(body.metadata).toEqual({
				linkedin_url: 'https://linkedin.com/in/test',
				company: 'Acme',
				priority: 'hot',
			})
		})
	})

	describe('GET /api/objects/search', () => {
		it('returns 200 with search results', async () => {
			const obj1 = buildObject({ workspaceId: wsId, title: 'Login bug' })
			const obj2 = buildObject({ workspaceId: wsId, title: 'Signup flow' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.select = [obj1, obj2]

			const res = await app.request(
				jsonGet('/api/objects/search?q=bug', { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(Array.isArray(body)).toBe(true)
		})

		it('sends object_search_run with counts only, also from the word-only path', async () => {
			capturePosthogEventMock.mockClear()
			const obj1 = buildObject({ workspaceId: wsId, title: 'Refund policy' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects', 'agent-1', 'agent')
			mockResults.select = [obj1]

			const res = await app.request(
				jsonGet('/api/objects/search?q=secret-refund-wording', { 'x-workspace-id': wsId }),
			)
			expect(res.status).toBe(200)

			const calls = capturePosthogEventMock.mock.calls.filter((c) => c[0] === 'object_search_run')
			expect(calls).toHaveLength(1)
			const [, distinctId, props] = calls[0] as [string, string, Record<string, unknown>]
			expect(distinctId).toBe('agent-1')
			expect(props).toMatchObject({
				workspace_id: wsId,
				actor_type: 'agent',
				word_hits: 1,
				meaning_only_hits: 0,
				meaning_enabled: false,
				meaning_ok: true,
			})
			expect(typeof props.ms).toBe('number')
			// Counts only: nothing of the query, the titles or an error goes out.
			expect(Object.keys(props).sort()).toEqual(
				[
					'actor_type',
					'meaning_enabled',
					'meaning_ok',
					'meaning_only_hits',
					'ms',
					'word_hits',
					'workspace_id',
				].sort(),
			)
			expect(JSON.stringify(props)).not.toContain('refund')
		})

		it('makes no meaning call from the list route', async () => {
			capturePosthogEventMock.mockClear()
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.select = [buildObject({ workspaceId: wsId })]

			const res = await app.request(jsonGet('/api/objects?q=refund', { 'x-workspace-id': wsId }))
			expect(res.status).toBe(200)
			expect(
				capturePosthogEventMock.mock.calls.filter((c) => c[0] === 'object_search_run'),
			).toHaveLength(0)
		})

		it('returns 400 when a metadata.<field> filter has an unsafe field name', async () => {
			const { app } = createTestApp(objectsRoutes, '/api/objects')

			const res = await app.request(
				jsonGet('/api/objects/search?q=bug&metadata.bad-field=auto', {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toContain('bad-field')
			expect(body.error.details?.[0]?.field).toBe('metadata.bad-field')
		})

		it('returns 400 when a negated not.metadata.<field> filter has an unsafe field name', async () => {
			const { app } = createTestApp(objectsRoutes, '/api/objects')

			const res = await app.request(
				jsonGet('/api/objects/search?q=bug&not.metadata.bad-field=auto', {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.details?.[0]?.field).toBe('metadata.bad-field')
		})

		it('accepts a valid metadata.<field> filter and returns results', async () => {
			const obj = buildObject({ workspaceId: wsId, type: 'bet' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.select = [obj]

			const res = await app.request(
				jsonGet(
					'/api/objects/search?q=onboarding&type=bet&metadata.promotion_mode=human_approved',
					{
						'x-workspace-id': wsId,
					},
				),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(Array.isArray(body)).toBe(true)
		})

		it('does not require a type filter to apply a metadata.<field> filter', async () => {
			const obj = buildObject({ workspaceId: wsId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.select = [obj]

			const res = await app.request(
				jsonGet('/api/objects/search?q=bug&metadata.segment=enterprise', {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(200)
		})
	})

	describe('GET /api/objects/board', () => {
		it('returns column totals and paged objects', async () => {
			const ws = buildWorkspace({ id: wsId })
			const obj1 = buildObject({ workspaceId: wsId, type: 'task', status: 'todo' })
			const obj2 = buildObject({ workspaceId: wsId, type: 'task', status: 'todo' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [
				[ws],
				[
					{ value: 'todo', total: 3 },
					{ value: 'in_progress', total: 1 },
				],
				[obj1, obj2],
				[],
				[],
				[],
			]

			const res = await app.request(
				jsonGet('/api/objects/board?type=task&limit=2', { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			const todo = body.columns.find((column: { value: string }) => column.value === 'todo')
			expect(todo.total).toBe(3)
			expect(todo.objects).toHaveLength(2)
		})
	})

	describe('GET /api/objects/:id/graph', () => {
		it('returns 200 with object, relationships, connected objects, and events', async () => {
			const obj = buildObject({ workspaceId: wsId, type: 'bet' })
			const connectedObj = buildObject({ workspaceId: wsId })
			const rel = buildRelationship({
				sourceId: obj.id,
				targetId: connectedObj.id,
			})
			const comment = buildEvent({
				workspaceId: wsId,
				entityType: 'object',
				entityId: obj.id,
				action: 'commented',
				data: { content: 'looks good' },
			})
			const lifecycleEvent = buildEvent({
				workspaceId: wsId,
				entityType: obj.type,
				entityId: obj.id,
				action: 'created',
			})
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// 1) target object, 2) relationships, 3) files-membership lookup
			// (endpoints checked against `files` table so the read layer resolves by
			// id — returns [] here because `connectedObj` is not a file),
			// 4) connected objects, 5) events.
			mockResults.selectQueue = [[obj], [rel], [], [connectedObj], [comment, lifecycleEvent]]

			const res = await app.request(
				jsonGet(`/api/objects/${obj.id}/graph`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.object.id).toBe(obj.id)
			expect(body.relationships).toHaveLength(1)
			expect(body.connected_objects).toHaveLength(1)
			expect(body.events).toHaveLength(2)
			expect(body.events[0].action).toBe('commented')
			// Server-side formatted description matches what the UI renders
			expect(body.events[1].description).toBe('proposed bet')
		})

		it('resolves actor names for driver-change events in description', async () => {
			const obj = buildObject({ workspaceId: wsId, type: 'bet' })
			const alice = { id: '00000000-0000-0000-0000-0000000000a1', name: 'Alice' }
			const bob = { id: '00000000-0000-0000-0000-0000000000b2', name: 'Bob' }
			const driverChange = buildEvent({
				workspaceId: wsId,
				entityType: 'bet',
				entityId: obj.id,
				action: 'updated',
				data: {
					previous: { driver: alice.id },
					updated: { driver: bob.id },
				},
			})
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// 1: object, 2: relationships (empty → skips connected_objects fetch), 3: events, 4: actors
			mockResults.selectQueue = [[obj], [], [driverChange], [alice, bob]]

			const res = await app.request(
				jsonGet(`/api/objects/${obj.id}/graph`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.events).toHaveLength(1)
			expect(body.events[0].description).toBe('changed driver from Alice to Bob')
		})

		it('resolves actor names for driver-change events emitted in the new {changes} shape', async () => {
			const obj = buildObject({ workspaceId: wsId, type: 'bet' })
			const alice = { id: '00000000-0000-0000-0000-0000000000a1', name: 'Alice' }
			const bob = { id: '00000000-0000-0000-0000-0000000000b2', name: 'Bob' }
			const driverChange = buildEvent({
				workspaceId: wsId,
				entityType: 'bet',
				entityId: obj.id,
				action: 'updated',
				data: {
					changes: [{ field: 'driver', old: alice.id, new: bob.id }],
				},
			})
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[obj], [], [driverChange], [alice, bob]]

			const res = await app.request(
				jsonGet(`/api/objects/${obj.id}/graph`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.events[0].description).toBe('changed driver from Alice to Bob')
		})

		it('returns 404 when object not found', async () => {
			const { app } = createTestApp(objectsRoutes, '/api/objects')

			const res = await app.request(
				jsonGet('/api/objects/00000000-0000-0000-0000-000000000099/graph', {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(404)
		})

		it('inlines attached file metadata (from relationships) in the files field', async () => {
			const obj = buildObject({ workspaceId: wsId, type: 'bet' })
			const file = buildFile({ workspaceId: wsId })
			const rel = buildRelationship({
				sourceType: 'bet',
				sourceId: obj.id,
				targetType: 'file',
				targetId: file.id,
				type: 'attached',
			})
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// Queue order matches handler call order: 1) object, 2) relationships,
			// 3) files-membership lookup (endpoint resolves to the `files` table so
			// it is bucketed as a file — skips connected_objects), 4) events,
			// 5-8) the four parallel queries fired via Promise.all (isSubscribed,
			// getUnreadCount, getSubscriberCount, getStarredObjectIds), 9) file
			// title hydration (Slice 1 — populates `titleById` so file endpoints
			// on relationships get a hydrated name), 10) files summary.
			stubContinuationSummary()
			mockResults.selectQueue = [
				[obj],
				[rel],
				[{ id: file.id }],
				[],
				[],
				[],
				[],
				[],
				[{ id: file.id, name: file.name }],
				[file],
			]

			const res = await app.request(
				jsonGet(`/api/objects/${obj.id}/graph`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.files).toHaveLength(1)
			expect(body.files[0].id).toBe(file.id)
			expect(body.files[0].name).toBe(file.name)
			expect(body.files[0].mimeType).toBe('text/markdown')
			expect(body.files[0].url).toBe(`http://localhost:5173/${wsId}/files/${file.id}`)
		})

		it('inlines comment-attachment file metadata in the files field', async () => {
			const obj = buildObject({ workspaceId: wsId, type: 'bet' })
			const file = buildFile({ workspaceId: wsId })
			const comment = buildEvent({
				workspaceId: wsId,
				entityType: 'object',
				entityId: obj.id,
				action: 'commented',
				data: { content: 'see file', attachmentFileIds: [file.id] },
			})
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// 1) object, 2) relationships (empty → skips connected_objects), 3) events,
			// 4) comment edits and answer reasons for those comments (none),
			// 5-8) parallel queries (subscribed, unreadCount, subscriberCount, starredIds),
			// 9) files.
			stubContinuationSummary()
			mockResults.selectQueue = [[obj], [], [comment], [], [], [], [], [], [file]]

			const res = await app.request(
				jsonGet(`/api/objects/${obj.id}/graph`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.files).toHaveLength(1)
			expect(body.files[0].id).toBe(file.id)
		})

		it('returns empty files array when nothing is attached or referenced', async () => {
			const obj = buildObject({ workspaceId: wsId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[obj], [], []]

			const res = await app.request(
				jsonGet(`/api/objects/${obj.id}/graph`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.files).toEqual([])
		})

		it('resolves an edge whose sourceType label does not match the endpoint kind', async () => {
			// Regression for the bet: prior to id-based endpoint resolution, an
			// `informs` edge written with a specialised `sourceType` (`'insight'`)
			// still surfaced as expected because the label wasn't `'file'` — but
			// symmetric cases where a file endpoint was mislabeled would drop.
			// This test locks in that the read path never depends on the label:
			// the endpoint is resolved via the `files` table, and anything that
			// isn't a file is treated as an object endpoint.
			const bet = buildObject({ workspaceId: wsId, type: 'bet' })
			const insight = buildObject({ workspaceId: wsId, type: 'insight' })
			const rel = buildRelationship({
				sourceType: 'insight', // non-canonical — T1 convention would be 'object'
				sourceId: insight.id,
				targetType: 'bet', // non-canonical — T1 convention would be 'object'
				targetId: bet.id,
				type: 'informs',
			})
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// 1) bet, 2) relationships, 3) files-membership lookup (endpoint is
			// not a file → []), 4) connected objects (insight), 5) events.
			mockResults.selectQueue = [[bet], [rel], [], [insight], []]

			const res = await app.request(
				jsonGet(`/api/objects/${bet.id}/graph`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.relationships).toHaveLength(1)
			expect(body.relationships[0].id).toBe(rel.id)
			expect(body.connected_objects).toHaveLength(1)
			expect(body.connected_objects[0].id).toBe(insight.id)
		})

		it('resolves a file endpoint even when the edge label is a legacy object type', async () => {
			// The mirror case: an `attached` edge whose file endpoint is stamped
			// with a legacy label (e.g. `'bet'`) rather than the canonical
			// `'file'`. The endpoint id lives in the `files` table, so the read
			// layer buckets it as a file — the attachment surfaces in
			// `files`, not as a broken row in `connected_objects`.
			const obj = buildObject({ workspaceId: wsId, type: 'bet' })
			const file = buildFile({ workspaceId: wsId })
			const rel = buildRelationship({
				sourceType: 'bet',
				sourceId: obj.id,
				targetType: 'bet', // legacy mislabel — endpoint is a file
				targetId: file.id,
				type: 'attached',
			})
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// 1) object, 2) relationships, 3) files-membership lookup returns the
			// file (endpoint id resolves to `files.id`), so no connected_objects
			// fetch, 4) events, 5-8) parallel queries (subscribed, unreadCount,
			// subscriberCount, starredIds), 9) file-title hydration for
			// `titleById` (Slice 1), 10) files summary.
			stubContinuationSummary()
			mockResults.selectQueue = [
				[obj],
				[rel],
				[{ id: file.id }],
				[],
				[],
				[],
				[],
				[],
				[{ id: file.id, name: file.name }],
				[file],
			]

			const res = await app.request(
				jsonGet(`/api/objects/${obj.id}/graph`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.connected_objects).toEqual([])
			expect(body.files).toHaveLength(1)
			expect(body.files[0].id).toBe(file.id)
		})
	})

	describe('GET /api/objects/:id/references', () => {
		it('returns the unique-context count with the 7-day window', async () => {
			const obj = buildObject({ workspaceId: wsId, type: 'knowledge' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// One SELECT: the COUNT DISTINCT aggregate. The mock DB harness returns
			// whatever we queue for the aggregate row.
			mockResults.selectQueue = [[{ unique_contexts: 3 }]]

			const res = await app.request(
				jsonGet(`/api/objects/${obj.id}/references`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body).toEqual({ window_days: 7, unique_contexts: 3 })
		})

		it('returns 0 when no reference events exist', async () => {
			const obj = buildObject({ workspaceId: wsId, type: 'knowledge' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// Empty aggregate row — the coalesce in the handler falls back to 0.
			mockResults.selectQueue = [[{ unique_contexts: null }]]

			const res = await app.request(
				jsonGet(`/api/objects/${obj.id}/references`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.unique_contexts).toBe(0)
			expect(body.window_days).toBe(7)
		})
	})

	describe('DELETE /api/objects/:id', () => {
		it('returns 200 when deleted', async () => {
			const existing = buildObject()
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[existing], [buildWorkspaceMember()]]
			mockResults.insert = [{}] // event

			const res = await app.request(jsonDelete(`/api/objects/${existing.id}`))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.deleted).toBe(true)
		})

		it('returns 409 pointing at uninstall when the object is an installed flow', async () => {
			const existing = buildObject({ type: 'loop' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// object, membership, install row found
			mockResults.selectQueue = [[existing], [buildWorkspaceMember()], [{ id: randomUUID() }]]

			const res = await app.request(jsonDelete(`/api/objects/${existing.id}`))

			expect(res.status).toBe(409)
			const body = await res.json()
			expect(body.error.message).toContain('Uninstall the flow')
		})

		it('returns 404 when object not found', async () => {
			const { app } = createTestApp(objectsRoutes, '/api/objects')

			const res = await app.request(jsonDelete('/api/objects/00000000-0000-0000-0000-000000000099'))

			expect(res.status).toBe(404)
		})
	})

	describe('POST /api/objects - edge cases', () => {
		it('returns 500 when insert returns empty', async () => {
			const ws = buildWorkspace({ id: wsId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[ws]]
			mockResults.insert = [] // empty — insert failed

			const res = await app.request(
				jsonRequest('POST', '/api/objects', buildCreateObjectBody(), {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(500)
			const body = await res.json()
			expect(body.error.code).toBe('INTERNAL_ERROR')
			expect(body.error.message).toContain('Failed to create object')
		})
	})

	describe('PATCH /api/objects/:id - status_changed event', () => {
		it('logs status_changed event when status changes', async () => {
			const existing = buildObject({ status: 'todo' })
			const updated = { ...existing, status: 'in_progress' }
			const ws = buildWorkspace({ id: existing.workspaceId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// First select: existing object, second: workspace membership, third:
			// workspace settings, fourth: the in-transaction FOR UPDATE re-read.
			mockResults.selectQueue = [[existing], [buildWorkspaceMember()], [ws], [existing]]
			mockResults.update = [updated]
			mockResults.insert = [{}] // event insert

			const res = await app.request(
				jsonRequest('PATCH', `/api/objects/${existing.id}`, { status: 'in_progress' }),
			)

			expect(res.status).toBe(200)
		})
	})

	describe('GET /api/objects/:id/graph - no relationships', () => {
		it('returns empty arrays when no relationships or events exist', async () => {
			const obj = buildObject({ workspaceId: wsId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// First select: the object, second: relationships (empty), third: events (empty)
			mockResults.selectQueue = [[obj], [], []]

			const res = await app.request(
				jsonGet(`/api/objects/${obj.id}/graph`, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.object.id).toBe(obj.id)
			expect(body.relationships).toHaveLength(0)
			expect(body.connected_objects).toHaveLength(0)
			expect(body.events).toHaveLength(0)
		})
	})

	describe('Workspace membership enforcement', () => {
		it('GET /:id returns 404 when actor is not a workspace member', async () => {
			const obj = buildObject()
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// Object found, but membership check returns empty
			mockResults.selectQueue = [[obj], []]

			const res = await app.request(jsonGet(`/api/objects/${obj.id}`))
			expect(res.status).toBe(404)
		})

		it('PATCH /:id returns 404 when actor is not a workspace member', async () => {
			const existing = buildObject()
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// Object found, but membership check returns empty
			mockResults.selectQueue = [[existing], []]

			const res = await app.request(
				jsonRequest('PATCH', `/api/objects/${existing.id}`, buildUpdateObjectBody()),
			)
			expect(res.status).toBe(404)
		})

		it('DELETE /:id returns 404 when actor is not a workspace member', async () => {
			const existing = buildObject()
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// Object found, but membership check returns empty
			mockResults.selectQueue = [[existing], []]

			const res = await app.request(jsonDelete(`/api/objects/${existing.id}`))
			expect(res.status).toBe(404)
		})
	})

	describe('POST /api/objects/:id/verification', () => {
		// A Knowledge Author write — knowledge object with `provenance` containing "writer".
		function buildKnowledgeWrite(overrides?: Record<string, unknown>) {
			return buildObject({
				type: 'knowledge',
				metadata: { provenance: 'writer, claude-sonnet' },
				...overrides,
			})
		}

		it('stamps verification and emits a verified event on the object timeline', async () => {
			const existing = buildKnowledgeWrite()
			const updated = { ...existing }
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [
				[existing], // initial fetch
				[buildWorkspaceMember()], // isWorkspaceMember
				[{ role: 'admin', type: 'human' }], // isWorkspaceHumanAdminOrOwner
				[existing], // in-tx FOR UPDATE re-read
			]
			mockResults.update = [updated]
			mockResults.insert = [{}]

			const res = await app.request(
				jsonRequest('POST', `/api/objects/${existing.id}/verification`, { verified: true }),
			)

			expect(res.status).toBe(200)
			const eventInsert = calls.inserts.find(
				(row): row is { action: string; entityId: string; data: unknown } =>
					typeof row === 'object' &&
					row !== null &&
					(row as { entityId?: unknown }).entityId === existing.id,
			)
			expect(eventInsert?.action).toBe('verified')
			expect((eventInsert?.data as { verified?: boolean }).verified).toBe(true)
			const patchSet = calls.updates[0] as { metadata: Record<string, unknown> }
			expect(patchSet.metadata.verified_by).toBeTruthy()
			expect(typeof patchSet.metadata.verified_at).toBe('string')
		})

		it('unstamps verification and clears the metadata fields', async () => {
			const existing = buildKnowledgeWrite({
				metadata: {
					provenance: 'writer',
					verified_by: 'actor-x',
					verified_at: '2026-06-01T00:00:00.000Z',
				},
			})
			const updated = { ...existing }
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [
				[existing],
				[buildWorkspaceMember()],
				[{ role: 'owner', type: 'human' }],
				[existing],
			]
			mockResults.update = [updated]
			mockResults.insert = [{}]

			const res = await app.request(
				jsonRequest('POST', `/api/objects/${existing.id}/verification`, { verified: false }),
			)

			expect(res.status).toBe(200)
			const eventInsert = calls.inserts.find(
				(row): row is { action: string; entityId: string; data: unknown } =>
					typeof row === 'object' &&
					row !== null &&
					(row as { entityId?: unknown }).entityId === existing.id,
			)
			expect(eventInsert?.action).toBe('unverified')
			const patchSet = calls.updates[0] as { metadata: Record<string, unknown> }
			expect(patchSet.metadata.verified_by).toBeUndefined()
			expect(patchSet.metadata.verified_at).toBeUndefined()
			// Provenance and other unrelated metadata are preserved.
			expect(patchSet.metadata.provenance).toBe('writer')
		})

		it('returns 409 when the object is not a knowledge type', async () => {
			const existing = buildObject({ type: 'task' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[existing], [buildWorkspaceMember()]]

			const res = await app.request(
				jsonRequest('POST', `/api/objects/${existing.id}/verification`, { verified: true }),
			)

			expect(res.status).toBe(409)
		})

		it('returns 409 when the knowledge object has no writer provenance', async () => {
			const existing = buildObject({
				type: 'knowledge',
				metadata: { provenance: 'human-review' },
			})
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[existing], [buildWorkspaceMember()]]

			const res = await app.request(
				jsonRequest('POST', `/api/objects/${existing.id}/verification`, { verified: true }),
			)

			expect(res.status).toBe(409)
		})

		it('returns 403 when caller is a member but not admin/owner', async () => {
			const existing = buildKnowledgeWrite()
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [
				[existing],
				[buildWorkspaceMember({ role: 'member' })],
				[], // isWorkspaceHumanAdminOrOwner: no matching row
			]

			const res = await app.request(
				jsonRequest('POST', `/api/objects/${existing.id}/verification`, { verified: true }),
			)

			expect(res.status).toBe(403)
		})

		it('returns 403 when caller is an agent (even with admin role)', async () => {
			const existing = buildKnowledgeWrite()
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [
				[existing],
				[buildWorkspaceMember({ role: 'admin' })],
				// The join filters agents out server-side; helper returns [] here.
				[],
			]

			const res = await app.request(
				jsonRequest('POST', `/api/objects/${existing.id}/verification`, { verified: true }),
			)

			expect(res.status).toBe(403)
		})

		it('returns 404 when the object does not exist', async () => {
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[]]

			const res = await app.request(
				jsonRequest('POST', '/api/objects/00000000-0000-0000-0000-000000000099/verification', {
					verified: true,
				}),
			)

			expect(res.status).toBe(404)
		})
	})

	describe('POST /api/objects/:id/undo-write', () => {
		const KA_NAME = 'Knowledge Author'

		function buildKnowledgeObject(overrides?: Record<string, unknown>) {
			return buildObject({
				type: 'knowledge',
				metadata: { summary: 'About the company (post-write)' },
				...overrides,
			})
		}

		function buildKAUpdateEvent(
			entityId: string,
			overrides?: Partial<{
				createdAt: Date
				action: 'updated' | 'status_changed'
				changes: Array<{ field: string; old: unknown; new: unknown }>
			}>,
		) {
			return buildEvent({
				action: overrides?.action ?? 'updated',
				entityType: 'knowledge',
				entityId,
				createdAt: overrides?.createdAt ?? new Date(),
				data: {
					changes: overrides?.changes ?? [
						{ field: 'title', old: 'Company (old)', new: 'Company (new)' },
					],
				},
			})
		}

		function eventRow(event: ReturnType<typeof buildKAUpdateEvent>) {
			// The route reads the event first, then its author by id in a second query. These two
			// helpers mirror the rows each query returns so mockResults.selectQueue matches.
			return {
				id: event.id,
				workspaceId: event.workspaceId,
				actorId: event.actorId,
				action: event.action,
				entityType: event.entityType,
				entityId: event.entityId,
				data: event.data,
				createdAt: event.createdAt,
			}
		}

		const kaAuthor = { type: 'agent', name: KA_NAME }

		it('reverses a KA update and emits a knowledge_write_undone event', async () => {
			const existing = buildKnowledgeObject({ title: 'Company (new)' })
			const event = buildKAUpdateEvent(existing.id)
			const reverted = { ...existing, title: 'Company (old)' }
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [
				[existing], // initial fetch
				[buildWorkspaceMember()], // isWorkspaceMember
				[eventRow(event)], // event
				[kaAuthor], // its author, read by id
				[{ role: 'admin', type: 'human' }], // isWorkspaceHumanAdminOrOwner
				[existing], // FOR UPDATE re-read
			]
			mockResults.update = [reverted]
			mockResults.insert = [{}]

			const res = await app.request(
				jsonRequest('POST', `/api/objects/${existing.id}/undo-write`, { eventId: event.id }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.title).toBe('Company (old)')

			const reversalInsert = calls.inserts.find(
				(row): row is { action: string; entityId: string; data: unknown } =>
					typeof row === 'object' &&
					row !== null &&
					(row as { entityId?: unknown }).entityId === existing.id,
			)
			expect(reversalInsert?.action).toBe('knowledge_write_undone')
			const data = reversalInsert?.data as { original_event_id: number }
			expect(data.original_event_id).toBe(event.id)

			const patchSet = calls.updates[0] as { title: string }
			expect(patchSet.title).toBe('Company (old)')
		})

		it('returns 404 when the actor is not a member of the object workspace', async () => {
			const existing = buildKnowledgeObject()
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[existing], []] // member check returns empty

			const res = await app.request(
				jsonRequest('POST', `/api/objects/${existing.id}/undo-write`, { eventId: 1 }),
			)
			expect(res.status).toBe(404)
		})

		it('returns 409 when the object is not a knowledge type', async () => {
			const existing = buildObject({ type: 'task' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[existing], [buildWorkspaceMember()]]

			const res = await app.request(
				jsonRequest('POST', `/api/objects/${existing.id}/undo-write`, { eventId: 1 }),
			)
			expect(res.status).toBe(409)
		})

		it('returns 404 when the referenced event cannot be found on this object', async () => {
			const existing = buildKnowledgeObject()
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [
				[existing],
				[buildWorkspaceMember()],
				[], // no such event
			]

			const res = await app.request(
				jsonRequest('POST', `/api/objects/${existing.id}/undo-write`, { eventId: 9999 }),
			)
			expect(res.status).toBe(404)
		})

		it('returns 409 when the event was not authored by the Knowledge Author', async () => {
			const existing = buildKnowledgeObject()
			const event = buildKAUpdateEvent(existing.id)
			const row = eventRow(event)
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [
				[existing],
				[buildWorkspaceMember()],
				[row],
				[{ type: 'agent', name: 'Some Other Agent' }],
			]

			const res = await app.request(
				jsonRequest('POST', `/api/objects/${existing.id}/undo-write`, { eventId: event.id }),
			)
			expect(res.status).toBe(409)
		})

		it('returns 409 when the event action is not updated / status_changed', async () => {
			const existing = buildKnowledgeObject()
			const event = buildKAUpdateEvent(existing.id)
			const row = { ...eventRow(event), action: 'created' }
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[existing], [buildWorkspaceMember()], [row], [kaAuthor]]

			const res = await app.request(
				jsonRequest('POST', `/api/objects/${existing.id}/undo-write`, { eventId: event.id }),
			)
			expect(res.status).toBe(409)
		})

		it('returns 410 when the event is older than 7 days', async () => {
			const existing = buildKnowledgeObject()
			const oldEvent = buildKAUpdateEvent(existing.id, {
				createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
			})
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [
				[existing],
				[buildWorkspaceMember()],
				[eventRow(oldEvent)],
				[kaAuthor],
			]

			const res = await app.request(
				jsonRequest('POST', `/api/objects/${existing.id}/undo-write`, { eventId: oldEvent.id }),
			)
			expect(res.status).toBe(410)
		})

		it('returns 403 when the caller is a member but not admin/owner', async () => {
			const existing = buildKnowledgeObject()
			const event = buildKAUpdateEvent(existing.id)
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [
				[existing],
				[buildWorkspaceMember({ role: 'member' })],
				[eventRow(event)],
				[kaAuthor],
				[], // isWorkspaceHumanAdminOrOwner: no matching row
			]

			const res = await app.request(
				jsonRequest('POST', `/api/objects/${existing.id}/undo-write`, { eventId: event.id }),
			)
			expect(res.status).toBe(403)
		})

		it('returns 403 when the caller is an agent (even with admin role)', async () => {
			const existing = buildKnowledgeObject()
			const event = buildKAUpdateEvent(existing.id)
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [
				[existing],
				[buildWorkspaceMember({ role: 'admin' })],
				[eventRow(event)],
				[kaAuthor],
				[], // join filters agents
			]

			const res = await app.request(
				jsonRequest('POST', `/api/objects/${existing.id}/undo-write`, { eventId: event.id }),
			)
			expect(res.status).toBe(403)
		})

		it('reverses only the fields carried by the event (partial-field undo)', async () => {
			// Object has a later-written field the KA event never touched — the
			// undo must leave that field intact rather than clobbering it.
			const existing = buildKnowledgeObject({
				title: 'Company (new)',
				content: 'body written by someone else after the KA edit',
			})
			const event = buildKAUpdateEvent(existing.id, {
				changes: [{ field: 'title', old: 'Company (old)', new: 'Company (new)' }],
			})
			const reverted = { ...existing, title: 'Company (old)' }
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [
				[existing],
				[buildWorkspaceMember()],
				[eventRow(event)],
				[kaAuthor],
				[{ role: 'owner', type: 'human' }],
				[existing],
			]
			mockResults.update = [reverted]
			mockResults.insert = [{}]

			const res = await app.request(
				jsonRequest('POST', `/api/objects/${existing.id}/undo-write`, { eventId: event.id }),
			)

			expect(res.status).toBe(200)
			// UPDATE only patches the fields the event changed — no 'content' key.
			const patchSet = calls.updates[0] as Record<string, unknown>
			expect(patchSet.title).toBe('Company (old)')
			expect(patchSet.content).toBeUndefined()
		})
	})

	describe('POST /api/objects/migrate-type', () => {
		// isWorkspaceHumanAdminOrOwner lookup: the caller is a human owner.
		const humanAdmin = [{ role: 'owner', type: 'human' }]

		it.each([
			['a plain member', { role: 'member', type: 'human' }],
			['an agent', { role: 'member', type: 'agent' }],
			['an admin agent', { role: 'admin', type: 'agent' }],
		])('returns 403 and changes nothing when the caller is %s', async (_label, callerRow) => {
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[callerRow]]

			for (const body of [
				{ fromType: 'task', toType: 'bet', mode: 'migrate' },
				{ fromType: 'task', mode: 'delete' },
			]) {
				const res = await app.request(
					jsonRequest('POST', '/api/objects/migrate-type', body, { 'x-workspace-id': wsId }),
				)
				expect(res.status).toBe(403)
				mockResults.selectQueue = [[callerRow]]
			}

			expect(calls.updates).toHaveLength(0)
			expect(calls.inserts).toHaveLength(0)
		})

		it('returns 200 for a human admin', async () => {
			const ws = buildWorkspace({ id: wsId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[{ role: 'admin', type: 'human' }], [ws], []]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects/migrate-type',
					{ fromType: 'task', toType: 'bet', mode: 'migrate' },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(200)
		})

		it('returns 200 and migrates rows to the new type', async () => {
			const ws = buildWorkspace({ id: wsId })
			const obj1 = buildObject({ workspaceId: wsId, type: 'task', status: 'todo' })
			const obj2 = buildObject({ workspaceId: wsId, type: 'task', status: 'done' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// 1) admin check, 2) workspace lookup, 3) rows of fromType
			mockResults.selectQueue = [humanAdmin, [ws], [obj1, obj2]]
			// 2 update calls + 2 event inserts inside the transaction
			mockResults.update = [{}]
			mockResults.insert = [{}]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects/migrate-type',
					{ fromType: 'task', toType: 'bet', mode: 'migrate' },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body).toMatchObject({
				mode: 'migrate',
				fromType: 'task',
				toType: 'bet',
				count: 2,
			})
		})

		it('returns 200 and 0 count when fromType has no rows', async () => {
			const ws = buildWorkspace({ id: wsId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [humanAdmin, [ws], []]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects/migrate-type',
					{ fromType: 'task', toType: 'bet', mode: 'migrate' },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.count).toBe(0)
		})

		it('returns 400 for invalid toType', async () => {
			const ws = buildWorkspace({ id: wsId })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [humanAdmin, [ws]]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects/migrate-type',
					{ fromType: 'task', toType: 'nonexistent', mode: 'migrate' },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
		})

		it('returns 400 when mode=migrate omits toType', async () => {
			const { app } = createTestApp(objectsRoutes, '/api/objects')

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects/migrate-type',
					{ fromType: 'task', mode: 'migrate' },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
		})

		it('returns 400 when fromType equals toType', async () => {
			const { app } = createTestApp(objectsRoutes, '/api/objects')

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects/migrate-type',
					{ fromType: 'task', toType: 'task', mode: 'migrate' },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
		})

		it('returns 200 and deletes rows in delete mode', async () => {
			const ws = buildWorkspace({ id: wsId })
			const obj1 = buildObject({ workspaceId: wsId, type: 'task' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// 1) admin check, 2) workspace lookup, 3) rows to delete (id list)
			mockResults.selectQueue = [humanAdmin, [ws], [{ id: obj1.id }]]
			mockResults.delete = [{}]
			mockResults.insert = [{}]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects/migrate-type',
					{ fromType: 'task', mode: 'delete' },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body).toMatchObject({ mode: 'delete', fromType: 'task', count: 1 })
		})

		it('applies statusMap and falls back when target lacks the source status', async () => {
			const ws = buildWorkspace({ id: wsId })
			// 'task' statuses → ['todo', 'in_progress', 'done', 'blocked']
			// 'bet'  statuses → ['opportunity', 'proposed', 'active', ...] — no overlap
			const obj1 = buildObject({ workspaceId: wsId, type: 'task', status: 'todo' })
			const obj2 = buildObject({ workspaceId: wsId, type: 'task', status: 'done' })
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [humanAdmin, [ws], [obj1, obj2]]
			mockResults.update = [{}]
			mockResults.insert = [{}]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects/migrate-type',
					{
						fromType: 'task',
						toType: 'bet',
						mode: 'migrate',
						// 'todo' is mapped explicitly; 'done' has no entry → uses fallback
						statusMap: { todo: 'active' },
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(200)
			// First update: 'todo' → 'active' via statusMap
			expect(calls.updates[0]).toMatchObject({ type: 'bet', status: 'active' })
			// Second update: 'done' isn't a valid bet status and isn't in statusMap → first bet status
			expect(calls.updates[1]).toMatchObject({ type: 'bet', status: 'opportunity' })
		})

		it('returns 400 when target type has no statuses configured', async () => {
			const ws = buildWorkspace({
				id: wsId,
				settings: {
					enabled_modules: ['work'],
					display_names: { bet: 'Bet', task: 'Task' },
					statuses: {
						task: ['todo', 'done'],
						bet: [],
					},
				},
			})
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [humanAdmin, [ws]]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects/migrate-type',
					{ fromType: 'task', toType: 'bet', mode: 'migrate' },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
		})

		it('returns 404 when workspace not found', async () => {
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [humanAdmin, []]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects/migrate-type',
					{ fromType: 'task', toType: 'bet', mode: 'migrate' },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(404)
		})
	})

	// Retro-instrumentation for the (closed) Knowledge Extension bet — the
	// route is the single choke point for every knowledge write and read
	// regardless of client (UI, MCP, agent CLI), so both events fire from
	// here.
	describe('knowledge object instrumentation', () => {
		function buildKnowledgeWorkspace() {
			return buildWorkspace({
				id: wsId,
				settings: {
					enabled_modules: ['work'],
					display_names: { insight: 'Insight', bet: 'Bet', task: 'Task', knowledge: 'Knowledge' },
					// getAllValidTypes() merges Object.keys(settings.statuses) with module
					// types, so seeding a `knowledge` status list is enough to make
					// `type: 'knowledge'` a valid choice without registering the module.
					statuses: {
						insight: ['new', 'processing'],
						bet: ['opportunity', 'active'],
						task: ['todo', 'done'],
						knowledge: ['active', 'archived'],
					},
					field_definitions: {},
					relationship_types: ['informs'],
				},
			})
		}

		beforeEach(() => {
			capturePosthogEventMock.mockClear()
			capturePosthogEventMock.mockResolvedValue(undefined)
		})

		it('fires knowledge_object_created with created_via=mcp when the MCP header is set', async () => {
			const ws = buildKnowledgeWorkspace()
			const created = buildObject({ workspaceId: wsId, type: 'knowledge', status: 'active' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			// Workspace lookup, then the dedup preflight SELECT over existing
			// knowledge titles (empty — this is the happy path).
			mockResults.selectQueue = [[ws], []]
			mockResults.insert = [created]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects',
					{ type: 'knowledge', title: 'Data model overview', status: 'active' },
					{ 'x-workspace-id': wsId, 'x-client-source': 'mcp' },
				),
			)

			expect(res.status).toBe(201)
			expect(capturePosthogEventMock).toHaveBeenCalledWith('knowledge_object_created', wsId, {
				workspace_id: wsId,
				actor_id: 'test-actor-id',
				object_id: created.id,
				created_via: 'mcp',
			})
		})

		it('fires knowledge_object_created with created_via=ui when no client header is set (human actor)', async () => {
			const ws = buildKnowledgeWorkspace()
			const created = buildObject({ workspaceId: wsId, type: 'knowledge', status: 'active' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[ws], []]
			mockResults.insert = [created]

			await app.request(
				jsonRequest(
					'POST',
					'/api/objects',
					{ type: 'knowledge', title: 'Onboarding checklist', status: 'active' },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(capturePosthogEventMock).toHaveBeenCalledWith(
				'knowledge_object_created',
				wsId,
				expect.objectContaining({ created_via: 'ui' }),
			)
		})

		it('does not fire knowledge_object_created for non-knowledge object types', async () => {
			const ws = buildWorkspace({ id: wsId })
			const created = buildObject({ workspaceId: wsId, type: 'task' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[ws]]
			mockResults.insert = [created]

			await app.request(
				jsonRequest('POST', '/api/objects', buildCreateObjectBody(), {
					'x-workspace-id': wsId,
					'x-client-source': 'ui',
				}),
			)

			const knowledgeCalls = capturePosthogEventMock.mock.calls.filter(
				(call) => call[0] === 'knowledge_object_created',
			)
			expect(knowledgeCalls).toHaveLength(0)
		})

		it('fires knowledge_object_read with accessed_via=ui on GET when object is a knowledge type', async () => {
			const obj = buildObject({ workspaceId: wsId, type: 'knowledge', status: 'active' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.select = [obj]

			const res = await app.request(jsonGet(`/api/objects/${obj.id}`, { 'x-client-source': 'ui' }))

			expect(res.status).toBe(200)
			expect(capturePosthogEventMock).toHaveBeenCalledWith('knowledge_object_read', wsId, {
				workspace_id: wsId,
				actor_id: 'test-actor-id',
				object_id: obj.id,
				accessed_via: 'ui',
			})
		})

		it('fires knowledge_object_read with accessed_via=mcp when the MCP header is set', async () => {
			const obj = buildObject({ workspaceId: wsId, type: 'knowledge', status: 'active' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.select = [obj]

			await app.request(jsonGet(`/api/objects/${obj.id}`, { 'x-client-source': 'mcp' }))

			expect(capturePosthogEventMock).toHaveBeenCalledWith(
				'knowledge_object_read',
				wsId,
				expect.objectContaining({ accessed_via: 'mcp' }),
			)
		})

		it('does not fire knowledge_object_read for non-knowledge GETs', async () => {
			const obj = buildObject({ workspaceId: wsId, type: 'task' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.select = [obj]

			await app.request(jsonGet(`/api/objects/${obj.id}`, { 'x-client-source': 'ui' }))

			const readCalls = capturePosthogEventMock.mock.calls.filter(
				(call) => call[0] === 'knowledge_object_read',
			)
			expect(readCalls).toHaveLength(0)
		})
	})
})

describe('POST /api/objects - flow cap', () => {
	// A flow is an object of type 'loop'. The mock db answers the workspace lookup first,
	// then the flow count.
	async function createFlow(
		billing: Record<string, unknown> | null,
		flowCount: number,
		wsOverrides: Record<string, unknown> = {},
	) {
		const base = buildWorkspace({ id: wsId })
		const ws = {
			...base,
			enterpriseGranted: false,
			...wsOverrides,
			settings: { ...base.settings, ...(billing ? { billing } : {}) },
		}
		const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
		mockResults.selectQueue = [[ws], [{ n: flowCount }]]
		mockResults.insert = [buildObject({ workspaceId: wsId, type: 'loop' })]
		return app.request(
			jsonRequest(
				'POST',
				'/api/objects',
				buildCreateObjectBody({ type: 'loop', status: 'running' }),
				{
					'x-workspace-id': wsId,
				},
			),
		)
	}

	it('lets Free create flows up to 3', async () => {
		expect((await createFlow({ plan: 'trial' }, 2)).status).toBe(201)
	})

	it('blocks the 4th flow on Free', async () => {
		const res = await createFlow({ plan: 'trial' }, 3)
		expect(res.status).toBe(403)
		const body = await res.json()
		expect(body.error).toMatchObject({ code: 'FLOW_CAP_EXCEEDED', plan: 'trial', used: 3, cap: 3 })
	})

	it('treats a workspace with no billing settings as Free', async () => {
		expect((await createFlow(null, 3)).status).toBe(403)
	})

	it('lets Starter create its 3rd flow and blocks the 4th', async () => {
		expect((await createFlow({ plan: 'starter' }, 2)).status).toBe(201)
		const res = await createFlow({ plan: 'starter' }, 3)
		expect(res.status).toBe(403)
		expect((await res.json()).error).toMatchObject({ code: 'FLOW_CAP_EXCEEDED', plan: 'starter' })
	})

	it.each(['pro', 'ultra', 'enterprise'])('does not limit flows on %s', async (plan) => {
		expect((await createFlow({ plan }, 50)).status).toBe(201)
	})

	it('does not limit an enterprise-granted workspace on the Free plan', async () => {
		expect((await createFlow({ plan: 'trial' }, 50, { enterpriseGranted: true })).status).toBe(201)
	})
})

describe('type rules on write', () => {
	function buildRulesWorkspace() {
		const base = buildWorkspace({ id: wsId })
		return {
			...base,
			settings: {
				...base.settings,
				enabled_modules: ['work', 'knowledge'],
				statuses: {
					...base.settings.statuses,
					bet: [...base.settings.statuses.bet, 'live'],
					knowledge: ['draft', 'validated', 'deprecated'],
					content: ['new'],
				},
				field_definitions: {
					content: [
						{ name: 'content_type', type: 'enum', values: ['article', 'guide'], required: false },
						{ name: 'cta', type: 'text', required: true },
					],
				},
			},
		}
	}

	const knowledgeBody = (metadata?: Record<string, unknown>) => ({
		type: 'knowledge',
		title: 'Data model overview',
		status: 'draft',
		...(metadata ? { metadata } : {}),
	})

	beforeEach(() => {
		capturePosthogEventMock.mockClear()
		capturePosthogEventMock.mockResolvedValue(undefined)
	})

	describe('POST /api/objects', () => {
		it('creates a knowledge page with no summary and returns a warning that names it', async () => {
			const created = buildObject({ workspaceId: wsId, type: 'knowledge', status: 'draft' })
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[buildRulesWorkspace()], []]
			mockResults.insert = [created]

			const res = await app.request(
				jsonRequest('POST', '/api/objects', knowledgeBody(), { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.warnings).toHaveLength(1)
			expect(body.warnings[0]).toContain('summary is missing for knowledge')
			expect(calls.inserts.length).toBeGreaterThan(0)
			expect(capturePosthogEventMock).not.toHaveBeenCalledWith(
				'type_rule_refused',
				expect.anything(),
				expect.anything(),
			)
		})

		it('refuses a knowledge page created already validated with no summary', async () => {
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[buildRulesWorkspace()], []]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects',
					{ ...knowledgeBody(), status: 'validated' },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toBe('summary is required to validate')
			expect(calls.inserts).toHaveLength(0)
		})

		it('fires type_rule_refused with names only, no values, titles or error text', async () => {
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[buildRulesWorkspace()], []]

			await app.request(
				jsonRequest(
					'POST',
					'/api/objects',
					{ ...knowledgeBody(), status: 'validated' },
					{ 'x-workspace-id': wsId, 'x-client-source': 'mcp' },
				),
			)

			expect(capturePosthogEventMock).toHaveBeenCalledTimes(1)
			expect(capturePosthogEventMock).toHaveBeenCalledWith('type_rule_refused', 'test-actor-id', {
				workspace_id: wsId,
				actor_id: 'test-actor-id',
				object_type: 'knowledge',
				rule: 'required_to_validate',
				actor_type: 'human',
				created_via: 'mcp',
			})
		})

		it('reports the word custom for a custom type and api when no client marker is set', async () => {
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[buildRulesWorkspace()]]

			await app.request(
				jsonRequest(
					'POST',
					'/api/objects',
					{
						type: 'content',
						title: 'A post',
						status: 'new',
						metadata: { cta: 'x', content_type: 'podcast' },
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(capturePosthogEventMock).toHaveBeenCalledWith(
				'type_rule_refused',
				'test-actor-id',
				expect.objectContaining({ object_type: 'custom', rule: 'enum_value', created_via: 'api' }),
			)
		})

		it('refuses a content type outside the list and lists the allowed values', async () => {
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[buildRulesWorkspace()]]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects',
					{
						type: 'content',
						title: 'A post',
						status: 'new',
						metadata: { cta: 'x', content_type: 'podcast' },
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toBe('content_type must be one of: article, guide')
			expect(body.error.details[0].expected).toBe("'article' | 'guide'")
		})

		it('returns every broken rule in one refusal', async () => {
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[buildRulesWorkspace()]]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects',
					{
						type: 'content',
						title: 'A post',
						status: 'new',
						metadata: { content_type: 'podcast' },
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.details.map((d: { field: string }) => d.field)).toEqual([
				'metadata.content_type',
				'metadata.cta',
			])
		})

		it('creates a knowledge page that has a summary', async () => {
			const created = buildObject({ workspaceId: wsId, type: 'knowledge', status: 'draft' })
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[buildRulesWorkspace()], []]
			mockResults.insert = [created]

			const res = await app.request(
				jsonRequest('POST', '/api/objects', knowledgeBody({ summary: 'Two sentences.' }), {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(201)
			expect((await res.json()).warnings).toBeUndefined()
			expect(capturePosthogEventMock).not.toHaveBeenCalledWith(
				'type_rule_refused',
				expect.anything(),
				expect.anything(),
			)
		})
	})

	describe('PATCH /api/objects/:id', () => {
		const oldPage = () =>
			buildObject({ workspaceId: wsId, type: 'knowledge', status: 'draft', metadata: {} })

		function patch(existing: ReturnType<typeof buildObject>, body: object) {
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [
				[existing],
				[buildWorkspaceMember()],
				[buildRulesWorkspace()],
				[existing],
			]
			mockResults.update = [{ ...existing, ...body }]
			mockResults.insert = [{}]
			return { calls, res: app.request(jsonRequest('PATCH', `/api/objects/${existing.id}`, body)) }
		}

		it('refuses setting a required field empty and writes nothing', async () => {
			const existing = buildObject({ workspaceId: wsId, type: 'content', status: 'new' })
			const { res, calls } = patch(existing, { metadata: { cta: '' } })

			expect((await res).status).toBe(400)
			expect(calls.updates).toHaveLength(0)
		})

		it('never checks summary on a write that does not touch status', async () => {
			const { res } = patch(oldPage(), { metadata: { summary: '' } })

			expect((await res).status).toBe(200)
		})

		it('never checks a field the write does not touch, so an old page without a summary can change', async () => {
			const { res } = patch(oldPage(), { metadata: { confidence: 'high' } })

			expect((await res).status).toBe(200)
		})

		it('never checks a status change to anything but validated', async () => {
			const { res } = patch(oldPage(), { status: 'deprecated' })

			expect((await res).status).toBe(200)
			expect(capturePosthogEventMock).not.toHaveBeenCalledWith(
				'type_rule_refused',
				expect.anything(),
				expect.anything(),
			)
		})

		it('refuses setting a page to validated without a summary and writes nothing', async () => {
			const { res, calls } = patch(oldPage(), { status: 'validated' })

			const r = await res
			expect(r.status).toBe(400)
			expect((await r.json()).error.message).toBe('summary is required to validate')
			expect(calls.updates).toHaveLength(0)
		})

		it('sets a page to validated when the same write brings a summary', async () => {
			const { res } = patch(oldPage(), {
				status: 'validated',
				metadata: { summary: 'Two sentences.' },
			})

			expect((await res).status).toBe(200)
		})

		it('sets a page to validated when it already has a summary', async () => {
			const withSummary = buildObject({
				workspaceId: wsId,
				type: 'knowledge',
				status: 'draft',
				metadata: { summary: 'Already there.' },
			})
			const { res } = patch(withSummary, { status: 'validated' })

			expect((await res).status).toBe(200)
		})

		it('refuses an off-list enum value written on update', async () => {
			const existing = buildObject({ workspaceId: wsId, type: 'content', status: 'new' })
			const { res } = patch(existing, { metadata: { content_type: 'podcast' } })

			const r = await res
			expect(r.status).toBe(400)
			expect((await r.json()).error.message).toBe('content_type must be one of: article, guide')
		})
	})

	describe('success event on a move to active or live', () => {
		const valid = 'signup_completed | threshold: >= 10'

		it('refuses a single move of a bet to live with prose, and writes nothing', async () => {
			const bet = buildObject({
				workspaceId: wsId,
				type: 'bet',
				status: 'active',
				metadata: { success_event: 'more people sign up' },
			})
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[bet], [buildWorkspaceMember()], [buildRulesWorkspace()], [bet]]
			mockResults.update = [{ ...bet, status: 'live' }]
			mockResults.insert = [{}]

			const res = await app.request(
				jsonRequest('PATCH', `/api/objects/${bet.id}`, { status: 'live' }),
			)

			expect(res.status).toBe(400)
			expect((await res.json()).error.message).toContain('none, internal | guard:')
			expect(calls.inserts).toHaveLength(0)
		})

		it('does not touch an edit to a bet already live', async () => {
			const bet = buildObject({
				workspaceId: wsId,
				type: 'bet',
				status: 'live',
				metadata: { success_event: 'more people sign up' },
			})
			const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[bet], [buildWorkspaceMember()], [bet]]
			mockResults.update = [{ ...bet, title: 'New title' }]
			mockResults.insert = [{}]

			const res = await app.request(
				jsonRequest('PATCH', `/api/objects/${bet.id}`, { title: 'New title' }),
			)

			expect(res.status).toBe(200)
		})

		it('refuses a bulk move with prose and accepts a patch that fixes the field and moves the bet', async () => {
			const stuck = buildObject({
				workspaceId: wsId,
				type: 'bet',
				status: 'define',
				metadata: { success_event: 'prose' },
			})
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[stuck], [buildRulesWorkspace()]]
			mockResults.update = [{ ...stuck, status: 'active' }]
			mockResults.insert = [{}]

			const refused = await app.request(
				jsonRequest(
					'POST',
					'/api/objects/bulk-update',
					{ ids: [stuck.id], patch: { status: 'active' } },
					{ 'x-workspace-id': wsId },
				),
			)
			expect((await refused.json()).results[0]).toMatchObject({ ok: false })
			expect(calls.updates).toHaveLength(0)

			mockResults.selectQueue = [[stuck], [buildRulesWorkspace()]]
			const fixed = await app.request(
				jsonRequest(
					'POST',
					'/api/objects/bulk-update',
					{ ids: [stuck.id], patch: { status: 'active', metadata: { success_event: valid } } },
					{ 'x-workspace-id': wsId },
				),
			)
			expect((await fixed.json()).results[0]).toMatchObject({ ok: true })
			expect(calls.updates).toHaveLength(1)
		})
	})

	describe('POST /api/objects/bulk-update', () => {
		it('refuses the move to validated for the row without a summary and still updates the others', async () => {
			const bad = buildObject({
				workspaceId: wsId,
				type: 'knowledge',
				status: 'draft',
				metadata: {},
			})
			const fine = buildObject({
				workspaceId: wsId,
				type: 'knowledge',
				status: 'draft',
				metadata: { summary: 'Two sentences.' },
			})
			const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
			mockResults.selectQueue = [[bad, fine], [buildRulesWorkspace()]]
			mockResults.update = [{ ...fine }]
			mockResults.insert = [{}]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/objects/bulk-update',
					{ ids: [bad.id, fine.id], patch: { status: 'validated' } },
					{ 'x-workspace-id': wsId },
				),
			)

			const { results } = await res.json()
			const byId = new Map(results.map((r: { id: string }) => [r.id, r]))
			expect(byId.get(bad.id)).toMatchObject({ ok: false })
			expect((byId.get(bad.id) as { error: string }).error).toContain(
				'summary is required to validate',
			)
			expect(byId.get(fine.id)).toMatchObject({ ok: true })
			expect(calls.updates).toHaveLength(1)
		})
	})
})
