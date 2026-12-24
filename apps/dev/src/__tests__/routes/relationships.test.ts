import { vi } from 'vitest'
import {
	buildCreateRelationshipBody,
	buildObject,
	buildRelationship,
	buildWorkspaceMember,
} from '../factories'
import { jsonDelete, jsonGet, jsonRequest } from '../helpers'
import { createTestApp } from '../setup'

const { capturePosthogEventMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: capturePosthogEventMock,
}))

const { default: relationshipsRoutes } = await import('../../routes/relationships')

const wsId = '00000000-0000-0000-0000-000000000001'

// POST /api/relationships first asks which endpoint ids live in the caller's
// workspace: one select on objects, one on files (queued in that order). Ids
// found in objects need no further lookups. The third select reads the workspace's type rules
// (an empty row: no rules). Returns three queue entries; spread them.
function endpointsInWorkspace(...ids: string[]) {
	return [ids.map((id) => ({ id })), [], []]
}

describe('Relationships Routes', () => {
	describe('POST /api/relationships', () => {
		it('creates a relationship and returns 201', async () => {
			const rel = buildRelationship()
			const createBody = buildCreateRelationshipBody()
			const { app, mockResults } = createTestApp(relationshipsRoutes, '/api/relationships')
			mockResults.selectQueue = [
				...endpointsInWorkspace(createBody.source_id, createBody.target_id),
			]
			mockResults.insert = [rel]

			const res = await app.request(
				jsonRequest('POST', '/api/relationships', createBody, {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.id).toBe(rel.id)
			expect(body.type).toBe('informs')
		})

		it('resolves canonical types server-side, ignoring caller-supplied labels', async () => {
			const rel = buildRelationship()
			// After the workspace lookup the files query returns [] by default,
			// so both endpoints resolve to 'object'
			const { app, mockResults, calls } = createTestApp(relationshipsRoutes, '/api/relationships')
			mockResults.selectQueue = [
				...endpointsInWorkspace(
					'00000000-0000-0000-0000-000000000001',
					'00000000-0000-0000-0000-000000000002',
				),
			]
			mockResults.insert = [rel]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/relationships',
					{
						source_type: 'insight',
						source_id: '00000000-0000-0000-0000-000000000001',
						target_type: 'bet',
						target_id: '00000000-0000-0000-0000-000000000002',
						type: 'informs',
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)

			// Verify the values passed to the insert are the canonical types,
			// not the caller-supplied 'insight'/'bet'
			const insertValues = calls.inserts[0] as Record<string, unknown>
			expect(insertValues.sourceType).toBe('object')
			expect(insertValues.targetType).toBe('object')
		})

		it('returns 201 with the existing row on a duplicate insert and does not re-fire events', async () => {
			const rel = buildRelationship({ type: 'derived_from' })
			const { app, mockResults, calls } = createTestApp(relationshipsRoutes, '/api/relationships')
			// ON CONFLICT DO NOTHING → insert returns []; the follow-up SELECT
			// then finds the existing row so the route returns 201 without
			// firing the audit event or the ship-metric emit.
			mockResults.insert = []
			const createBody = buildCreateRelationshipBody()
			mockResults.selectQueue = [
				...endpointsInWorkspace(createBody.source_id, createBody.target_id),
				[], // files lookup for source_type/target_type resolution
				[rel],
			]
			capturePosthogEventMock.mockClear()

			const res = await app.request(
				jsonRequest('POST', '/api/relationships', createBody, {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.id).toBe(rel.id)
			// The route only calls db.insert(relationships) — no `events` insert,
			// because that only fires when a fresh row comes back from the ON CONFLICT.
			expect(calls.inserts).toHaveLength(1)
			expect(capturePosthogEventMock).not.toHaveBeenCalled()
		})

		describe('type link rules', () => {
			const rules = { task: { allowed_link_types: ['bet', 'insight'] } }
			const workspaceWithRules = { settings: { type_rules: rules } }

			it('refuses a link to a type the source type may not link to and names the allowed types', async () => {
				const createBody = buildCreateRelationshipBody({ type: 'relates_to' })
				const { app, mockResults, calls } = createTestApp(relationshipsRoutes, '/api/relationships')
				mockResults.selectQueue = [
					[{ id: createBody.source_id }, { id: createBody.target_id }],
					[],
					[workspaceWithRules],
					[
						{ id: createBody.source_id, type: 'task' },
						{ id: createBody.target_id, type: 'company' },
					],
				]
				mockResults.insert = [buildRelationship()]

				const res = await app.request(
					jsonRequest('POST', '/api/relationships', createBody, { 'x-workspace-id': wsId }),
				)

				expect(res.status).toBe(400)
				const body = await res.json()
				expect(body.error.message).toBe(
					'link from task to company not allowed, allowed: bet, insight',
				)
				expect(calls.inserts).toHaveLength(0)
				expect(capturePosthogEventMock).toHaveBeenCalledWith(
					'type_rule_refused',
					expect.any(String),
					expect.objectContaining({ object_type: 'task', rule: 'link_pair' }),
				)
			})

			it('allows a link to a type on the list', async () => {
				const rel = buildRelationship()
				const createBody = buildCreateRelationshipBody({ type: 'relates_to' })
				const { app, mockResults } = createTestApp(relationshipsRoutes, '/api/relationships')
				mockResults.selectQueue = [
					[{ id: createBody.source_id }, { id: createBody.target_id }],
					[],
					[workspaceWithRules],
					[
						{ id: createBody.source_id, type: 'task' },
						{ id: createBody.target_id, type: 'bet' },
					],
				]
				mockResults.insert = [rel]

				const res = await app.request(
					jsonRequest('POST', '/api/relationships', createBody, { 'x-workspace-id': wsId }),
				)

				expect(res.status).toBe(201)
			})

			it('does not hold a system link to the list', async () => {
				const rel = buildRelationship()
				const createBody = buildCreateRelationshipBody({ type: 'in_loop' })
				const { app, mockResults } = createTestApp(relationshipsRoutes, '/api/relationships')
				mockResults.selectQueue = [
					[{ id: createBody.source_id }, { id: createBody.target_id }],
					[],
					[workspaceWithRules],
					[
						{ id: createBody.source_id, type: 'task' },
						{ id: createBody.target_id, type: 'company' },
					],
				]
				mockResults.insert = [rel]

				const res = await app.request(
					jsonRequest('POST', '/api/relationships', createBody, { 'x-workspace-id': wsId }),
				)

				expect(res.status).toBe(201)
			})
		})

		it('returns 404 and writes nothing when the target is not in the workspace', async () => {
			const createBody = buildCreateRelationshipBody()
			const { app, mockResults, calls } = createTestApp(relationshipsRoutes, '/api/relationships')
			// Only the source is found; the target lives in another workspace (or nowhere).
			mockResults.selectQueue = [...endpointsInWorkspace(createBody.source_id)]
			mockResults.insert = [buildRelationship()]

			const res = await app.request(
				jsonRequest('POST', '/api/relationships', createBody, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(404)
			expect(calls.inserts).toHaveLength(0)
		})

		it('returns 404 and writes nothing when the source is not in the workspace', async () => {
			const createBody = buildCreateRelationshipBody()
			const { app, mockResults, calls } = createTestApp(relationshipsRoutes, '/api/relationships')
			mockResults.selectQueue = [...endpointsInWorkspace(createBody.target_id)]
			mockResults.insert = [buildRelationship()]

			const res = await app.request(
				jsonRequest('POST', '/api/relationships', createBody, { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(404)
			expect(calls.inserts).toHaveLength(0)
		})

		it('auto-emits workspace_knowledge_referenced when a fresh derived_from targets a knowledge object', async () => {
			const source = buildObject({ type: 'bet' })
			const target = buildObject({
				type: 'knowledge',
				metadata: { tags: ['topic:company_profile', 'topic:market'] },
			})
			const rel = buildRelationship({
				sourceId: source.id,
				targetId: target.id,
				type: 'derived_from',
			})
			const { app, mockResults, calls } = createTestApp(relationshipsRoutes, '/api/relationships')
			// Select order inside the handler:
			//   1) objects + files lookup that scopes both endpoints to the workspace
			//   2) files lookup for source_type/target_type resolution → []
			//   3) hook's `objects` lookup on the target → knowledge row
			mockResults.selectQueue = [
				...endpointsInWorkspace(source.id, target.id),
				[],
				[{ type: target.type, metadata: target.metadata }],
			]
			mockResults.insert = [rel]
			capturePosthogEventMock.mockClear()

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/relationships',
					{
						source_type: 'object',
						source_id: source.id,
						target_type: 'object',
						target_id: target.id,
						type: 'derived_from',
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			// One insert on `relationships`, one on `events` (audit created), one on
			// `events` (workspace_knowledge_referenced audit row). No emit for
			// other relationship types keeps this bounded.
			expect(calls.inserts).toHaveLength(3)
			const shipMetric = calls.inserts.find(
				(v) => (v as Record<string, unknown>).action === 'workspace_knowledge_referenced',
			) as Record<string, unknown>
			expect(shipMetric).toMatchObject({
				workspaceId: wsId,
				entityType: 'object',
				entityId: target.id,
				data: {
					consumer_context_id: source.id,
					source_topics: ['topic:company_profile', 'topic:market'],
				},
			})
			expect(capturePosthogEventMock).toHaveBeenCalledWith(
				'workspace_knowledge_referenced',
				wsId,
				expect.objectContaining({
					entity_id: target.id,
					consumer_context_id: source.id,
					source_topics: 'topic:company_profile,topic:market',
					source_topic_count: 2,
				}),
			)
		})

		it('does not auto-emit for non-derived_from edge types', async () => {
			const rel = buildRelationship({ type: 'informs' })
			const { app, mockResults, calls } = createTestApp(relationshipsRoutes, '/api/relationships')
			mockResults.selectQueue = [...endpointsInWorkspace(rel.sourceId, rel.targetId)]
			mockResults.insert = [rel]
			capturePosthogEventMock.mockClear()

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/relationships',
					{
						source_type: 'object',
						source_id: rel.sourceId,
						target_type: 'object',
						target_id: rel.targetId,
						type: 'informs',
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			// relationships insert + audit events insert = 2. No ship-metric row.
			expect(calls.inserts).toHaveLength(2)
			expect(
				calls.inserts.every(
					(v) => (v as Record<string, unknown>).action !== 'workspace_knowledge_referenced',
				),
			).toBe(true)
			// The `workspace_knowledge_referenced` PostHog capture must not fire on
			// a non-`derived_from` edge; the S2 writer hook (bet 34706e2f) adds a
			// separate `relationship_created` capture on every relationships write,
			// which does fire here — the two events serve different purposes and are
			// asserted independently.
			expect(
				capturePosthogEventMock.mock.calls.some(
					(args) => args[0] === 'workspace_knowledge_referenced',
				),
			).toBe(false)
			expect(
				capturePosthogEventMock.mock.calls.some((args) => args[0] === 'relationship_created'),
			).toBe(true)
		})
	})

	describe('GET /api/relationships', () => {
		it('returns 200 with list of relationships', async () => {
			const r1 = buildRelationship()
			const r2 = buildRelationship({ type: 'breaks_into' })
			const { app, mockResults } = createTestApp(relationshipsRoutes, '/api/relationships')
			mockResults.select = [r1, r2]

			const res = await app.request(jsonGet('/api/relationships', { 'X-Workspace-Id': wsId }))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body).toHaveLength(2)
		})

		it('returns 400 when the X-Workspace-Id header is missing', async () => {
			const { app, mockResults } = createTestApp(relationshipsRoutes, '/api/relationships')
			mockResults.select = [buildRelationship()]

			const res = await app.request(jsonGet('/api/relationships'))

			expect(res.status).toBe(400)
		})

		it('returns 404 and no edges when the caller is not a member of the workspace', async () => {
			const { app, mockResults } = createTestApp(relationshipsRoutes, '/api/relationships')
			mockResults.selectQueue = [[]] // isWorkspaceMember: no row
			mockResults.select = [buildRelationship()]

			const res = await app.request(jsonGet('/api/relationships', { 'X-Workspace-Id': wsId }))

			expect(res.status).toBe(404)
			const body = await res.json()
			expect(body).not.toBeInstanceOf(Array)
		})
	})

	describe('POST /api/relationships/:id/confirm', () => {
		it('clears the pending flag on a duplicates link', async () => {
			const sourceObj = buildObject()
			const rel = buildRelationship({
				sourceId: sourceObj.id,
				type: 'duplicates',
				metadata: { pending: true },
			})
			const { app, mockResults, calls } = createTestApp(relationshipsRoutes, '/api/relationships')
			mockResults.selectQueue = [[rel], [sourceObj], [buildWorkspaceMember()]]
			mockResults.update = [{ ...rel, metadata: null }]
			mockResults.insert = [{}] // event

			const res = await app.request(
				jsonRequest('POST', `/api/relationships/${rel.id}/confirm`, undefined, {
					'X-Workspace-Id': wsId,
				}),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.type).toBe('duplicates')
			expect(body.metadata).toBeNull()
			expect(calls.updates?.[0]).toMatchObject({ metadata: null })
		})

		it('keeps other metadata keys when clearing the flag', async () => {
			const sourceObj = buildObject()
			const rel = buildRelationship({
				sourceId: sourceObj.id,
				type: 'duplicates',
				metadata: { pending: true, note: 'same post' },
			})
			const { app, mockResults, calls } = createTestApp(relationshipsRoutes, '/api/relationships')
			mockResults.selectQueue = [[rel], [sourceObj], [buildWorkspaceMember()]]
			mockResults.update = [{ ...rel, metadata: { note: 'same post' } }]
			mockResults.insert = [{}]

			const res = await app.request(
				jsonRequest('POST', `/api/relationships/${rel.id}/confirm`, undefined, {
					'X-Workspace-Id': wsId,
				}),
			)

			expect(res.status).toBe(200)
			expect(calls.updates?.[0]).toMatchObject({ metadata: { note: 'same post' } })
		})

		it('returns an already confirmed link without writing', async () => {
			const sourceObj = buildObject()
			const rel = buildRelationship({ sourceId: sourceObj.id, type: 'duplicates', metadata: null })
			const { app, mockResults, calls } = createTestApp(relationshipsRoutes, '/api/relationships')
			mockResults.selectQueue = [[rel], [sourceObj], [buildWorkspaceMember()]]

			const res = await app.request(
				jsonRequest('POST', `/api/relationships/${rel.id}/confirm`, undefined, {
					'X-Workspace-Id': wsId,
				}),
			)

			expect(res.status).toBe(200)
			expect(calls.updates ?? []).toHaveLength(0)
		})

		it('answers 404 for a closed link', async () => {
			const sourceObj = buildObject()
			const rel = buildRelationship({
				sourceId: sourceObj.id,
				type: 'duplicates',
				metadata: { pending: true },
				endedAt: new Date(),
			})
			const { app, mockResults, calls } = createTestApp(relationshipsRoutes, '/api/relationships')
			mockResults.selectQueue = [[rel], [sourceObj], [buildWorkspaceMember()]]

			const res = await app.request(
				jsonRequest('POST', `/api/relationships/${rel.id}/confirm`, undefined, {
					'X-Workspace-Id': wsId,
				}),
			)

			expect(res.status).toBe(404)
			expect(calls.updates ?? []).toHaveLength(0)
		})

		it('refuses a link that is not a duplicates link', async () => {
			const sourceObj = buildObject()
			const rel = buildRelationship({ sourceId: sourceObj.id, type: 'informs' })
			const { app, mockResults } = createTestApp(relationshipsRoutes, '/api/relationships')
			mockResults.selectQueue = [[rel], [sourceObj], [buildWorkspaceMember()]]

			const res = await app.request(
				jsonRequest('POST', `/api/relationships/${rel.id}/confirm`, undefined, {
					'X-Workspace-Id': wsId,
				}),
			)

			expect(res.status).toBe(400)
		})

		it('returns 404 when the link does not exist', async () => {
			const { app, mockResults } = createTestApp(relationshipsRoutes, '/api/relationships')
			mockResults.selectQueue = [[]]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/relationships/00000000-0000-0000-0000-0000000000aa/confirm',
					undefined,
					{ 'X-Workspace-Id': wsId },
				),
			)

			expect(res.status).toBe(404)
		})
	})

	describe('DELETE /api/relationships/:id', () => {
		it('returns 200 when deleted', async () => {
			const sourceObj = buildObject()
			const rel = buildRelationship({ sourceId: sourceObj.id })
			const { app, mockResults } = createTestApp(relationshipsRoutes, '/api/relationships')
			// Selects, in order: relationship lookup, then a parallel object +
			// file workspace lookup for the source endpoint (Slice 1 fix — the
			// endpoint may live in either table), then the membership check.
			mockResults.selectQueue = [
				[rel],
				[sourceObj],
				[], // files lookup returns nothing when source is an object
				[buildWorkspaceMember()],
			]
			mockResults.insert = [{}] // event

			const res = await app.request(
				jsonDelete(`/api/relationships/${rel.id}`, {
					'X-Workspace-Id': wsId,
				}),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body.deleted).toBe(true)
		})

		it('returns 200 when deleting a file-endpoint edge', async () => {
			// Before Slice 1 this path 404s: the workspace check only hit
			// `objects`, so a source that lived in `files` fell through. The
			// fix parallel-queries both tables and takes the first hit.
			const rel = buildRelationship({ sourceId: '00000000-0000-0000-0000-000000fileid1' })
			const { app, mockResults } = createTestApp(relationshipsRoutes, '/api/relationships')
			mockResults.selectQueue = [
				[rel],
				[], // objects lookup misses
				[{ workspaceId: wsId }], // files lookup hits
				[buildWorkspaceMember()],
			]
			mockResults.insert = [{}] // event

			const res = await app.request(
				jsonDelete(`/api/relationships/${rel.id}`, {
					'X-Workspace-Id': wsId,
				}),
			)

			expect(res.status).toBe(200)
		})

		it('returns 404 when relationship not found', async () => {
			const { app } = createTestApp(relationshipsRoutes, '/api/relationships')

			const res = await app.request(
				jsonDelete('/api/relationships/00000000-0000-0000-0000-000000000099'),
			)

			expect(res.status).toBe(404)
		})
	})
})
