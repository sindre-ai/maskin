import { randomUUID } from 'node:crypto'
import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import type { PgNotifyBridge } from '@maskin/realtime'
import { clearSessionFrameCaches } from '../../lib/session-frame-cache'
import type { SessionManager } from '../../services/session-manager'
import { buildEvent, buildSession } from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
import {
	createMockSessionManager,
	createSessionTestApp,
	createTestApp,
	createTestContext,
} from '../setup'

// Mirroring a comment into the object's chat runs its own queries, which would consume the
// positional mock-DB results these tests queue for the route itself. It has its own integration
// coverage (conversation-subjects.test.ts).
vi.mock('../../services/object-chat-sync', () => ({
	mirrorCommentIntoChat: vi.fn().mockResolvedValue(undefined),
}))

const { default: eventsRoutes } = await import('../../routes/events')

const wsId = '00000000-0000-0000-0000-000000000001'

describe('Events Routes', () => {
	describe('GET /api/events/history', () => {
		it('returns 200 with list of events', async () => {
			const e1 = buildEvent({ workspaceId: wsId })
			const e2 = buildEvent({ workspaceId: wsId })
			const { app, mockResults } = createTestApp(eventsRoutes, '/api/events')
			mockResults.select = [e1, e2]

			const res = await app.request(jsonGet('/api/events/history', { 'x-workspace-id': wsId }))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body).toHaveLength(2)
		})

		it('returns 200 with empty list when no events', async () => {
			const { app } = createTestApp(eventsRoutes, '/api/events')

			const res = await app.request(jsonGet('/api/events/history', { 'x-workspace-id': wsId }))

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body).toHaveLength(0)
		})

		it('accepts filter query parameters', async () => {
			const e1 = buildEvent({ workspaceId: wsId, entityType: 'task', action: 'created' })
			const { app, mockResults } = createTestApp(eventsRoutes, '/api/events')
			mockResults.select = [e1]

			const res = await app.request(
				jsonGet('/api/events/history?entity_type=task&action=created&limit=10', {
					'x-workspace-id': wsId,
				}),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(Array.isArray(body)).toBe(true)
		})

		it('accepts id filter to fetch a specific event', async () => {
			const e1 = buildEvent({ workspaceId: wsId, id: 77800 })
			const { app, mockResults } = createTestApp(eventsRoutes, '/api/events')
			mockResults.select = [e1]

			const res = await app.request(
				jsonGet('/api/events/history?id=77800', { 'x-workspace-id': wsId }),
			)

			expect(res.status).toBe(200)
			const body = await res.json()
			expect(body).toHaveLength(1)
			expect(body[0].id).toBe(77800)
		})
	})

	describe('GET /api/events (SSE stream)', () => {
		it('returns 400 when X-Workspace-Id header is missing', async () => {
			const { app } = createTestApp(eventsRoutes, '/api/events')

			const res = await app.request(jsonGet('/api/events'))

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toContain('X-Workspace-Id header required')
		})

		it('returns 200 with text/event-stream content-type', async () => {
			const { app } = createTestApp(eventsRoutes, '/api/events')

			const controller = new AbortController()
			const req = new Request('http://localhost/api/events', {
				method: 'GET',
				headers: { 'X-Workspace-Id': wsId },
				signal: controller.signal,
			})

			const res = await app.request(req)

			expect(res.status).toBe(200)
			expect(res.headers.get('content-type')).toContain('text/event-stream')
			controller.abort()
		})

		// Smoke test: verifies the SSE endpoint accepts Last-Event-ID without error.
		// Cannot assert replayed content because the stream stays open (active connection).
		it('accepts Last-Event-ID header and returns SSE stream', async () => {
			const e1 = buildEvent({ workspaceId: wsId, id: 5, action: 'created' })
			const e2 = buildEvent({ workspaceId: wsId, id: 6, action: 'updated' })
			const { app, mockResults } = createTestApp(eventsRoutes, '/api/events')
			mockResults.select = [e1, e2]

			const controller = new AbortController()
			const req = new Request('http://localhost/api/events', {
				method: 'GET',
				headers: {
					'X-Workspace-Id': wsId,
					'Last-Event-ID': '4',
				},
				signal: controller.signal,
			})

			const res = await app.request(req)

			expect(res.status).toBe(200)
			expect(res.headers.get('content-type')).toContain('text/event-stream')
			controller.abort()
		})
	})

	describe('GET /api/events (session.state_changed emission)', () => {
		const sessionId = randomUUID()
		const conversationId = randomUUID()
		const participantId = randomUUID()
		const outsiderId = randomUUID()

		// The session and participant lookups are cached across connections; each test queues its own.
		beforeEach(() => clearSessionFrameCaches())

		type SseTestEnv = {
			Variables: {
				db: Database
				actorId: string
				actorType: string
				workspaceRole?: string
				notifyBridge: PgNotifyBridge
				sessionManager: SessionManager
			}
		}

		// The shared createTestApp injects notifyBridge as a bare {}, so the
		// route's bridge.on('event', handler) throws once the replay loop has
		// finished and the stream errors out before its frames can be read. This
		// local app injects a no-op bridge so the replay path runs to completion
		// (writeFrame -> loadSessionStateChangeFrame) and the stream stays open.
		//
		// The role is set the way authMiddleware does, so the session read gate does
		// not spend a queued DB result looking it up. `bridgeOn` lets a test fire the
		// live handler the route registers.
		function createSseTestApp(actorId: string, workspaceRole = 'member') {
			const app = new OpenAPIHono<SseTestEnv>()
			const { db, mockResults } = createTestContext()
			const bridgeOn = vi.fn()
			app.use('*', async (c, next) => {
				c.set('db', db)
				c.set('actorId', actorId)
				c.set('actorType', 'human')
				c.set('workspaceRole', workspaceRole)
				c.set('notifyBridge', {
					on: bridgeOn,
					off: vi.fn(),
					emit: vi.fn(),
				} as unknown as PgNotifyBridge)
				c.set('sessionManager', createMockSessionManager())
				await next()
			})
			app.route('/api/events', eventsRoutes)
			return { app, mockResults, bridgeOn }
		}

		// The SSE route holds the connection open with a 15s heartbeat, so
		// await res.text() never resolves. Read chunks until the stream goes quiet
		// for idleMs, then cancel. Draining to idle (rather than stopping at the
		// first frame) is what makes the negative assertion sound: it proves no
		// session.state_changed frame arrived after the generic one.
		async function readSseUntilIdle(
			body: ReadableStream<Uint8Array>,
			idleMs = 750,
		): Promise<string> {
			const reader = body.getReader()
			const decoder = new TextDecoder()
			let text = ''
			try {
				for (;;) {
					let timer: ReturnType<typeof setTimeout> | undefined
					const idle = new Promise<null>((resolve) => {
						timer = setTimeout(() => resolve(null), idleMs)
					})
					const chunk = await Promise.race([reader.read(), idle])
					if (timer) clearTimeout(timer)
					if (chunk === null || chunk.done) break
					text += decoder.decode(chunk.value, { stream: true })
				}
			} finally {
				await reader.cancel().catch(() => {})
			}
			return text
		}

		function buildSessionEvent() {
			return buildEvent({
				workspaceId: wsId,
				id: 5,
				action: 'updated',
				entityType: 'session',
				entityId: sessionId,
			})
		}

		// A sub-session carries both spawnedByMessageId and conversationId, which
		// is what makes loadSessionStateChangeFrame consider it at all (neither is
		// on the buildSession default).
		function buildSubSessionRow() {
			return buildSession({
				id: sessionId,
				workspaceId: wsId,
				spawnedByMessageId: 4242,
				conversationId,
				status: 'running',
				currentActivity: 'Writing the report',
			})
		}

		it('emits a session.state_changed frame for a conversation participant', async () => {
			const { app, mockResults } = createSseTestApp(participantId)
			mockResults.selectQueue = [
				[buildSessionEvent()], // replay loop: events since Last-Event-ID
				[buildSubSessionRow()], // read gate: sessions row
				[{ type: 'human' }], // read gate: a person started it
				[{ conversationId }], // read gate: anchor message's conversation
				[{ conversationId }], // read gate: caller is in that conversation
				[buildSubSessionRow()], // loadSessionStateChangeFrame: sessions row
				[{ actorId: participantId }], // conversation participants
			]

			const res = await app.request(
				jsonGet('/api/events', { 'X-Workspace-Id': wsId, 'Last-Event-ID': '4' }),
			)
			const text = await readSseUntilIdle(res.body as ReadableStream<Uint8Array>)

			expect(res.status).toBe(200)
			expect(text).toContain('event: updated')
			expect(text).toContain('event: session.state_changed')
			expect(text).toContain(sessionId)
		})

		it('emits no session.state_changed frame for a reader who is not a participant', async () => {
			// An admin passes the read gate, so the generic frame lands, but the
			// delegation-strip frame is still limited to the conversation's participants.
			const { app, mockResults } = createSseTestApp(outsiderId, 'admin')
			mockResults.selectQueue = [
				[buildSessionEvent()],
				[buildSubSessionRow()], // read gate: sessions row
				[buildSubSessionRow()], // loadSessionStateChangeFrame: sessions row
				[], // isConversationParticipant: no row -> not entitled
			]

			const res = await app.request(
				jsonGet('/api/events', { 'X-Workspace-Id': wsId, 'Last-Event-ID': '4' }),
			)
			const text = await readSseUntilIdle(res.body as ReadableStream<Uint8Array>)

			expect(res.status).toBe(200)
			// The generic frame landing proves the emission path ran for this event,
			// so the absent frame is a gate decision, not a no-op.
			expect(text).toContain('event: updated')
			expect(text).toContain(sessionId)
			expect(text).not.toContain('session.state_changed')
		})

		// A session a person started, in a chat the caller is not part of.
		function buildPrivateSessionRow() {
			return buildSession({
				id: sessionId,
				workspaceId: wsId,
				createdBy: participantId,
				triggerId: null,
				conversationId: null,
				spawnedByMessageId: null,
			})
		}

		function buildSharedSessionRow() {
			return buildSession({
				id: sessionId,
				workspaceId: wsId,
				triggerId: randomUUID(),
				conversationId: null,
				spawnedByMessageId: null,
			})
		}

		async function fireLive(bridgeOn: ReturnType<typeof vi.fn>, entityType: string, id: string) {
			// The route registers its live handler once the stream has started.
			await vi.waitFor(() => expect(bridgeOn).toHaveBeenCalled())
			const handler = bridgeOn.mock.calls[0][1] as (event: unknown) => void
			handler({
				workspace_id: wsId,
				actor_id: randomUUID(),
				action: 'session_updated',
				entity_type: entityType,
				entity_id: id,
				event_id: '9',
			})
		}

		it('replays no frame for a session the caller cannot read', async () => {
			const { app, mockResults } = createSseTestApp(outsiderId)
			mockResults.selectQueue = [
				[buildSessionEvent()],
				[buildPrivateSessionRow()], // read gate: sessions row
				[{ type: 'human' }], // read gate: a person started it, no chat to join
			]

			const res = await app.request(
				jsonGet('/api/events', { 'X-Workspace-Id': wsId, 'Last-Event-ID': '4' }),
			)
			const text = await readSseUntilIdle(res.body as ReadableStream<Uint8Array>)

			expect(res.status).toBe(200)
			expect(text).not.toContain('event: updated')
			expect(text).not.toContain(sessionId)
		})

		it('replays the frame for a session the caller can read', async () => {
			const { app, mockResults } = createSseTestApp(outsiderId)
			mockResults.selectQueue = [
				[buildSessionEvent()],
				[buildSharedSessionRow()], // read gate: started by a trigger, open to every member
				[buildSharedSessionRow()], // loadSessionStateChangeFrame: not a sub-session, no strip
			]

			const res = await app.request(
				jsonGet('/api/events', { 'X-Workspace-Id': wsId, 'Last-Event-ID': '4' }),
			)
			const text = await readSseUntilIdle(res.body as ReadableStream<Uint8Array>)

			expect(text).toContain('event: updated')
			expect(text).toContain(sessionId)
		})

		it('sends no live frame for a session the caller cannot read', async () => {
			const { app, mockResults, bridgeOn } = createSseTestApp(outsiderId)
			mockResults.selectQueue = [[buildPrivateSessionRow()], [{ type: 'human' }]]

			const res = await app.request(jsonGet('/api/events', { 'X-Workspace-Id': wsId }))
			await fireLive(bridgeOn, 'session', sessionId)
			const text = await readSseUntilIdle(res.body as ReadableStream<Uint8Array>)

			expect(text).not.toContain('session_updated')
			expect(text).not.toContain(sessionId)
		})

		it('sends the live frame for a session the caller can read', async () => {
			const { app, mockResults, bridgeOn } = createSseTestApp(outsiderId)
			mockResults.selectQueue = [[buildSharedSessionRow()], [buildSharedSessionRow()]]

			const res = await app.request(jsonGet('/api/events', { 'X-Workspace-Id': wsId }))
			await fireLive(bridgeOn, 'session', sessionId)
			const text = await readSseUntilIdle(res.body as ReadableStream<Uint8Array>)

			expect(text).toContain('event: session_updated')
			expect(text).toContain(sessionId)
		})

		it('sends no frame for a session in another workspace', async () => {
			const { app, mockResults, bridgeOn } = createSseTestApp(outsiderId)
			mockResults.selectQueue = [[{ ...buildSharedSessionRow(), workspaceId: randomUUID() }]]

			const res = await app.request(jsonGet('/api/events', { 'X-Workspace-Id': wsId }))
			await fireLive(bridgeOn, 'session', sessionId)
			const text = await readSseUntilIdle(res.body as ReadableStream<Uint8Array>)

			expect(text).not.toContain(sessionId)
		})

		it('still sends live frames for events that are not about a session', async () => {
			const { app, bridgeOn } = createSseTestApp(outsiderId)
			const objectId = randomUUID()

			const res = await app.request(jsonGet('/api/events', { 'X-Workspace-Id': wsId }))
			await fireLive(bridgeOn, 'object', objectId)
			const text = await readSseUntilIdle(res.body as ReadableStream<Uint8Array>)

			expect(text).toContain(objectId)
		})
	})

	describe('POST /api/events (create comment)', () => {
		it('returns 201 when creating a comment', async () => {
			const objectId = randomUUID()
			const commentEvent = buildEvent({
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'Hello world' },
			})
			const { app, mockResults, sessionManager } = createSessionTestApp(eventsRoutes, '/api/events')
			// First select: object lookup, then transaction insert returns comment
			mockResults.selectQueue = [[{ workspaceId: wsId }]]
			mockResults.insert = [commentEvent]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: objectId, content: 'Hello world' },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.action).toBe('commented')
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('returns 404 when target object not found', async () => {
			const { app } = createSessionTestApp(eventsRoutes, '/api/events')

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: randomUUID(), content: 'Hello' },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(404)
		})

		it('returns 404 when object belongs to different workspace', async () => {
			const differentWsId = randomUUID()
			const { app, mockResults } = createSessionTestApp(eventsRoutes, '/api/events')
			// Object found but belongs to different workspace
			mockResults.select = [{ workspaceId: differentWsId }]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: randomUUID(), content: 'Hello' },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(404)
		})

		it('records the comment but does NOT spawn a mention-session — CommentDispatcher owns that path', async () => {
			// Case-1 mention dispatch moved out of this route into
			// CommentDispatcher (services/trigger-runner.ts): the route commits
			// the `commented` event and returns, and the subscriber picks it up
			// off PgNotifyBridge. Any session that would have been spawned here
			// is now covered by comment-dispatcher.test.ts.
			const objectId = randomUUID()
			const agentId = randomUUID()
			const commentEvent = buildEvent({
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'Hey @agent', mentions: [agentId] },
			})
			const { app, mockResults, sessionManager } = createSessionTestApp(eventsRoutes, '/api/events')
			mockResults.selectQueue = [
				// Object workspace lookup
				[{ workspaceId: wsId }],
				// Mention resolution inside postComment (no notification insert
				// happens here any more).
				[{ id: agentId }],
			]
			mockResults.insert = [commentEvent]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: objectId, content: 'Hey @agent', mentions: [agentId] },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('creates no notifications when mentions array is empty', async () => {
			const objectId = randomUUID()
			const commentEvent = buildEvent({
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'No mentions here', mentions: [] },
			})
			const { app, mockResults, sessionManager } = createSessionTestApp(eventsRoutes, '/api/events')
			mockResults.selectQueue = [[{ workspaceId: wsId }]]
			mockResults.insert = [commentEvent]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: objectId, content: 'No mentions here', mentions: [] },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.action).toBe('commented')
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('persists attachment_file_ids on the comment when files belong to the workspace', async () => {
			const objectId = randomUUID()
			const fileA = randomUUID()
			const fileB = randomUUID()
			const commentEvent = buildEvent({
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: {
					content: 'see attached',
					attachmentFileIds: [fileA, fileB],
				},
			})
			const { app, mockResults, calls } = createSessionTestApp(eventsRoutes, '/api/events')
			mockResults.selectQueue = [
				[{ workspaceId: wsId }], // object lookup
				[{ id: fileA }, { id: fileB }], // files validation
			]
			mockResults.insert = [commentEvent]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{
						entity_id: objectId,
						content: 'see attached',
						attachment_file_ids: [fileA, fileB],
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			const inserted = calls.inserts[0] as { data: { attachmentFileIds?: string[] } }
			expect(inserted.data.attachmentFileIds).toEqual([fileA, fileB])
		})

		it('rejects attachment_file_ids when any file does not exist in the workspace', async () => {
			const objectId = randomUUID()
			const fileA = randomUUID()
			const fileB = randomUUID()
			const { app, mockResults, sessionManager } = createSessionTestApp(eventsRoutes, '/api/events')
			mockResults.selectQueue = [
				[{ workspaceId: wsId }], // object lookup
				[{ id: fileA }], // files validation: only one of two ids resolved
			]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{
						entity_id: objectId,
						content: 'attached',
						attachment_file_ids: [fileA, fileB],
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(400)
			const body = await res.json()
			expect(body.error.message).toContain('attached files')
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('records batched multi-mention comment but delegates session spawn to CommentDispatcher', async () => {
			const objectId = randomUUID()
			const agent1Id = randomUUID()
			const agent2Id = randomUUID()
			const commentEvent = buildEvent({
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'Hey @bot1 @bot2', mentions: [agent1Id, agent2Id] },
			})
			const { app, mockResults, sessionManager } = createSessionTestApp(eventsRoutes, '/api/events')
			mockResults.selectQueue = [
				[{ workspaceId: wsId }],
				// Mention resolution inside postComment.
				[{ id: agent1Id }, { id: agent2Id }],
			]
			mockResults.insert = [commentEvent]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: objectId, content: 'Hey @bot1 @bot2', mentions: [agent1Id, agent2Id] },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			// Route no longer spawns per-mention sessions — that lives on the
			// PgNotify subscriber. See comment-dispatcher.test.ts.
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('skips notifications and sessions when mentions only contain human actors', async () => {
			const objectId = randomUUID()
			const humanId = randomUUID()
			const commentEvent = buildEvent({
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'Hey @human', mentions: [humanId] },
			})
			const { app, mockResults, sessionManager } = createSessionTestApp(eventsRoutes, '/api/events')
			mockResults.selectQueue = [
				[{ workspaceId: wsId }],
				[{ id: humanId, type: 'human', name: 'Alice' }],
			]
			mockResults.insert = [commentEvent]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: objectId, content: 'Hey @human', mentions: [humanId] },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('auto-subscribes each @-mentioned actor to the commented object', async () => {
			const objectId = randomUUID()
			const humanId = randomUUID()
			const agentId = randomUUID()
			const commentEvent = buildEvent({
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'Hey @human @agent', mentions: [humanId, agentId] },
			})
			const { app, mockResults, calls } = createSessionTestApp(eventsRoutes, '/api/events')
			mockResults.selectQueue = [
				[{ workspaceId: wsId }],
				// resolve mentioned actors for notification fan-out
				[
					{ id: humanId, type: 'human', name: 'Alice' },
					{ id: agentId, type: 'agent', name: 'Bot' },
				],
			]
			mockResults.insert = [commentEvent]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: objectId, content: 'Hey @human @agent', mentions: [humanId, agentId] },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			// The route should have called insert(subscriptions).values(...) once with
			// a batch of mentioned actor rows, all carrying source='mentioned'.
			const mentionedInserts = (calls.inserts as unknown[]).filter((arg) => {
				if (!Array.isArray(arg)) return false
				return arg.every(
					(row): row is { source: string; actorId: string } =>
						typeof row === 'object' &&
						row !== null &&
						'source' in row &&
						row.source === 'mentioned',
				)
			})
			expect(mentionedInserts).toHaveLength(1)
			const mentionedRows = mentionedInserts[0] as Array<{ actorId: string; entityId: string }>
			expect(mentionedRows).toHaveLength(2)
			expect(mentionedRows.map((r) => r.actorId).sort()).toEqual([humanId, agentId].sort())
			for (const row of mentionedRows) {
				expect(row.entityId).toBe(objectId)
			}
		})

		it('reports unresolved mention ids back to the caller and points them at list_actors', async () => {
			const objectId = randomUUID()
			const realId = randomUUID()
			const ghostId = randomUUID()
			const commentEvent = buildEvent({
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'Hey @real @ghost', mentions: [realId, ghostId] },
			})
			const { app, mockResults } = createSessionTestApp(eventsRoutes, '/api/events')
			mockResults.selectQueue = [
				[{ workspaceId: wsId }],
				// Only the real actor comes back — the ghost id matches no row.
				[{ id: realId, type: 'human', name: 'Alice' }],
			]
			mockResults.insert = [commentEvent]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: objectId, content: 'Hey @real @ghost', mentions: [realId, ghostId] },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.unresolved_mentions).toEqual([ghostId])
			expect(body.warning).toContain(ghostId)
			expect(body.warning).toContain('list_actors')
		})

		it('omits the unresolved-mention warning when every mention resolves', async () => {
			const objectId = randomUUID()
			const realId = randomUUID()
			const commentEvent = buildEvent({
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'Hey @real', mentions: [realId] },
			})
			const { app, mockResults } = createSessionTestApp(eventsRoutes, '/api/events')
			mockResults.selectQueue = [
				[{ workspaceId: wsId }],
				[{ id: realId, type: 'human', name: 'Alice' }],
			]
			mockResults.insert = [commentEvent]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: objectId, content: 'Hey @real', mentions: [realId] },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.unresolved_mentions).toBeUndefined()
			expect(body.warning).toBeUndefined()
		})

		it('does not auto-subscribe the commenter under the mentioned source even if they self-mention', async () => {
			const objectId = randomUUID()
			const selfId = randomUUID()
			const otherId = randomUUID()
			const commentEvent = buildEvent({
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: {
					content: 'I @myself and @other',
					mentions: [selfId, otherId],
				},
			})
			const { app, mockResults, calls } = createSessionTestApp(eventsRoutes, '/api/events', selfId)
			mockResults.selectQueue = [
				[{ workspaceId: wsId }],
				[{ id: otherId, type: 'human', name: 'Other' }],
			]
			mockResults.insert = [commentEvent]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{
						entity_id: objectId,
						content: 'I @myself and @other',
						mentions: [selfId, otherId],
					},
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			const mentionedInserts = (calls.inserts as unknown[]).filter((arg) => {
				if (!Array.isArray(arg)) return false
				return arg.every(
					(row): row is { source: string } =>
						typeof row === 'object' &&
						row !== null &&
						'source' in row &&
						row.source === 'mentioned',
				)
			})
			expect(mentionedInserts).toHaveLength(1)
			const rows = mentionedInserts[0] as Array<{ actorId: string }>
			expect(rows).toHaveLength(1)
			expect(rows[0]?.actorId).toBe(otherId)
		})

		it('auto-subscribes the thread OP when a reply is posted', async () => {
			const objectId = randomUUID()
			const opActorId = randomUUID()
			const rootCommentId = 90010
			const rootComment = buildEvent({
				id: rootCommentId,
				workspaceId: wsId,
				actorId: opActorId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'Root comment' },
			})
			const replyEvent = buildEvent({
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'Reply', parentEventId: rootCommentId },
			})
			const { app, mockResults, calls } = createSessionTestApp(eventsRoutes, '/api/events')
			mockResults.selectQueue = [
				[{ workspaceId: wsId }], // object lookup
				[rootComment], // parent walk: root terminates
			]
			mockResults.insert = [replyEvent]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: objectId, content: 'Reply', parent_event_id: rootCommentId },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			const opInserts = (calls.inserts as unknown[]).filter((arg) => {
				if (Array.isArray(arg)) return false
				const row = arg as { source?: string; actorId?: string }
				return (
					typeof row === 'object' &&
					row !== null &&
					row.source === 'commenter' &&
					row.actorId === opActorId
				)
			})
			expect(opInserts).toHaveLength(1)
		})

		it('does not double-subscribe the OP when the OP is also the commenter', async () => {
			const objectId = randomUUID()
			const commenterAndOpId = 'test-actor-id'
			const rootCommentId = 90020
			const rootComment = buildEvent({
				id: rootCommentId,
				workspaceId: wsId,
				actorId: commenterAndOpId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'Root comment' },
			})
			const replyEvent = buildEvent({
				workspaceId: wsId,
				actorId: commenterAndOpId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'Self-reply', parentEventId: rootCommentId },
			})
			const { app, mockResults, calls } = createSessionTestApp(
				eventsRoutes,
				'/api/events',
				commenterAndOpId,
			)
			mockResults.selectQueue = [
				[{ workspaceId: wsId }], // object lookup
				[rootComment], // parent walk: root terminates
			]
			mockResults.insert = [replyEvent]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: objectId, content: 'Self-reply', parent_event_id: rootCommentId },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			// Only one 'commenter' subscription insert for the current actor, not a
			// duplicate for the OP (same actor).
			const commenterInserts = (calls.inserts as unknown[]).filter((arg) => {
				if (Array.isArray(arg)) return false
				const row = arg as { source?: string; actorId?: string }
				return (
					typeof row === 'object' &&
					row !== null &&
					row.source === 'commenter' &&
					row.actorId === commenterAndOpId
				)
			})
			expect(commenterInserts).toHaveLength(1)
		})

		it('keeps parent_event_id when parent is already a top-level comment', async () => {
			const objectId = randomUUID()
			const rootCommentId = 76660
			const rootComment = buildEvent({
				id: rootCommentId,
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'Original verdict' },
			})
			const replyEvent = buildEvent({
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'first reply', parentEventId: rootCommentId },
			})
			const { app, mockResults, calls } = createSessionTestApp(eventsRoutes, '/api/events')
			mockResults.selectQueue = [
				[{ workspaceId: wsId }], // object lookup
				[rootComment], // parent resolution (root, no parent of its own)
			]
			mockResults.insert = [replyEvent]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: objectId, content: 'first reply', parent_event_id: rootCommentId },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			const inserted = calls.inserts[0] as { data: { parentEventId?: number } }
			expect(inserted.data.parentEventId).toBe(rootCommentId)
		})

		it('collapses reply-to-reply to the thread root parent_event_id', async () => {
			const objectId = randomUUID()
			const rootCommentId = 76660
			const replyCommentId = 78423
			const rootComment = buildEvent({
				id: rootCommentId,
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'Original verdict' },
			})
			const replyComment = buildEvent({
				id: replyCommentId,
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'can you summarize?', parentEventId: rootCommentId },
			})
			const grandchildEvent = buildEvent({
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'summary reply', parentEventId: rootCommentId },
			})
			const { app, mockResults, calls } = createSessionTestApp(eventsRoutes, '/api/events')
			mockResults.selectQueue = [
				[{ workspaceId: wsId }], // object lookup
				[replyComment], // parent walk: 78423 → has parentEventId 76660
				[rootComment], // parent walk: 76660 → root (no parent)
			]
			mockResults.insert = [grandchildEvent]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: objectId, content: 'summary reply', parent_event_id: replyCommentId },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			const inserted = calls.inserts[0] as { data: { parentEventId?: number } }
			expect(inserted.data.parentEventId).toBe(rootCommentId)
		})

		it('drops parent_event_id when the referenced parent event does not exist', async () => {
			const objectId = randomUUID()
			const missingParentId = 99999
			const commentEvent = buildEvent({
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'orphan reply' },
			})
			const { app, mockResults, calls } = createSessionTestApp(eventsRoutes, '/api/events')
			mockResults.selectQueue = [
				[{ workspaceId: wsId }], // object lookup
				[], // parent lookup: not found
			]
			mockResults.insert = [commentEvent]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: objectId, content: 'orphan reply', parent_event_id: missingParentId },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			const inserted = calls.inserts[0] as { data: { parentEventId?: number } }
			expect(inserted.data.parentEventId).toBeUndefined()
		})

		describe('thread-scoped auto-reply trigger', () => {
			// The thread-reply spawn runs fire-and-forget AFTER the route returns,
			// so tests need a macrotask boundary to let the helper finish its
			// awaited DB queries and call sessionManager.createSession.
			const flushMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve))

			it('spawns a thread-reply session for an agent who previously commented in the thread', async () => {
				const objectId = randomUUID()
				const agentAId = randomUUID()
				const rootCommentId = 700100
				const agentReplyId = 700101
				const newCommentId = 700200

				const newComment = buildEvent({
					id: newCommentId,
					workspaceId: wsId,
					actorId: 'test-actor-id',
					action: 'commented',
					entityType: 'object',
					entityId: objectId,
					data: { content: 'Follow up', parentEventId: rootCommentId },
				})
				const { app, mockResults, sessionManager } = createSessionTestApp(
					eventsRoutes,
					'/api/events',
				)
				;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({})
				mockResults.selectQueue = [
					[{ workspaceId: wsId }], // object lookup
					[{ id: rootCommentId, data: { content: 'Root' } }], // parent walk: root terminates
					[], // the card lookup for a person's reply: no decision, nothing stamped
					[], // the same card read again for a status button tap: nothing stamped
					[], // the same card read again for a delete_agent tap: nothing stamped
					[], // the same card read again for a done-when tap: nothing stamped
					[], // the same card read once more to see if the reply answers it: no decision, no answer
					[], // mirroring the comment into the object's chat: the object has no chat
					[], // the card asker lookup: no decision card in the thread
					// Driver lookup for the fallback exclusion — no driver on this object,
					// so the thread-reply spawn is unaffected.
					[{ driver: null }],
					// Thread comments query (desc by id): new comment + agent reply + root
					[
						{
							id: newCommentId,
							actorId: 'test-actor-id',
							actorType: 'human',
							data: { content: 'Follow up', parentEventId: rootCommentId },
						},
						{
							id: agentReplyId,
							actorId: agentAId,
							actorType: 'agent',
							data: { content: 'agent reply', parentEventId: rootCommentId },
						},
						{
							id: rootCommentId,
							actorId: randomUUID(),
							actorType: 'human',
							data: { content: 'Root' },
						},
					],
					[], // thread-reply fan-out: object lookup
					[{ agentState: 'idle', metadata: null }], // thread-reply fan-out: the agent is not paused by a person
					[], // the wake-up looks for a person's answer on a held-call card: this is not one
					[{ id: agentAId }], // startSession: the agent is a workspace member
				]
				mockResults.insert = [newComment]

				const res = await app.request(
					jsonRequest(
						'POST',
						'/api/events',
						{
							entity_id: objectId,
							content: 'Follow up',
							parent_event_id: rootCommentId,
						},
						{ 'x-workspace-id': wsId },
					),
				)

				expect(res.status).toBe(201)
				await flushMicrotasks()
				expect(sessionManager.createSession).toHaveBeenCalledTimes(1)
				expect(sessionManager.createSession).toHaveBeenCalledWith(
					wsId,
					expect.objectContaining({
						actorId: agentAId,
						actionPrompt: expect.stringContaining('Follow up'),
						createdBy: 'test-actor-id',
						config: expect.objectContaining({
							thread_reply: expect.objectContaining({
								object_id: objectId,
								comment_event_id: newCommentId,
								thread_root_event_id: rootCommentId,
								commenter_actor_id: 'test-actor-id',
							}),
						}),
					}),
				)
			})

			it('does NOT spawn a thread-reply session for the driver the fallback ladder will dispatch', async () => {
				// Regression: one mention-free reply must queue exactly one session.
				// The driver is also a thread participant, so before the fix both the
				// `comment_fallback` ladder (case 2) and the thread-reply auto-spawn
				// dispatched them — doubling queue depth (the 8515a7d8 insight's
				// 9 comments → 18 sessions).
				const objectId = randomUUID()
				const driverAgentId = randomUUID()
				const rootCommentId = 720100
				const driverReplyId = 720101
				const newCommentId = 720200

				const newComment = buildEvent({
					id: newCommentId,
					workspaceId: wsId,
					actorId: 'test-actor-id',
					action: 'commented',
					entityType: 'object',
					entityId: objectId,
					data: { content: 'Follow up', parentEventId: rootCommentId },
				})
				const { app, mockResults, sessionManager } = createSessionTestApp(
					eventsRoutes,
					'/api/events',
				)
				;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({})
				mockResults.selectQueue = [
					[{ workspaceId: wsId }], // object lookup
					[{ id: rootCommentId, data: { content: 'Root' } }], // parent walk: root terminates
					[], // the card lookup for a person's reply: no decision, nothing stamped
					[], // the same card read again for a status button tap: nothing stamped
					[], // the same card read again for a delete_agent tap: nothing stamped
					[], // the same card read again for a done-when tap: nothing stamped
					[], // the same card read once more to see if the reply answers it: no decision, no answer
					[], // mirroring the comment into the object's chat: the object has no chat
					// Driver lookup — the object has a driver, and they are a thread
					// participant, so the fallback ladder (case 2) will handle them.
					[{ driver: driverAgentId }],
					// Thread comments query (desc by id): new comment + driver reply + root
					[
						{
							id: newCommentId,
							actorId: 'test-actor-id',
							actorType: 'human',
							data: { content: 'Follow up', parentEventId: rootCommentId },
						},
						{
							id: driverReplyId,
							actorId: driverAgentId,
							actorType: 'agent',
							data: { content: 'driver reply', parentEventId: rootCommentId },
						},
						{
							id: rootCommentId,
							actorId: randomUUID(),
							actorType: 'human',
							data: { content: 'Root' },
						},
					],
				]
				mockResults.insert = [newComment]

				const res = await app.request(
					jsonRequest(
						'POST',
						'/api/events',
						{
							entity_id: objectId,
							content: 'Follow up',
							parent_event_id: rootCommentId,
						},
						{ 'x-workspace-id': wsId },
					),
				)

				expect(res.status).toBe(201)
				await flushMicrotasks()
				expect(sessionManager.createSession).not.toHaveBeenCalled()
			})

			it('spawns a thread-reply session for an agent only @mentioned earlier in the thread', async () => {
				const objectId = randomUUID()
				const agentAId = randomUUID()
				const rootCommentId = 710100
				const newCommentId = 710200
				const otherHumanId = randomUUID()

				const newComment = buildEvent({
					id: newCommentId,
					workspaceId: wsId,
					actorId: 'test-actor-id',
					action: 'commented',
					entityType: 'object',
					entityId: objectId,
					data: { content: 'follow up', parentEventId: rootCommentId },
				})
				const { app, mockResults, sessionManager } = createSessionTestApp(
					eventsRoutes,
					'/api/events',
				)
				;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({})
				mockResults.selectQueue = [
					[{ workspaceId: wsId }], // object lookup
					[{ id: rootCommentId, data: { content: 'Root' } }], // parent walk
					[], // the card lookup for a person's reply: no decision, nothing stamped
					[], // the same card read again for a status button tap: nothing stamped
					[], // the same card read again for a delete_agent tap: nothing stamped
					[], // the same card read again for a done-when tap: nothing stamped
					[], // the same card read once more to see if the reply answers it: no decision, no answer
					[], // mirroring the comment into the object's chat: the object has no chat
					[], // the card asker lookup: no decision card in the thread
					// Driver lookup for the fallback exclusion — no driver on this object.
					[{ driver: null }],
					// Thread comments query: only humans authored, but root @mentions agent A
					[
						{
							id: newCommentId,
							actorId: 'test-actor-id',
							actorType: 'human',
							data: { content: 'follow up', parentEventId: rootCommentId },
						},
						{
							id: rootCommentId,
							actorId: otherHumanId,
							actorType: 'human',
							data: { content: 'Root with @agent', mentions: [agentAId] },
						},
					],
					// Actor resolution for the mentioned candidate
					[{ id: agentAId, type: 'agent' }],
					[], // thread-reply fan-out: object lookup
					[{ agentState: 'idle', metadata: null }], // thread-reply fan-out: the agent is not paused by a person
					[], // the wake-up looks for a person's answer on a held-call card: this is not one
					[{ id: agentAId }], // startSession: the agent is a workspace member
				]
				mockResults.insert = [newComment]

				const res = await app.request(
					jsonRequest(
						'POST',
						'/api/events',
						{
							entity_id: objectId,
							content: 'follow up',
							parent_event_id: rootCommentId,
						},
						{ 'x-workspace-id': wsId },
					),
				)

				expect(res.status).toBe(201)
				await flushMicrotasks()
				expect(sessionManager.createSession).toHaveBeenCalledTimes(1)
				expect(sessionManager.createSession).toHaveBeenCalledWith(
					wsId,
					expect.objectContaining({
						actorId: agentAId,
						config: expect.objectContaining({
							thread_reply: expect.objectContaining({
								object_id: objectId,
								comment_event_id: newCommentId,
							}),
						}),
					}),
				)
			})

			it('does NOT spawn thread-reply sessions for a mention-free reply by an agent, even with earlier agent posters', async () => {
				const objectId = randomUUID()
				const commenterAgentId = '00000000-0000-0000-0000-000000000bbb'
				const earlierAgentId = randomUUID()
				const rootCommentId = 730100
				const newCommentId = 730200

				const newComment = buildEvent({
					id: newCommentId,
					workspaceId: wsId,
					actorId: commenterAgentId,
					action: 'commented',
					entityType: 'object',
					entityId: objectId,
					data: { content: 'status note', parentEventId: rootCommentId },
				})
				const { app, mockResults, sessionManager } = createSessionTestApp(
					eventsRoutes,
					'/api/events',
					commenterAgentId,
					'agent',
				)
				;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({})
				// Full spawn-path data is queued on purpose: without the guard the earlier
				// agent poster below would be woken, so a missing guard fails this test.
				mockResults.selectQueue = [
					[{ workspaceId: wsId }], // object lookup
					[{ id: rootCommentId, data: { content: 'Root' } }], // parent walk
					[], // the card lookup for a person's reply: no decision, nothing stamped
					[], // the same card read again for a status button tap: nothing stamped
					[], // the same card read again for a delete_agent tap: nothing stamped
					[], // the same card read again for a done-when tap: nothing stamped
					[], // the same card read once more to see if the reply answers it: no decision, no answer
					[], // mirroring the comment into the object's chat: the object has no chat
					[], // the card asker lookup: no decision card in the thread
					[{ driver: null }], // driver lookup for the fallback exclusion
					[
						{
							id: newCommentId,
							actorId: commenterAgentId,
							actorType: 'agent',
							data: { content: 'status note', parentEventId: rootCommentId },
						},
						{
							id: 730101,
							actorId: earlierAgentId,
							actorType: 'agent',
							data: { content: 'earlier agent reply', parentEventId: rootCommentId },
						},
						{
							id: rootCommentId,
							actorId: randomUUID(),
							actorType: 'human',
							data: { content: 'Root' },
						},
					],
				]
				mockResults.insert = [newComment]

				const res = await app.request(
					jsonRequest(
						'POST',
						'/api/events',
						{
							entity_id: objectId,
							content: 'status note',
							parent_event_id: rootCommentId,
						},
						{ 'x-workspace-id': wsId },
					),
				)

				expect(res.status).toBe(201)
				await flushMicrotasks()
				expect(sessionManager.createSession).not.toHaveBeenCalled()
			})

			it('does NOT spawn thread-reply sessions for an agent reply that mentions someone else', async () => {
				const objectId = randomUUID()
				const commenterAgentId = '00000000-0000-0000-0000-000000000bbc'
				const earlierAgentId = randomUUID()
				const mentionedAgentId = randomUUID()
				const rootCommentId = 730300
				const newCommentId = 730400

				const newComment = buildEvent({
					id: newCommentId,
					workspaceId: wsId,
					actorId: commenterAgentId,
					action: 'commented',
					entityType: 'object',
					entityId: objectId,
					data: {
						content: 'Noted, no ask for you.',
						mentions: [mentionedAgentId],
						parentEventId: rootCommentId,
					},
				})
				const { app, mockResults, sessionManager } = createSessionTestApp(
					eventsRoutes,
					'/api/events',
					commenterAgentId,
					'agent',
				)
				;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({})
				// Full spawn-path data is queued on purpose: without the guard the earlier
				// agent poster below would be woken, so a missing guard fails this test.
				mockResults.selectQueue = [
					[{ workspaceId: wsId }], // object lookup
					[{ id: rootCommentId, data: { content: 'Root' } }], // parent walk
					[], // the card lookup for a person's reply: no decision, nothing stamped
					[], // the same card read again for a status button tap: nothing stamped
					[], // the same card read again for a delete_agent tap: nothing stamped
					[], // the same card read again for a done-when tap: nothing stamped
					[], // the same card read once more to see if the reply answers it: no decision, no answer
					[], // mirroring the comment into the object's chat: the object has no chat
					[{ id: mentionedAgentId }], // the mentioned agents
					[], // the card asker lookup: no decision card in the thread
					[{ driver: null }], // driver lookup for the fallback exclusion
					[
						{
							id: newCommentId,
							actorId: commenterAgentId,
							actorType: 'agent',
							data: { content: 'Noted, no ask for you.', parentEventId: rootCommentId },
						},
						{
							id: 730301,
							actorId: earlierAgentId,
							actorType: 'agent',
							data: { content: 'earlier agent reply', parentEventId: rootCommentId },
						},
						{
							id: rootCommentId,
							actorId: randomUUID(),
							actorType: 'human',
							data: { content: 'Root' },
						},
					],
				]
				mockResults.insert = [newComment]

				const res = await app.request(
					jsonRequest(
						'POST',
						'/api/events',
						{
							entity_id: objectId,
							content: 'Noted, no ask for you.',
							mentions: [mentionedAgentId],
							parent_event_id: rootCommentId,
						},
						{ 'x-workspace-id': wsId },
					),
				)

				expect(res.status).toBe(201)
				await flushMicrotasks()
				expect(sessionManager.createSession).not.toHaveBeenCalled()
			})

			it('does NOT spawn a thread-reply session for the agent who authored the new comment', async () => {
				const objectId = randomUUID()
				const agentAId = '00000000-0000-0000-0000-000000000aaa'
				const rootCommentId = 720100
				const priorAgentReplyId = 720101
				const newCommentId = 720200

				const newComment = buildEvent({
					id: newCommentId,
					workspaceId: wsId,
					actorId: agentAId,
					action: 'commented',
					entityType: 'object',
					entityId: objectId,
					data: { content: 'agent self-reply', parentEventId: rootCommentId },
				})
				const { app, mockResults, sessionManager } = createSessionTestApp(
					eventsRoutes,
					'/api/events',
					agentAId,
					'human', // route actor type: an agent's mention-free reply is skipped before this logic
				)
				;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({})
				mockResults.selectQueue = [
					[{ workspaceId: wsId }], // object lookup
					[{ id: rootCommentId, data: { content: 'Root' } }], // parent walk
					[], // the card lookup for a person's reply: no decision, nothing stamped
					[], // the same card read again for a status button tap: nothing stamped
					[], // the same card read again for a delete_agent tap: nothing stamped
					[], // the same card read again for a done-when tap: nothing stamped
					[], // the same card read once more to see if the reply answers it: no decision, no answer
					[], // mirroring the comment into the object's chat: the object has no chat
					[], // the card asker lookup: no decision card in the thread
					// Driver lookup for the fallback exclusion — no driver on this object.
					[{ driver: null }],
					// Thread comments: new + prior agent A reply + root. Both agent rows
					// are by the current commenter so neither should be spawned.
					[
						{
							id: newCommentId,
							actorId: agentAId,
							actorType: 'agent',
							data: { content: 'agent self-reply', parentEventId: rootCommentId },
						},
						{
							id: priorAgentReplyId,
							actorId: agentAId,
							actorType: 'agent',
							data: { content: 'earlier agent reply', parentEventId: rootCommentId },
						},
						{
							id: rootCommentId,
							actorId: randomUUID(),
							actorType: 'human',
							data: { content: 'Root' },
						},
					],
				]
				mockResults.insert = [newComment]

				const res = await app.request(
					jsonRequest(
						'POST',
						'/api/events',
						{
							entity_id: objectId,
							content: 'agent self-reply',
							parent_event_id: rootCommentId,
						},
						{ 'x-workspace-id': wsId },
					),
				)

				expect(res.status).toBe(201)
				await flushMicrotasks()
				expect(sessionManager.createSession).not.toHaveBeenCalled()
			})

			it('thread-reply auto-spawn excludes agents that will be handled by the mention subscriber', async () => {
				// Case-1 mention dispatch now runs in CommentDispatcher — so the
				// only session spawn the ROUTE ever fires is the thread-reply
				// path, and its `excludedAgentIds` must still drop any agent
				// the mention subscriber will claim. This asserts that: an
				// agent that is both @mentioned AND was a prior participant in
				// the thread produces zero sessions from this route.
				const objectId = randomUUID()
				const agentAId = randomUUID()
				const rootCommentId = 730100
				const priorAgentReplyId = 730101
				const newCommentId = 730200

				const newComment = buildEvent({
					id: newCommentId,
					workspaceId: wsId,
					actorId: 'test-actor-id',
					action: 'commented',
					entityType: 'object',
					entityId: objectId,
					data: { content: 'ping @agent', mentions: [agentAId], parentEventId: rootCommentId },
				})
				const { app, mockResults, sessionManager } = createSessionTestApp(
					eventsRoutes,
					'/api/events',
				)
				;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({})
				mockResults.selectQueue = [
					[{ workspaceId: wsId }], // object lookup
					[{ id: rootCommentId, data: { content: 'Root' } }], // parent walk
					[], // the card lookup for a person's reply: no decision, nothing stamped
					[], // the same card read again for a status button tap: nothing stamped
					[], // the same card read again for a delete_agent tap: nothing stamped
					[], // the same card read again for a done-when tap: nothing stamped
					[], // the same card read once more to see if the reply answers it: no decision, no answer
					[], // mirroring the comment into the object's chat: the object has no chat
					// Mention resolution inside postComment
					[{ id: agentAId }],
					// resolveMentionedAgentIds — the excludedAgentIds source
					[{ id: agentAId }],
					[], // the card asker lookup: no decision card in the thread
					// Driver lookup for the fallback exclusion. The comment carries a
					// mention, so the ladder never reaches case 2 and this result is
					// unused — the exclusion here is still the mention one.
					[{ driver: null }],
					// Thread comments query
					[
						{
							id: newCommentId,
							actorId: 'test-actor-id',
							actorType: 'human',
							data: { content: 'ping @agent', mentions: [agentAId], parentEventId: rootCommentId },
						},
						{
							id: priorAgentReplyId,
							actorId: agentAId,
							actorType: 'agent',
							data: { content: 'earlier reply', parentEventId: rootCommentId },
						},
						{
							id: rootCommentId,
							actorId: randomUUID(),
							actorType: 'human',
							data: { content: 'Root' },
						},
					],
				]
				mockResults.insert = [newComment]

				const res = await app.request(
					jsonRequest(
						'POST',
						'/api/events',
						{
							entity_id: objectId,
							content: 'ping @agent',
							mentions: [agentAId],
							parent_event_id: rootCommentId,
						},
						{ 'x-workspace-id': wsId },
					),
				)

				expect(res.status).toBe(201)
				await flushMicrotasks()
				// Thread-reply path drops agentA because it's on excludedAgentIds.
				// CommentDispatcher handles the mention-session separately.
				expect(sessionManager.createSession).not.toHaveBeenCalled()
			})

			it('does NOT run the thread-reply trigger when the new comment is a root comment', async () => {
				const objectId = randomUUID()
				const newCommentId = 740200
				const newComment = buildEvent({
					id: newCommentId,
					workspaceId: wsId,
					actorId: 'test-actor-id',
					action: 'commented',
					entityType: 'object',
					entityId: objectId,
					data: { content: 'top-level comment' },
				})
				const { app, mockResults, sessionManager } = createSessionTestApp(
					eventsRoutes,
					'/api/events',
				)
				mockResults.selectQueue = [[{ workspaceId: wsId }]] // only object lookup
				mockResults.insert = [newComment]

				const res = await app.request(
					jsonRequest(
						'POST',
						'/api/events',
						{ entity_id: objectId, content: 'top-level comment' },
						{ 'x-workspace-id': wsId },
					),
				)

				expect(res.status).toBe(201)
				await flushMicrotasks()
				expect(sessionManager.createSession).not.toHaveBeenCalled()
			})

			it('skips the thread-reply trigger when the thread already has 5 consecutive agent replies', async () => {
				const objectId = randomUUID()
				const agentNewId = '00000000-0000-0000-0000-000000000a01'
				const rootCommentId = 750100
				const newCommentId = 750200

				const newComment = buildEvent({
					id: newCommentId,
					workspaceId: wsId,
					actorId: agentNewId,
					action: 'commented',
					entityType: 'object',
					entityId: objectId,
					data: { content: '5th in a row', parentEventId: rootCommentId },
				})
				const { app, mockResults, sessionManager } = createSessionTestApp(
					eventsRoutes,
					'/api/events',
					agentNewId,
					'human', // route actor type: an agent's mention-free reply is skipped before this logic
				)
				;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({})
				// Build a thread where the most recent 5 comments are all agent-authored
				const priorAgents = Array.from({ length: 4 }, () => randomUUID())
				const threadRows = [
					{
						id: newCommentId,
						actorId: agentNewId,
						actorType: 'agent',
						data: { content: '5th in a row', parentEventId: rootCommentId },
					},
					...priorAgents.map((id, idx) => ({
						id: newCommentId - (idx + 1),
						actorId: id,
						actorType: 'agent',
						data: { content: `agent reply ${idx}`, parentEventId: rootCommentId },
					})),
					{
						id: rootCommentId,
						actorId: randomUUID(),
						actorType: 'human',
						data: { content: 'Root' },
					},
				]
				mockResults.selectQueue = [
					[{ workspaceId: wsId }],
					[{ id: rootCommentId, data: { content: 'Root' } }],
					[{ driver: null }],
					threadRows,
				]
				mockResults.insert = [newComment]

				const res = await app.request(
					jsonRequest(
						'POST',
						'/api/events',
						{
							entity_id: objectId,
							content: '5th in a row',
							parent_event_id: rootCommentId,
						},
						{ 'x-workspace-id': wsId },
					),
				)

				expect(res.status).toBe(201)
				await flushMicrotasks()
				expect(sessionManager.createSession).not.toHaveBeenCalled()
			})

			it('does NOT spawn for human prior participants (only agents auto-reply)', async () => {
				const objectId = randomUUID()
				const otherHumanId = randomUUID()
				const rootCommentId = 760100
				const newCommentId = 760200
				const newComment = buildEvent({
					id: newCommentId,
					workspaceId: wsId,
					actorId: 'test-actor-id',
					action: 'commented',
					entityType: 'object',
					entityId: objectId,
					data: { content: 'reply', parentEventId: rootCommentId },
				})
				const { app, mockResults, sessionManager } = createSessionTestApp(
					eventsRoutes,
					'/api/events',
				)
				mockResults.selectQueue = [
					[{ workspaceId: wsId }],
					[{ id: rootCommentId, data: { content: 'Root' } }],
					[{ driver: null }],
					// Both prior thread participants are humans → no agent spawn
					[
						{
							id: newCommentId,
							actorId: 'test-actor-id',
							actorType: 'human',
							data: { content: 'reply', parentEventId: rootCommentId },
						},
						{
							id: rootCommentId,
							actorId: otherHumanId,
							actorType: 'human',
							data: { content: 'Root' },
						},
					],
				]
				mockResults.insert = [newComment]

				const res = await app.request(
					jsonRequest(
						'POST',
						'/api/events',
						{ entity_id: objectId, content: 'reply', parent_event_id: rootCommentId },
						{ 'x-workspace-id': wsId },
					),
				)

				expect(res.status).toBe(201)
				await flushMicrotasks()
				expect(sessionManager.createSession).not.toHaveBeenCalled()
			})
		})

		it('still returns 201 regardless of downstream dispatch — route commits the event and returns', async () => {
			// The mention→session dispatch is entirely on the PgNotify subscriber
			// now, so a failure over there can't wedge this route. The relevant
			// contract is: the comment row lands, the response is 201.
			const objectId = randomUUID()
			const agentId = randomUUID()
			const commentEvent = buildEvent({
				workspaceId: wsId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: { content: 'Hey @agent', mentions: [agentId] },
			})
			const { app, mockResults, sessionManager } = createSessionTestApp(eventsRoutes, '/api/events')
			mockResults.selectQueue = [[{ workspaceId: wsId }], [{ id: agentId }]]
			mockResults.insert = [commentEvent]

			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: objectId, content: 'Hey @agent', mentions: [agentId] },
					{ 'x-workspace-id': wsId },
				),
			)

			expect(res.status).toBe(201)
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})
	})
})
