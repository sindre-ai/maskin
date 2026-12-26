import { EventEmitter } from 'node:events'
import type { PgEvent, PgNotifyBridge } from '@maskin/realtime'
import { vi } from 'vitest'
import { trackCommentResponderResolved } from '../../lib/analytics/comment-responder-events'
import {
	claimCommentResponder,
	getCommentResponderClaimHolder,
} from '../../lib/comment-responder-claims'
import { PlanCapExceededError } from '../../lib/llm-routing'
import { configureSessionLifecycle } from '../../services/session-lifecycle'
import {
	CommentDispatcher,
	buildMentionPrompt,
	isAgentMentionFreeComment,
	normalizeMentionsList,
	normalizeParentEventId,
	threadReplyLines,
} from '../../services/trigger-runner'
import { buildActor, buildNotification } from '../factories'
import { createMockSessionManager, createTestContext } from '../setup'

// startSession() checks that the agent is a member of the workspace. These tests script the mock DB's selects one by one, so
// the check is stubbed here; it is covered in lib/workspace-scope.test.ts and
// services/session-lifecycle-scope.test.ts.
vi.mock('../../lib/workspace-scope', () => ({
	assertInWorkspace: vi.fn().mockResolvedValue(undefined),
}))

// The claim row is a real-Postgres primary key; its race semantics are covered in
// integration/comment-responder-claims.test.ts. Here it is stubbed so the scripted selects stay put.
vi.mock('../../lib/comment-responder-claims', () => ({
	claimCommentResponder: vi.fn().mockResolvedValue(true),
	getCommentResponderClaimHolder: vi.fn().mockResolvedValue('thread_reply'),
	releaseCommentResponderClaim: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../lib/analytics/comment-responder-events', () => ({
	trackCommentResponderResolved: vi.fn().mockResolvedValue(undefined),
}))

/**
 * The workspace's own Chief of Staff. Resolved by the dispatcher from
 * `workspace_members` ⋈ `actors` per workspace — this id is arbitrary test
 * data, NOT a constant the production code knows about.
 */
const COS_ACTOR_ID = '2e772113-48d0-410d-82e6-2414881581fc'
const COS_LOOKUP_ROWS = [{ actorId: COS_ACTOR_ID }]

describe('CommentDispatcher', () => {
	let dispatcher: CommentDispatcher
	let bridge: EventEmitter & PgNotifyBridge
	let sessionManager: ReturnType<typeof createMockSessionManager>
	let mockResults: Record<string, unknown>
	let calls: { inserts: unknown[]; updates: unknown[] }
	let logInfo: ReturnType<typeof vi.spyOn>

	beforeEach(async () => {
		const { logger } = await import('../../lib/logger')
		logInfo = vi.spyOn(logger, 'info').mockImplementation(() => logger)
		bridge = new EventEmitter() as EventEmitter & PgNotifyBridge
		sessionManager = createMockSessionManager()
		const ctx = createTestContext()
		mockResults = ctx.mockResults
		calls = ctx.calls
		configureSessionLifecycle({ db: ctx.db, sessionManager })
		dispatcher = new CommentDispatcher(ctx.db, bridge, sessionManager)
		;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
			id: 'session-1',
		})
		vi.mocked(trackCommentResponderResolved).mockClear()
		vi.mocked(claimCommentResponder).mockResolvedValue(true)
		vi.mocked(getCommentResponderClaimHolder).mockResolvedValue('thread_reply')
	})

	afterEach(() => {
		dispatcher.stop()
		vi.restoreAllMocks()
	})

	function baseEvent(overrides?: Partial<PgEvent>): PgEvent {
		return {
			workspace_id: 'ws-1',
			entity_type: 'object',
			entity_id: 'a4f1c9d2-3b58-4e07-9c26-8f5d0a7b1e43',
			action: 'commented',
			actor_id: 'commenter-1',
			event_id: '42',
			...overrides,
		}
	}

	async function fire(event: PgEvent) {
		bridge.emit('event', event)
		// Yield enough microtask ticks to drain every await inside
		// handleEvent → dispatchMention → insertNotificationsWithEvents. Each
		// mock resolves synchronously, so a small loop is plenty. Bumped to
		// 40 with the initiated_from lookup added to dispatchMention /
		// dispatchCommentFallback: each mention now has an extra `await`
		// (`loadInitiatedFromObject`), so multi-mention fanouts were racing
		// the assertion at the old 20-tick budget. Bumped again to 60 for the
		// person-pause check, one more `await` per mentioned agent.
		for (let i = 0; i < 60; i++) await Promise.resolve()
	}

	it('ignores events that are not commented-on-object', async () => {
		dispatcher.start()
		await fire(baseEvent({ action: 'created' }))
		await fire(baseEvent({ entity_type: 'session' }))
		expect(sessionManager.createSession).not.toHaveBeenCalled()
	})

	it('agent-actor mention → session enqueued with comment_fallback attribution', async () => {
		const agent = buildActor({ type: 'agent' })
		const notification = buildNotification({
			targetActorId: agent.id,
			sourceActorId: 'commenter-1',
			type: 'needs_input',
		})
		mockResults.selectQueue = [
			// event row lookup
			[{ actorId: 'commenter-1', data: { content: 'Please look', mentions: [agent.id] } }],
			// mentioned-actor lookup
			[{ id: agent.id, type: agent.type }],
		]
		// The transactional notification insert returns a row.
		mockResults.insert = [notification]

		dispatcher.start()
		await fire(baseEvent())

		expect(sessionManager.createSession).toHaveBeenCalledOnce()
		const [wsId, params] = (sessionManager.createSession as ReturnType<typeof vi.fn>).mock
			.calls[0] as [string, Record<string, unknown>]
		expect(wsId).toBe('ws-1')
		expect(params.actorId).toBe(agent.id)
		expect(params.triggerSource).toBe('comment_fallback')
		expect(params.sourceCommentEventId).toBe(42)
		const config = params.config as { mention: { comment_event_id: number } }
		expect(config.mention.comment_event_id).toBe(42)
		expect((params.actionPrompt as string).includes(notification.id)).toBe(true)

		const dispatchLog = logInfo.mock.calls.find((c) => c[0] === 'Comment dispatch')
		expect(dispatchLog?.[1]).toMatchObject({
			event_id: '42',
			case: 'case_1_mention',
			resolved_actor_id: agent.id,
		})
	})

	it('logs a plan-cap block on a mentioned agent at warn, not error', async () => {
		const { logger } = await import('../../lib/logger')
		const logWarn = vi.spyOn(logger, 'warn').mockImplementation(() => logger)
		const logError = vi.spyOn(logger, 'error').mockImplementation(() => logger)
		const agent = buildActor({ type: 'agent' })
		mockResults.selectQueue = [
			[{ actorId: 'commenter-1', data: { content: 'Please look', mentions: [agent.id] } }],
			[{ id: agent.id, type: agent.type }],
		]
		mockResults.insert = [
			buildNotification({
				targetActorId: agent.id,
				sourceActorId: 'commenter-1',
				type: 'needs_input',
			}),
		]
		;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockRejectedValue(
			new PlanCapExceededError({ plan: 'trial', used: 1009, cap: 1000, periodEnd: null }),
		)

		dispatcher.start()
		await fire(baseEvent())

		expect(logWarn).toHaveBeenCalledWith(
			'Mentioned agent session blocked by plan cap',
			expect.objectContaining({ agentId: agent.id }),
		)
		expect(logError).not.toHaveBeenCalledWith(
			'Failed to create session for @mentioned agent',
			expect.anything(),
		)
	})

	it('still logs other mentioned-agent session failures at error', async () => {
		const { logger } = await import('../../lib/logger')
		const logError = vi.spyOn(logger, 'error').mockImplementation(() => logger)
		const agent = buildActor({ type: 'agent' })
		mockResults.selectQueue = [
			[{ actorId: 'commenter-1', data: { content: 'Please look', mentions: [agent.id] } }],
			[{ id: agent.id, type: agent.type }],
		]
		mockResults.insert = [
			buildNotification({
				targetActorId: agent.id,
				sourceActorId: 'commenter-1',
				type: 'needs_input',
			}),
		]
		;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockRejectedValue(
			new Error('actor does not exist'),
		)

		dispatcher.start()
		await fire(baseEvent())

		expect(logError).toHaveBeenCalledWith(
			'Failed to create session for @mentioned agent',
			expect.objectContaining({ agentId: agent.id }),
		)
	})

	it('mention of an agent outside the workspace → no notification, no session', async () => {
		const foreignAgent = buildActor({ type: 'agent' })
		mockResults.selectQueue = [
			[{ actorId: 'commenter-1', data: { content: 'Please look', mentions: [foreignAgent.id] } }],
			// mentioned-actor lookup: the actor exists, but its workspace_members join is empty
			[{ id: foreignAgent.id, type: foreignAgent.type, memberWorkspaceId: null }],
		]

		dispatcher.start()
		await fire(baseEvent())

		expect(sessionManager.createSession).not.toHaveBeenCalled()
		expect(calls.inserts).toHaveLength(0)
	})

	it('human-actor mention → notification sent, no session', async () => {
		const human = buildActor({ type: 'human' })
		const notification = buildNotification({
			targetActorId: human.id,
			sourceActorId: 'commenter-1',
		})
		mockResults.selectQueue = [
			[{ actorId: 'commenter-1', data: { mentions: [human.id], content: 'ping' } }],
			[{ id: human.id, type: human.type }],
		]
		mockResults.insert = [notification]

		dispatcher.start()
		await fire(baseEvent())

		expect(sessionManager.createSession).not.toHaveBeenCalled()
		// One notification row + one audit event row for it.
		const notificationInsert = calls.inserts.find((v) => {
			const rows = Array.isArray(v) ? v : [v]
			return rows.some((r) => (r as { targetActorId?: string })?.targetActorId === human.id)
		})
		expect(notificationInsert).toBeDefined()
	})

	it('multi-mention: one dispatch per mentioned actor', async () => {
		const agentA = buildActor({ type: 'agent' })
		const agentB = buildActor({ type: 'agent' })
		const nA = buildNotification({ targetActorId: agentA.id })
		const nB = buildNotification({ targetActorId: agentB.id })
		mockResults.selectQueue = [
			[
				{
					actorId: 'commenter-1',
					data: { mentions: [agentA.id, agentB.id], content: 'hey both' },
				},
			],
			[
				{ id: agentA.id, type: agentA.type },
				{ id: agentB.id, type: agentB.type },
			],
		]
		// Each dispatchMention runs one insert transaction that returns a row.
		mockResults.insertQueue = [[nA], [], [nB], []]

		dispatcher.start()
		await fire(baseEvent())

		expect(sessionManager.createSession).toHaveBeenCalledTimes(2)
		const dispatchedActors = (sessionManager.createSession as ReturnType<typeof vi.fn>).mock.calls
			.map((c) => (c[1] as { actorId: string }).actorId)
			.sort()
		expect(dispatchedActors).toEqual([agentA.id, agentB.id].sort())
	})

	it('mentioned actor authored the parent comment → suppressed with noop_self_authored', async () => {
		const agent = buildActor({ type: 'agent' })
		mockResults.selectQueue = [
			// event lookup for the reply
			[
				{
					actorId: 'commenter-1',
					data: { mentions: [agent.id], parentEventId: 7, content: 'reply' },
				},
			],
			// parent-author lookup
			[{ actorId: agent.id }],
			// mentioned-actor lookup
			[{ id: agent.id, type: agent.type }],
		]

		dispatcher.start()
		await fire(baseEvent())

		expect(sessionManager.createSession).not.toHaveBeenCalled()
		const noopLog = logInfo.mock.calls.find(
			(c) =>
				c[0] === 'Comment dispatch' && (c[1] as { case?: string })?.case === 'noop_self_authored',
		)
		expect(noopLog?.[1]).toMatchObject({
			event_id: '42',
			case: 'noop_self_authored',
			resolved_actor_id: agent.id,
		})
	})

	it('dispatches to the driver with triggerSource and sourceCommentEventId when driver ≠ author (case 2)', async () => {
		mockResults.selectQueue = [
			// event data
			[
				{
					actorId: 'human-author',
					actorType: 'human',
					data: { content: 'hi', mentions: [] },
				},
			],
			// driver lookup
			[{ driver: 'driver-1' }],
		]

		dispatcher.start()
		await fire(baseEvent({ actor_id: 'human-author' }))

		expect(sessionManager.createSession).toHaveBeenCalledOnce()
		const [wsId, opts] = (sessionManager.createSession as ReturnType<typeof vi.fn>).mock
			.calls[0] as [string, Record<string, unknown>]
		expect(wsId).toBe('ws-1')
		expect(opts.actorId).toBe('driver-1')
		expect(opts.triggerSource).toBe('comment_fallback')
		expect(opts.sourceCommentEventId).toBe(42)
		expect(opts.actionPrompt as string).not.toContain('has no driver')
		// The triggering comment was top-level, so the new comment IS the
		// thread — no reply-in-thread instruction belongs in the prompt.
		expect(opts.actionPrompt as string).not.toContain('Thread parent event ID')

		expect(vi.mocked(trackCommentResponderResolved)).toHaveBeenCalledWith(
			expect.objectContaining({
				case: 'case_2_driver_fallback',
				resolvedActorId: 'driver-1',
				sourceCommentEventId: 42,
			}),
		)
	})

	it('stands down when another responder already holds the claim for this comment and actor', async () => {
		vi.mocked(claimCommentResponder).mockResolvedValueOnce(false)
		mockResults.selectQueue = [
			[{ actorId: 'human-author', actorType: 'human', data: { content: 'hi', mentions: [] } }],
			[{ driver: 'driver-1' }],
		]

		dispatcher.start()
		await fire(baseEvent({ actor_id: 'human-author' }))

		expect(sessionManager.createSession).not.toHaveBeenCalled()
		expect(logInfo).toHaveBeenCalledWith(
			'Comment fallback stood down: another responder session holds the claim',
			expect.objectContaining({ actor_id: 'driver-1', source_comment_event_id: 42 }),
		)
	})

	it('reports nothing when another copy of the dispatcher holds the claim', async () => {
		vi.mocked(claimCommentResponder).mockResolvedValueOnce(false)
		vi.mocked(getCommentResponderClaimHolder).mockResolvedValueOnce('comment_fallback')
		mockResults.selectQueue = [
			[{ actorId: 'human-author', actorType: 'human', data: { content: 'hi', mentions: [] } }],
			[{ driver: 'driver-1' }],
		]

		dispatcher.start()
		await fire(baseEvent({ actor_id: 'human-author' }))

		expect(sessionManager.createSession).not.toHaveBeenCalled()
		// The copy that holds the claim reports the comment; this one must not report it twice.
		expect(vi.mocked(trackCommentResponderResolved)).not.toHaveBeenCalled()
	})

	it('tells a mentioned agent to reply inside the thread it was triggered by', async () => {
		const agent = buildActor({ type: 'agent' })
		const notification = buildNotification({ targetActorId: agent.id })
		mockResults.selectQueue = [
			// event row lookup — the triggering comment is a reply (parentEventId 7)
			[
				{
					actorId: 'commenter-1',
					data: { mentions: [agent.id], parentEventId: 7, content: 'reply' },
				},
			],
			// parent-author lookup — a different actor, so dispatch is not suppressed
			[{ actorId: 'parent-author-1' }],
			// mentioned-actor lookup
			[{ id: agent.id, type: agent.type }],
		]
		mockResults.insert = [notification]

		dispatcher.start()
		await fire(baseEvent())

		expect(sessionManager.createSession).toHaveBeenCalledOnce()
		const [, opts] = (sessionManager.createSession as ReturnType<typeof vi.fn>).mock.calls[0] as [
			string,
			Record<string, unknown>,
		]
		expect(opts.actionPrompt as string).toContain('Thread parent event ID: 7')
		expect(opts.actionPrompt as string).toContain('parent_event_id: 7')
	})

	it('tells a fallback-dispatched agent to reply inside the triggering thread', async () => {
		mockResults.selectQueue = [
			// event data — a reply (parentEventId 900), no mentions
			[
				{
					actorId: 'human-author',
					data: { content: 'reply', mentions: [], parentEventId: 900 },
				},
			],
			// parent-author lookup
			[{ actorId: 'parent-author-1' }],
			// driver lookup
			[{ driver: 'driver-1' }],
		]

		dispatcher.start()
		await fire(baseEvent({ actor_id: 'human-author' }))

		expect(sessionManager.createSession).toHaveBeenCalledOnce()
		const [, opts] = (sessionManager.createSession as ReturnType<typeof vi.fn>).mock.calls[0] as [
			string,
			Record<string, unknown>,
		]
		expect(opts.actorId).toBe('driver-1')
		expect(opts.actionPrompt as string).toContain('Thread parent event ID: 900')
		expect(opts.actionPrompt as string).toContain('parent_event_id: 900')
	})

	it('driver = author → noop_self_authored with no dispatch (case 0, guard-first)', async () => {
		mockResults.selectQueue = [
			// event data — author is 'human-author'
			[{ actorId: 'human-author', data: { content: 'hi', mentions: [] } }],
			// driver lookup — driver IS the author
			[{ driver: 'human-author' }],
		]

		dispatcher.start()
		await fire(baseEvent({ actor_id: 'human-author' }))

		// Nobody to ping: the object's own driver wrote the comment. The case-0
		// guard resolves before case 2 and case 3 are evaluated, so neither a
		// driver session nor a CoS session is dispatched — and because it returns
		// early, the CoS lookup and the title lookup never run, which is why the
		// select queue above holds only two entries.
		expect(sessionManager.createSession).not.toHaveBeenCalled()

		const resolvedLog = logInfo.mock.calls.find(
			(c) =>
				c[0] === 'Comment responder resolved' &&
				(c[1] as { case?: string })?.case === 'noop_self_authored',
		)
		expect(resolvedLog?.[1]).toMatchObject({
			event_id: '42',
			case: 'noop_self_authored',
			resolved_actor_id: null,
		})

		expect(vi.mocked(trackCommentResponderResolved)).toHaveBeenCalledWith(
			expect.objectContaining({ case: 'noop_self_authored', resolvedActorId: null }),
		)
	})

	it('dispatches to CoS when driver is null (case 3)', async () => {
		mockResults.selectQueue = [
			[{ actorId: 'human-author', data: { content: 'ping', mentions: [] } }],
			// driver lookup — no driver
			[{ driver: null }],
			// CoS routing prompt: title lookup
			// workspace Chief of Staff lookup
			COS_LOOKUP_ROWS,
			[{ title: 'Orphan bet' }],
		]

		dispatcher.start()
		await fire(baseEvent({ actor_id: 'human-author' }))

		expect(sessionManager.createSession).toHaveBeenCalledOnce()
		const [, opts] = (sessionManager.createSession as ReturnType<typeof vi.fn>).mock.calls[0] as [
			string,
			Record<string, unknown>,
		]
		expect(opts.actorId).toBe(COS_ACTOR_ID)
		expect(opts.triggerSource).toBe('comment_fallback')
		expect(opts.sourceCommentEventId).toBe(42)
		// This is the path the "no driver" sentence belongs to — the object
		// genuinely has none, so the routing prompt may say so.
		expect(opts.actionPrompt as string).toContain('has no driver')

		expect(vi.mocked(trackCommentResponderResolved)).toHaveBeenCalledWith(
			expect.objectContaining({ case: 'case_3_cos_fallback', resolvedActorId: COS_ACTOR_ID }),
		)
	})

	it('agent comment with no mention on a driven object → no session, noop_suppressed', async () => {
		mockResults.selectQueue = [
			[
				{
					actorId: 'agent-author',
					actorType: 'agent',
					data: { content: 'done, nothing needed', mentions: [] },
				},
			],
			// A driver is present, but the ladder is never reached to look it up.
			[{ driver: 'driver-1' }],
		]

		dispatcher.start()
		await fire(baseEvent({ actor_id: 'agent-author' }))

		expect(sessionManager.createSession).not.toHaveBeenCalled()
		expect(vi.mocked(trackCommentResponderResolved)).toHaveBeenCalledWith(
			expect.objectContaining({
				case: 'noop_suppressed',
				resolvedActorId: null,
				sourceCommentEventId: 42,
			}),
		)
		const suppressedLog = logInfo.mock.calls.find(
			(c) =>
				c[0] === 'Comment responder resolved' &&
				(c[1] as { case?: string })?.case === 'noop_suppressed',
		)
		expect(suppressedLog?.[1]).toMatchObject({ event_id: '42', resolved_actor_id: null })
	})

	it('agent comment with no mention on a driverless object → no session, noop_suppressed (no CoS wake)', async () => {
		mockResults.selectQueue = [
			[
				{
					actorId: 'agent-author',
					actorType: 'agent',
					data: { content: 'fyi', mentions: [] },
				},
			],
			[{ driver: null }],
			COS_LOOKUP_ROWS,
			[{ title: 'Orphan bet' }],
		]

		dispatcher.start()
		await fire(baseEvent({ actor_id: 'agent-author' }))

		expect(sessionManager.createSession).not.toHaveBeenCalled()
		expect(vi.mocked(trackCommentResponderResolved)).toHaveBeenCalledWith(
			expect.objectContaining({ case: 'noop_suppressed', resolvedActorId: null }),
		)
		expect(vi.mocked(trackCommentResponderResolved)).not.toHaveBeenCalledWith(
			expect.objectContaining({ case: 'case_3_cos_fallback' }),
		)
	})

	it('agent comment WITH an @mention of an agent still starts that agent session', async () => {
		const mentioned = buildActor({ type: 'agent' })
		const notification = buildNotification({
			targetActorId: mentioned.id,
			sourceActorId: 'agent-author',
			type: 'needs_input',
		})
		mockResults.selectQueue = [
			[
				{
					actorId: 'agent-author',
					actorType: 'agent',
					data: { content: 'over to you', mentions: [mentioned.id] },
				},
			],
			[
				{ id: mentioned.id, type: mentioned.type },
				{ id: 'agent-author', type: 'agent' },
			],
		]
		mockResults.insert = [notification]

		dispatcher.start()
		await fire(baseEvent({ actor_id: 'agent-author' }))

		expect(sessionManager.createSession).toHaveBeenCalledOnce()
		const [, params] = (sessionManager.createSession as ReturnType<typeof vi.fn>).mock.calls[0] as [
			string,
			Record<string, unknown>,
		]
		expect(params.actorId).toBe(mentioned.id)
		expect(params.triggerSource).toBe('comment_fallback')
		expect(vi.mocked(trackCommentResponderResolved)).toHaveBeenCalledWith(
			expect.objectContaining({ case: 'case_1_mention' }),
		)
	})

	it('suppresses dispatch when the driver authored the parent comment (loop-safety option a)', async () => {
		mockResults.selectQueue = [
			// event data — has parentEventId, no mentions
			[
				{
					actorId: 'human-author',
					data: { content: 'reply', mentions: [], parentEventId: 8000 },
				},
			],
			// parent-author lookup — the driver authored the parent
			[{ actorId: 'driver-1' }],
			// driver lookup
			[{ driver: 'driver-1' }],
			// the card asker lookup: no decision card in the thread
			[],
			// CoS routing prompt (fell through to case 3): title lookup
			// workspace Chief of Staff lookup
			COS_LOOKUP_ROWS,
			[{ title: 'Some object' }],
		]

		dispatcher.start()
		await fire(baseEvent({ actor_id: 'human-author' }))

		// Driver would loop back on themselves via case 2 → fall through to
		// case 3, which dispatches to CoS. Verify we did NOT dispatch to the
		// driver.
		const dispatchedTo = (sessionManager.createSession as ReturnType<typeof vi.fn>).mock.calls.map(
			(c) => (c[1] as { actorId: string }).actorId,
		)
		expect(dispatchedTo).not.toContain('driver-1')
		expect(dispatchedTo).toContain(COS_ACTOR_ID)

		// The object DOES have a driver — only its parent comment's author is
		// that driver. The routing prompt must not claim otherwise, or CoS goes
		// looking for an owner to assign when one already exists.
		const cosCall = (sessionManager.createSession as ReturnType<typeof vi.fn>).mock.calls.find(
			(c) => (c[1] as { actorId: string }).actorId === COS_ACTOR_ID,
		)
		expect((cosCall?.[1] as { actionPrompt: string }).actionPrompt).not.toContain('has no driver')
	})

	it('skips only the named actor when metadata.suppress_dispatch_actor_ids is set', async () => {
		const bespoke = buildActor({ type: 'agent' })
		const other = buildActor({ type: 'agent' })
		const notification = buildNotification({ targetActorId: other.id })
		mockResults.selectQueue = [
			[
				{
					actorId: 'commenter-1',
					data: {
						content: 'hi',
						mentions: [bespoke.id, other.id],
						metadata: { suppress_dispatch_actor_ids: [bespoke.id] },
					},
				},
			],
			[
				{ id: bespoke.id, type: 'agent' },
				{ id: other.id, type: 'agent' },
			],
		]
		mockResults.insert = [notification]

		dispatcher.start()
		await fire(baseEvent())

		// The suppressed actor gets no generic session; the co-mentioned agent
		// is unaffected.
		const dispatchedTo = (sessionManager.createSession as ReturnType<typeof vi.fn>).mock.calls.map(
			(c) => (c[1] as { actorId: string }).actorId,
		)
		expect(dispatchedTo).not.toContain(bespoke.id)
		expect(dispatchedTo).toContain(other.id)
		expect(vi.mocked(trackCommentResponderResolved)).toHaveBeenCalledWith(
			expect.objectContaining({ case: 'case_1_mention' }),
		)
	})

	it('emits noop_suppressed when every mention is in suppress_dispatch_actor_ids', async () => {
		const bespoke = buildActor({ type: 'agent' })
		mockResults.selectQueue = [
			[
				{
					actorId: 'commenter-1',
					data: {
						content: 'hi',
						mentions: [bespoke.id],
						metadata: { suppress_dispatch_actor_ids: [bespoke.id] },
					},
				},
			],
			[{ id: bespoke.id, type: 'agent' }],
		]

		dispatcher.start()
		await fire(baseEvent())

		expect(sessionManager.createSession).not.toHaveBeenCalled()
		expect(vi.mocked(trackCommentResponderResolved)).toHaveBeenCalledWith(
			expect.objectContaining({ case: 'noop_suppressed', resolvedActorId: null }),
		)
	})

	it('resolves the Chief of Staff per workspace, not from a global id', async () => {
		mockResults.selectQueue = [
			[{ actorId: 'human-author', data: { content: 'how goes?', mentions: [] } }],
			// driver lookup — no driver
			[{ driver: null }],
			// workspace Chief of Staff lookup — a DIFFERENT workspace's CoS
			[{ actorId: 'other-workspace-cos' }],
			[{ title: 'Signup context' }],
		]

		dispatcher.start()
		await fire(baseEvent({ workspace_id: 'ws-2', actor_id: 'human-author' }))

		expect(sessionManager.createSession).toHaveBeenCalledOnce()
		const [workspaceId, opts] = (sessionManager.createSession as ReturnType<typeof vi.fn>).mock
			.calls[0] as [string, Record<string, unknown>]
		expect(workspaceId).toBe('ws-2')
		expect(opts.actorId).toBe('other-workspace-cos')
		expect(vi.mocked(trackCommentResponderResolved)).toHaveBeenCalledWith(
			expect.objectContaining({
				case: 'case_3_cos_fallback',
				resolvedActorId: 'other-workspace-cos',
			}),
		)
	})

	it('emits noop_no_responder when the workspace has no Chief of Staff', async () => {
		mockResults.selectQueue = [
			[{ actorId: 'human-author', data: { content: 'anyone?', mentions: [] } }],
			// driver lookup — no driver
			[{ driver: null }],
			// workspace Chief of Staff lookup — none seeded
			[],
		]

		dispatcher.start()
		await fire(baseEvent({ actor_id: 'human-author' }))

		expect(sessionManager.createSession).not.toHaveBeenCalled()
		expect(vi.mocked(trackCommentResponderResolved)).toHaveBeenCalledWith(
			expect.objectContaining({ case: 'noop_no_responder', resolvedActorId: null }),
		)
	})

	it('reports noop_no_responder when the fallback session fails to launch', async () => {
		;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockRejectedValue(
			new Error('actor does not exist'),
		)
		mockResults.selectQueue = [
			[{ actorId: 'human-author', data: { content: 'ping', mentions: [] } }],
			[{ driver: 'driver-1' }],
		]

		dispatcher.start()
		await fire(baseEvent({ actor_id: 'human-author' }))

		// The dispatch was attempted and failed — the metric must not claim a
		// driver answered this comment.
		expect(vi.mocked(trackCommentResponderResolved)).toHaveBeenCalledWith(
			expect.objectContaining({ case: 'noop_no_responder', resolvedActorId: null }),
		)
	})

	it('logs noop_self_authored when the only fallback target authored the comment (no dispatch)', async () => {
		mockResults.selectQueue = [
			// event data — author is CoS, no mentions
			[{ actorId: COS_ACTOR_ID, data: { content: 'hi', mentions: [] } }],
			// driver lookup — no driver, so we fall to case 3
			[{ driver: null }],
			// workspace Chief of Staff lookup — resolves to the comment author
			COS_LOOKUP_ROWS,
		]

		// Author IS the CoS
		dispatcher.start()
		await fire(baseEvent({ actor_id: COS_ACTOR_ID }))

		expect(sessionManager.createSession).not.toHaveBeenCalled()
		expect(vi.mocked(trackCommentResponderResolved)).toHaveBeenCalledWith(
			expect.objectContaining({ case: 'noop_self_authored', resolvedActorId: null }),
		)
	})

	it('emits case_1_mention on the mention path via comment_responder_resolved', async () => {
		const agent = buildActor({ type: 'agent' })
		const notification = buildNotification({ targetActorId: agent.id })
		mockResults.selectQueue = [
			[{ actorId: 'commenter-1', data: { content: 'hi', mentions: [agent.id] } }],
			[{ id: agent.id, type: agent.type }],
		]
		mockResults.insert = [notification]

		dispatcher.start()
		await fire(baseEvent())

		expect(vi.mocked(trackCommentResponderResolved)).toHaveBeenCalledWith(
			expect.objectContaining({ case: 'case_1_mention', sourceCommentEventId: 42 }),
		)
	})

	it('short-circuits with noop_suppressed when data.metadata.suppress_auto_dispatch is true', async () => {
		// Bespoke-dispatch escape hatch: a caller can stamp this flag on the
		// comment to prevent the resolver from double-dispatching a generic
		// case-2/case-3 session. Fires BEFORE the mention / case-2 / case-3
		// branches so no downstream logic runs.
		mockResults.selectQueue = [
			[
				{
					actorId: 'commenter-1',
					data: {
						content: 'welcome',
						mentions: [],
						metadata: { suppress_auto_dispatch: true },
					},
				},
			],
		]

		dispatcher.start()
		await fire(baseEvent())

		expect(sessionManager.createSession).not.toHaveBeenCalled()
		expect(vi.mocked(trackCommentResponderResolved)).toHaveBeenCalledWith(
			expect.objectContaining({
				case: 'noop_suppressed',
				resolvedActorId: null,
				sourceCommentEventId: 42,
			}),
		)
	})

	it('start() is idempotent — one bridge listener regardless of repeat calls', () => {
		dispatcher.start()
		dispatcher.start()
		expect(bridge.listenerCount('event')).toBe(1)
	})

	it('stop() removes the bridge listener', () => {
		dispatcher.start()
		expect(bridge.listenerCount('event')).toBe(1)
		dispatcher.stop()
		expect(bridge.listenerCount('event')).toBe(0)
	})
})

describe('normalizeMentionsList()', () => {
	it('accepts a string array', () => {
		expect(normalizeMentionsList(['a', 'b'])).toEqual(['a', 'b'])
	})

	it('drops non-string and empty entries', () => {
		expect(normalizeMentionsList(['a', '', null, 42, 'b'])).toEqual(['a', 'b'])
	})

	it('returns empty on non-array input', () => {
		expect(normalizeMentionsList(null)).toEqual([])
		expect(normalizeMentionsList(undefined)).toEqual([])
		expect(normalizeMentionsList('mention')).toEqual([])
	})
})

describe('normalizeParentEventId()', () => {
	it('accepts positive numbers', () => {
		expect(normalizeParentEventId(42)).toBe(42)
	})

	it('accepts numeric strings', () => {
		expect(normalizeParentEventId('42')).toBe(42)
	})

	it('rejects invalid values', () => {
		expect(normalizeParentEventId(0)).toBeNull()
		expect(normalizeParentEventId(-1)).toBeNull()
		expect(normalizeParentEventId('abc')).toBeNull()
		expect(normalizeParentEventId(null)).toBeNull()
		expect(normalizeParentEventId(undefined)).toBeNull()
		expect(normalizeParentEventId(Number.NaN)).toBeNull()
		expect(normalizeParentEventId(Number.POSITIVE_INFINITY)).toBeNull()
	})
})

describe('threadReplyLines()', () => {
	it('returns no lines when the triggering comment was top-level', () => {
		expect(threadReplyLines(null)).toEqual([])
	})

	it('names the thread parent id and the argument that replies into it', () => {
		const prompt = threadReplyLines(7).join('\n')
		expect(prompt).toContain('Thread parent event ID: 7')
		expect(prompt).toContain('parent_event_id: 7')
	})

	it('opens with a blank separator so call sites can spread it unconditionally', () => {
		expect(threadReplyLines(7)[0]).toBe('')
	})
})

describe('buildMentionPrompt()', () => {
	const base = {
		objectId: 'obj-1',
		commenterActorId: 'actor-1',
		content: 'hello',
		notificationId: 'n-1',
		parentEventId: null,
	}

	it('puts the sender line first when one is given', () => {
		const prompt = buildMentionPrompt({ ...base, senderLine: 'Sent by Planner, another agent.' })
		expect(prompt.startsWith('Sent by Planner, another agent.\n\nMentioned in a comment')).toBe(
			true,
		)
	})

	it('opens with a headline that says what the comment is about, so the session has a real title', () => {
		const prompt = buildMentionPrompt(base)
		expect(prompt.startsWith('Mentioned in a comment: "hello"\n\nYou were @mentioned')).toBe(true)
	})
})

describe('isAgentMentionFreeComment()', () => {
	it('is true only for an agent author with no mentions', () => {
		expect(isAgentMentionFreeComment({ actorType: 'agent', mentionCount: 0 })).toBe(true)
		expect(isAgentMentionFreeComment({ actorType: 'agent', mentionCount: 1 })).toBe(false)
		expect(isAgentMentionFreeComment({ actorType: 'human', mentionCount: 0 })).toBe(false)
		expect(isAgentMentionFreeComment({ actorType: null, mentionCount: 0 })).toBe(false)
		expect(isAgentMentionFreeComment({ actorType: undefined, mentionCount: 0 })).toBe(false)
	})
})
