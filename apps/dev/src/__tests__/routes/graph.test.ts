import { buildCreateGraphBody, buildObject, buildRelationship, buildWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { createTestApp } from '../setup'

const { default: graphRoutes } = await import('../../routes/graph')

const wsId = '00000000-0000-0000-0000-000000000001'

describe('Graph Routes', () => {
	describe('POST /api/graph', () => {
		it('creates nodes and edges and returns 201', async () => {
			const ws = buildWorkspace({ id: wsId })
			const obj1 = buildObject({ workspaceId: wsId, type: 'bet' })
			const obj2 = buildObject({ workspaceId: wsId, type: 'task' })
			const rel = buildRelationship({
				sourceId: obj1.id,
				targetId: obj2.id,
				type: 'breaks_into',
			})

			const { app, mockResults } = createTestApp(graphRoutes, '/api/graph')

			// select: workspace lookup
			mockResults.selectQueue = [[ws]]
			// insert queue (in order):
			//   node1 returning, node1 event, node2 returning, node2 event,
			//   edge returning, edge event,
			//   autoSubscribe for node1, autoSubscribe for node2
			mockResults.insertQueue = [[obj1], [{}], [obj2], [{}], [rel], [{}], [], []]

			const res = await app.request(
				jsonRequest('POST', '/api/graph', buildCreateGraphBody(), {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.nodes).toHaveLength(2)
			expect(body.edges).toHaveLength(1)
		})

		it('auto-subscribes the creator to every created node', async () => {
			const ws = buildWorkspace({ id: wsId })
			const obj1 = buildObject({ workspaceId: wsId, type: 'bet' })
			const obj2 = buildObject({ workspaceId: wsId, type: 'task' })
			const rel = buildRelationship({
				sourceId: obj1.id,
				targetId: obj2.id,
				type: 'breaks_into',
			})

			const { app, mockResults, calls } = createTestApp(graphRoutes, '/api/graph')
			mockResults.selectQueue = [[ws]]
			mockResults.insertQueue = [[obj1], [{}], [obj2], [{}], [rel], [{}], [], []]

			const res = await app.request(
				jsonRequest('POST', '/api/graph', buildCreateGraphBody(), {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(201)

			const subscriptionInserts = calls.inserts.filter(
				(v): v is { source?: string; entityId?: string; actorId?: string } =>
					typeof v === 'object' && v !== null && 'source' in v,
			)
			expect(subscriptionInserts).toHaveLength(2)
			for (const sub of subscriptionInserts) {
				expect(sub.source).toBe('author')
				expect(sub.actorId).toBe('test-actor-id')
			}
			expect(subscriptionInserts.map((s) => s.entityId).sort()).toEqual([obj1.id, obj2.id].sort())
		})

		it('returns 404 when workspace not found', async () => {
			const { app, mockResults } = createTestApp(graphRoutes, '/api/graph')
			mockResults.selectQueue = [[]]

			const res = await app.request(
				jsonRequest('POST', '/api/graph', buildCreateGraphBody(), {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(404)
			const body = await res.json()
			expect(body.error.message).toContain('Workspace not found')
		})

		it('returns 400 for duplicate $id values', async () => {
			const ws = buildWorkspace({ id: wsId })
			const { app, mockResults } = createTestApp(graphRoutes, '/api/graph')
			mockResults.selectQueue = [[ws]]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/graph',
					{
						nodes: [
							{ $id: 'dup', type: 'task', title: 'A', status: 'todo' },
							{ $id: 'dup', type: 'task', title: 'B', status: 'todo' },
						],
						edges: [],
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toContain('Duplicate $id')
		})

		it('answers each node with its similar_items list', async () => {
			const ws = buildWorkspace({ id: wsId })
			const obj = buildObject({ workspaceId: wsId, type: 'task' })
			const close = [{ id: '00000000-0000-0000-0000-0000000000aa', title: 'Close', status: 'todo' }]
			const { app, mockResults } = createTestApp(graphRoutes, '/api/graph')
			// workspace lookup, then the similar-item lookup for the one node
			mockResults.selectQueue = [[ws], close]
			// node returning, node event, autoSubscribe
			mockResults.insertQueue = [[obj], [{}], []]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/graph',
					{ nodes: [{ $id: 'a', type: 'task', title: 'Close item', status: 'todo' }], edges: [] },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.nodes[0].$id).toBe('a')
			expect(body.nodes[0].similar_items).toEqual(close)
		})

		it('refuses a possible_duplicate_of of another type before writing anything', async () => {
			const ws = buildWorkspace({ id: wsId })
			const { app, mockResults, calls } = createTestApp(graphRoutes, '/api/graph')
			mockResults.selectQueue = [[ws], [{ type: 'insight' }]]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/graph',
					{
						nodes: [
							{
								$id: 'a',
								type: 'task',
								title: 'A',
								status: 'todo',
								possible_duplicate_of: '00000000-0000-0000-0000-0000000000bb',
							},
						],
						edges: [],
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
			expect(calls.inserts).toHaveLength(0)
		})

		it('returns 400 for invalid edge source reference', async () => {
			const ws = buildWorkspace({ id: wsId })
			const { app, mockResults } = createTestApp(graphRoutes, '/api/graph')
			mockResults.selectQueue = [[ws]]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/graph',
					{
						nodes: [{ $id: 'task-1', type: 'task', title: 'A', status: 'todo' }],
						edges: [{ source: 'nonexistent', target: 'task-1', type: 'breaks_into' }],
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toContain('not a valid $id or UUID')
		})

		it('returns 404 and creates nothing when an edge endpoint is not in the workspace', async () => {
			const ws = buildWorkspace({ id: wsId })
			const { app, mockResults, calls } = createTestApp(graphRoutes, '/api/graph')
			// workspace lookup, then the endpoint lookups (objects, files, and the
			// remaining kinds) all come back empty for the foreign id.
			mockResults.selectQueue = [[ws]]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/graph',
					{
						nodes: [{ $id: 'task-1', type: 'task', title: 'A', status: 'todo' }],
						edges: [
							{
								source: 'task-1',
								target: '00000000-0000-0000-0000-0000000000aa',
								type: 'relates_to',
							},
						],
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(404)
			expect(calls.inserts).toHaveLength(0)
		})

		it('returns generic 500 on transaction failure (does not leak internal details)', async () => {
			const ws = buildWorkspace({ id: wsId })
			const { app, mockResults } = createTestApp(graphRoutes, '/api/graph')
			mockResults.selectQueue = [[ws]]
			// Make insert throw to simulate transaction failure
			mockResults.insert = []
			mockResults.insertQueue = [[]] // empty returning → throws "Failed to create node"

			const res = await app.request(
				jsonRequest('POST', '/api/graph', buildCreateGraphBody(), {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(500)
			const body = await res.json()
			expect(body.error.message).toBe('Failed to create graph')
			expect(body.error.code).toBe('INTERNAL_ERROR')
		})

		it('returns 400 for invalid object type', async () => {
			const ws = buildWorkspace({ id: wsId })
			const { app, mockResults } = createTestApp(graphRoutes, '/api/graph')
			mockResults.selectQueue = [[ws]]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/graph',
					{
						nodes: [{ $id: 'bad-1', type: 'nonexistent', title: 'A', status: 'new' }],
						edges: [],
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toContain('Invalid object type')
		})

		it('returns 400 for invalid status against workspace settings', async () => {
			const ws = buildWorkspace({ id: wsId })
			const { app, mockResults } = createTestApp(graphRoutes, '/api/graph')
			mockResults.selectQueue = [[ws]]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/graph',
					{
						nodes: [{ $id: 'task-1', type: 'task', title: 'A', status: 'invalid_status' }],
						edges: [],
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toContain('Invalid status')
		})

		it('returns 400 when a non-bet node omits status', async () => {
			const ws = buildWorkspace({ id: wsId })
			const { app, mockResults } = createTestApp(graphRoutes, '/api/graph')
			mockResults.selectQueue = [[ws]]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/graph',
					{
						nodes: [{ $id: 'task-1', type: 'task', title: 'A' }],
						edges: [],
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toContain("Missing status for type 'task'")
		})

		it("creates a bet at 'opportunity' when no status is supplied", async () => {
			const ws = buildWorkspace({ id: wsId })
			const created = buildObject({ workspaceId: wsId, type: 'bet', status: 'opportunity' })
			const { app, mockResults, calls } = createTestApp(graphRoutes, '/api/graph')
			mockResults.selectQueue = [[ws]]
			// insert: node returning, node event, autoSubscribe
			mockResults.insertQueue = [[created], [{}], []]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/graph',
					{
						nodes: [{ $id: 'bet-1', type: 'bet', title: 'A' }],
						edges: [],
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			const objectInserts = calls.inserts.filter(
				(v): v is { type?: string; status?: string } =>
					typeof v === 'object' && v !== null && 'type' in v && 'status' in v,
			)
			const betInsert = objectInserts.find((i) => i.type === 'bet')
			expect(betInsert?.status).toBe('opportunity')
		})

		it("overrides any caller-supplied non-signal status to 'opportunity' on a bet", async () => {
			const ws = buildWorkspace({ id: wsId })
			const created = buildObject({ workspaceId: wsId, type: 'bet', status: 'opportunity' })
			const { app, mockResults, calls } = createTestApp(graphRoutes, '/api/graph')
			mockResults.selectQueue = [[ws]]
			mockResults.insertQueue = [[created], [{}], []]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/graph',
					{
						nodes: [{ $id: 'bet-1', type: 'bet', title: 'A', status: 'active' }],
						edges: [],
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			const objectInserts = calls.inserts.filter(
				(v): v is { type?: string; status?: string } =>
					typeof v === 'object' && v !== null && 'type' in v && 'status' in v,
			)
			const betInsert = objectInserts.find((i) => i.type === 'bet')
			expect(betInsert?.status).toBe('opportunity')
		})
	})
})
