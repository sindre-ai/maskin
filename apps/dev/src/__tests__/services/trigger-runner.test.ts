import { EventEmitter } from 'node:events'
import type { PgEvent, PgNotifyBridge } from '@maskin/realtime'
import { vi } from 'vitest'
import { capturePosthogEvent } from '../../lib/analytics/posthog'
import { LlmCredentialsUnavailableError, PlanCapExceededError } from '../../lib/llm-routing'
import { configureSessionLifecycle } from '../../services/session-lifecycle'
import {
	TriggerRunner,
	calculateBackoffUntil,
	evaluateCondition,
	evaluateConditions,
	getObjectFromData,
	namesLoopIds,
	resolvePath,
} from '../../services/trigger-runner'
import { buildTrigger } from '../factories'
import { createMockSessionManager, createTestContext } from '../setup'

// The 30s event-queue sweep (S3) runs on the fake clock these tests advance and
// would shift results off the positional selectQueue below. Its own coverage is
// the queue-*.test.ts integration tests, against real Postgres.
vi.mock('../../services/trigger-event-queue', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/trigger-event-queue')>()),
	findDueTriggerIds: vi.fn().mockResolvedValue([]),
	findDueBatchTriggerIds: vi.fn().mockResolvedValue([]),
	findDueWorkspaceIds: vi.fn().mockResolvedValue([]),
	sweepQueueRetention: vi.fn().mockResolvedValue(undefined),
}))

// startSession() checks that the agent is a member of the workspace. These tests script the mock DB's selects one by one, so
// the check is stubbed here; it is covered in lib/workspace-scope.test.ts and
// services/session-lifecycle-scope.test.ts.
vi.mock('../../lib/workspace-scope', () => ({
	assertInWorkspace: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn().mockResolvedValue(undefined),
}))

describe('TriggerRunner', () => {
	let runner: TriggerRunner
	let bridge: EventEmitter & PgNotifyBridge
	let sessionManager: ReturnType<typeof createMockSessionManager>
	let mockResults: Record<string, unknown>
	let calls: { inserts: unknown[]; updates: unknown[] }

	beforeEach(() => {
		vi.useFakeTimers()
		bridge = new EventEmitter() as EventEmitter & PgNotifyBridge
		sessionManager = createMockSessionManager()
		const ctx = createTestContext()
		mockResults = ctx.mockResults
		calls = ctx.calls
		configureSessionLifecycle({ db: ctx.db, sessionManager })
		runner = new TriggerRunner(ctx.db, bridge, sessionManager)
		;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
			id: 'session-1',
		})
	})

	afterEach(async () => {
		await runner.stop()
		vi.useRealTimers()
	})

	describe('start()', () => {
		it('registers event listener on bridge', async () => {
			mockResults.select = [] // no cron or reminder triggers
			await runner.start()
			expect(bridge.listenerCount('event')).toBe(2)
		})
	})

	describe('stop()', () => {
		it('clears all intervals and timeouts', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			mockResults.selectQueue = [
				// cron triggers
				[buildTrigger({ type: 'cron', config: { expression: '*/5 * * * *' } })],
				// reminder triggers
				[],
			]
			await runner.start()
			await runner.stop()

			// Advancing time should not create sessions
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			vi.advanceTimersByTime(600_000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('stops croner jobs so they no longer fire', async () => {
			const trigger = buildTrigger({
				type: 'cron',
				config: { expression: '*/1 * * * *' },
			})
			mockResults.selectQueue = [
				[trigger], // cron triggers
				[], // reminder triggers
			]
			mockResults.insert = [{ triggerId: 't1' }]
			await runner.start()

			// Fire once to confirm it works
			await vi.advanceTimersByTimeAsync(60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalledTimes(1)

			// Stop and verify no further fires
			await runner.stop()
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})
	})

	describe('handleEvent()', () => {
		// entity_id must be a real UUID: the runner guards the objects-table
		// hydration probe with a UUID check (objects.id is a uuid column, so a
		// non-UUID probe would raise in Postgres instead of finding no row).
		const baseEvent: PgEvent = {
			workspace_id: 'ws-1',
			entity_type: 'task',
			entity_id: 'a4f1c9d2-3b58-4e07-9c26-8f5d0a7b1e43',
			action: 'created',
			actor_id: 'actor-1',
			event_id: 'evt-1',
		}

		beforeEach(async () => {
			mockResults.selectQueue = [
				[], // cron triggers (empty for start)
				[], // reminder triggers (empty for start)
			]
			await runner.start()
		})

		it('fires matching trigger and creates session', async () => {
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: { entity_type: 'task', action: 'created' },
			})
			mockResults.select = [trigger]
			mockResults.insert = [{ triggerId: 't1' }] // event insert

			bridge.emit('event', baseEvent)
			await vi.advanceTimersByTimeAsync(0) // flush microtasks

			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it("reads a workspace's event triggers once, until a trigger event clears them", async () => {
			;(runner as unknown as { eventTriggerCacheTtlMs: number }).eventTriggerCacheTtlMs = 60_000
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: { entity_type: 'task', action: 'created' },
			})
			mockResults.select = [trigger]
			mockResults.insert = [{ triggerId: 't1' }]
			const create = sessionManager.createSession as ReturnType<typeof vi.fn>

			bridge.emit('event', baseEvent)
			await vi.advanceTimersByTimeAsync(0)
			expect(create).toHaveBeenCalledTimes(1)

			// The rows are gone from the database, but the second event still sees the cached trigger.
			mockResults.select = []
			bridge.emit('event', { ...baseEvent, event_id: 'evt-2' })
			await vi.advanceTimersByTimeAsync(0)
			expect(create).toHaveBeenCalledTimes(2)

			// A trigger event for the workspace clears the cache, so the next event re-reads.
			bridge.emit('event', {
				...baseEvent,
				entity_type: 'trigger',
				entity_id: trigger.id,
				action: 'updated',
				event_id: 'evt-3',
			})
			await vi.advanceTimersByTimeAsync(0)
			bridge.emit('event', { ...baseEvent, event_id: 'evt-4' })
			await vi.advanceTimersByTimeAsync(0)
			expect(create).toHaveBeenCalledTimes(2)
		})

		it("hands the trigger's model to the session it starts, and nothing when it names none", async () => {
			const withModel = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: { entity_type: 'task', action: 'created', model: 'claude-haiku-4-5-20251001' },
			})
			mockResults.select = [withModel]
			mockResults.insert = [{ triggerId: 't1' }]
			bridge.emit('event', baseEvent)
			await vi.advanceTimersByTimeAsync(0)

			const create = sessionManager.createSession as ReturnType<typeof vi.fn>
			expect(create).toHaveBeenCalledOnce()
			expect(create.mock.calls[0][1].config.requested_model).toEqual({
				model: 'claude-haiku-4-5-20251001',
				source: 'trigger',
			})

			create.mockClear()
			const without = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: { entity_type: 'task', action: 'created' },
			})
			mockResults.select = [without]
			bridge.emit('event', { ...baseEvent, event_id: 'evt-2' })
			await vi.advanceTimersByTimeAsync(0)

			expect(create).toHaveBeenCalledOnce()
			expect(create.mock.calls[0][1].config?.requested_model).toBeUndefined()
		})

		it('passes event.data through to the action prompt', async () => {
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: { entity_type: 'gmail.message', action: 'received' },
				actionPrompt: 'Read the gmail thread referenced in the event',
			})
			const eventData = { threadId: '19e410381018bd93', messageId: 'msg-abc' }
			mockResults.selectQueue = [
				[trigger], // matching triggers
				[{ data: eventData }], // fetchEventData
			]
			mockResults.insert = [{ triggerId: 't1' }]

			bridge.emit('event', {
				...baseEvent,
				entity_type: 'gmail.message',
				action: 'received',
				entity_id: 'gmail-entity-1',
			} satisfies PgEvent)
			await vi.advanceTimersByTimeAsync(0)

			expect(sessionManager.createSession).toHaveBeenCalledOnce()
			const [, opts] = (sessionManager.createSession as ReturnType<typeof vi.fn>).mock.calls[0]
			expect(opts.actionPrompt).toContain('19e410381018bd93')
			expect(opts.actionPrompt).toContain('msg-abc')
			expect(opts.actionPrompt).toContain('"data":')
		})

		it('does not fire when entity_type mismatches', async () => {
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: { entity_type: 'insight', action: 'created' },
			})
			mockResults.select = [trigger]

			bridge.emit('event', baseEvent)
			await vi.advanceTimersByTimeAsync(0)

			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('does not fire when action mismatches', async () => {
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: { entity_type: 'task', action: 'updated' },
			})
			mockResults.select = [trigger]

			bridge.emit('event', baseEvent)
			await vi.advanceTimersByTimeAsync(0)

			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('does not fire when filter mismatches', async () => {
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: { entity_type: 'task', action: 'created', filter: { priority: 'high' } },
			})
			mockResults.selectQueue = [
				[trigger], // matching triggers
				[{ data: { priority: 'low' } }], // fetchEventData
			]

			bridge.emit('event', baseEvent)
			await vi.advanceTimersByTimeAsync(0)

			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('fires on matching status transition', async () => {
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: {
					entity_type: 'task',
					action: 'updated',
					from_status: 'todo',
					to_status: 'in_progress',
				},
			})
			mockResults.selectQueue = [
				[trigger], // matching triggers
				[{ data: { previous: { status: 'todo' }, updated: { status: 'in_progress' } } }], // fetchEventData
			]
			mockResults.insert = [{ triggerId: 't1' }]

			const event: PgEvent = {
				...baseEvent,
				action: 'updated',
			}
			bridge.emit('event', event)
			await vi.advanceTimersByTimeAsync(0)

			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('fetches event data from DB when trigger has filter conditions', async () => {
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: { entity_type: 'task', action: 'created', filter: { priority: 'high' } },
			})
			mockResults.selectQueue = [
				[trigger], // matching triggers
				[{ data: { priority: 'high' } }], // fetchEventData from DB
			]
			mockResults.insert = [{ triggerId: 't1' }]

			bridge.emit('event', baseEvent)
			await vi.advanceTimersByTimeAsync(0)

			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('skips trigger when event data cannot be fetched from DB', async () => {
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: { entity_type: 'task', action: 'created', filter: { priority: 'high' } },
			})
			mockResults.selectQueue = [
				[trigger], // matching triggers
				[], // fetchEventData returns no row
			]

			bridge.emit('event', baseEvent)
			await vi.advanceTimersByTimeAsync(0)

			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('fires status_changed trigger when filter matches data.updated', async () => {
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: { entity_type: 'task', action: 'status_changed', filter: { driver: 'actor-abc' } },
			})
			mockResults.selectQueue = [
				[trigger],
				[
					{
						data: {
							previous: { status: 'todo', driver: 'actor-abc' },
							updated: { status: 'in_progress', driver: 'actor-abc' },
						},
					},
				],
			]
			mockResults.insert = [{ triggerId: 't1' }]

			bridge.emit('event', { ...baseEvent, action: 'status_changed' })
			await vi.advanceTimersByTimeAsync(0)

			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('does not fire status_changed trigger when filter does not match data.updated', async () => {
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: { entity_type: 'task', action: 'status_changed', filter: { driver: 'actor-abc' } },
			})
			mockResults.selectQueue = [
				[trigger],
				[
					{
						data: {
							previous: { status: 'todo', driver: 'actor-xyz' },
							updated: { status: 'in_progress', driver: 'actor-xyz' },
						},
					},
				],
			]

			bridge.emit('event', { ...baseEvent, action: 'status_changed' })
			await vi.advanceTimersByTimeAsync(0)

			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		describe('driver condition', () => {
			const driverCondition = [{ field: 'driver', operator: 'equals', value: 'actor-abc' }]
			const driverTrigger = (action: string) =>
				buildTrigger({
					workspaceId: 'ws-1',
					type: 'event',
					config: { entity_type: 'task', action, conditions: driverCondition },
				})

			it('fires on created when the new item has that driver', async () => {
				mockResults.selectQueue = [
					[driverTrigger('created')],
					[{ data: { status: 'todo', driver: 'actor-abc' } }],
				]
				mockResults.insert = [{ triggerId: 't1' }]

				bridge.emit('event', baseEvent)
				await vi.advanceTimersByTimeAsync(0)

				expect(sessionManager.createSession).toHaveBeenCalled()
			})

			it('does not fire on created when the driver differs', async () => {
				mockResults.selectQueue = [
					[driverTrigger('created')],
					[{ data: { status: 'todo', driver: 'actor-xyz' } }],
				]

				bridge.emit('event', baseEvent)
				await vi.advanceTimersByTimeAsync(0)

				expect(sessionManager.createSession).not.toHaveBeenCalled()
			})

			it('fires on updated when the item has that driver', async () => {
				mockResults.selectQueue = [
					[driverTrigger('updated')],
					[
						{
							data: {
								previous: { status: 'todo', driver: 'actor-abc' },
								updated: { status: 'todo', driver: 'actor-abc' },
							},
						},
					],
				]
				mockResults.insert = [{ triggerId: 't1' }]

				bridge.emit('event', { ...baseEvent, action: 'updated' })
				await vi.advanceTimersByTimeAsync(0)

				expect(sessionManager.createSession).toHaveBeenCalled()
			})

			it('does not fire on updated when the driver differs', async () => {
				mockResults.selectQueue = [
					[driverTrigger('updated')],
					[
						{
							data: {
								previous: { status: 'todo', driver: 'actor-xyz' },
								updated: { status: 'todo', driver: 'actor-xyz' },
							},
						},
					],
				]

				bridge.emit('event', { ...baseEvent, action: 'updated' })
				await vi.advanceTimersByTimeAsync(0)

				expect(sessionManager.createSession).not.toHaveBeenCalled()
			})

			it('fires on status_changed when the item has that driver', async () => {
				mockResults.selectQueue = [
					[driverTrigger('status_changed')],
					[
						{
							data: {
								previous: { status: 'todo', driver: 'actor-abc' },
								updated: { status: 'in_progress', driver: 'actor-abc' },
							},
						},
					],
				]
				mockResults.insert = [{ triggerId: 't1' }]

				bridge.emit('event', { ...baseEvent, action: 'status_changed' })
				await vi.advanceTimersByTimeAsync(0)

				expect(sessionManager.createSession).toHaveBeenCalled()
			})

			it('does not fire on status_changed when the driver differs', async () => {
				mockResults.selectQueue = [
					[driverTrigger('status_changed')],
					[
						{
							data: {
								previous: { status: 'todo', driver: 'actor-xyz' },
								updated: { status: 'in_progress', driver: 'actor-xyz' },
							},
						},
					],
				]

				bridge.emit('event', { ...baseEvent, action: 'status_changed' })
				await vi.advanceTimersByTimeAsync(0)

				expect(sessionManager.createSession).not.toHaveBeenCalled()
			})

			it('fires on commented when the commented item has that driver', async () => {
				mockResults.selectQueue = [
					[driverTrigger('commented')],
					[{ data: { content: 'hi' } }], // fetchEventData
					[{ id: baseEvent.entity_id, type: 'task', driver: 'actor-abc' }], // target object row
				]
				mockResults.insert = [{ triggerId: 't1' }]

				bridge.emit('event', { ...baseEvent, action: 'commented' })
				await vi.advanceTimersByTimeAsync(0)

				expect(sessionManager.createSession).toHaveBeenCalled()
			})

			it('does not fire on commented when the commented item has another driver', async () => {
				mockResults.selectQueue = [
					[driverTrigger('commented')],
					[{ data: { content: 'hi' } }],
					[{ id: baseEvent.entity_id, type: 'task', driver: 'actor-xyz' }],
				]

				bridge.emit('event', { ...baseEvent, action: 'commented' })
				await vi.advanceTimersByTimeAsync(0)

				expect(sessionManager.createSession).not.toHaveBeenCalled()
			})
		})

		describe('flow membership condition', () => {
			const loopA = 'a1a1a1a1-1111-4111-8111-111111111111'
			const loopB = 'b2b2b2b2-2222-4222-8222-222222222222'
			const memberOf = (id: string) => [{ field: 'loop_ids', operator: 'contains', value: id }]
			const loopTrigger = (conditions: unknown[]) =>
				buildTrigger({
					workspaceId: 'ws-1',
					type: 'event',
					config: { entity_type: 'task', action: 'status_changed', conditions },
				})
			const statusChanged = {
				data: {
					previous: { status: 'new' },
					updated: { status: 'qualified' },
				},
			}

			it('fires when the item is in the flow', async () => {
				mockResults.selectQueue = [
					[loopTrigger(memberOf(loopA))],
					[statusChanged],
					[{ sourceId: loopA }, { sourceId: loopB }], // in_loop edges
				]
				mockResults.insert = [{ triggerId: 't1' }]

				bridge.emit('event', { ...baseEvent, action: 'status_changed' })
				await vi.advanceTimersByTimeAsync(0)

				expect(sessionManager.createSession).toHaveBeenCalled()
			})

			it('does not fire when the item is only in another flow', async () => {
				mockResults.selectQueue = [
					[loopTrigger(memberOf(loopA))],
					[statusChanged],
					[{ sourceId: loopB }],
				]

				bridge.emit('event', { ...baseEvent, action: 'status_changed' })
				await vi.advanceTimersByTimeAsync(0)

				expect(sessionManager.createSession).not.toHaveBeenCalled()
			})

			it('does not fire when the item has no flow edge', async () => {
				mockResults.selectQueue = [[loopTrigger(memberOf(loopA))], [statusChanged], []]

				bridge.emit('event', { ...baseEvent, action: 'status_changed' })
				await vi.advanceTimersByTimeAsync(0)

				expect(sessionManager.createSession).not.toHaveBeenCalled()
			})

			it('fires with is_not_set when the item is in no flow', async () => {
				mockResults.selectQueue = [
					[loopTrigger([{ field: 'loop_ids', operator: 'is_not_set' }])],
					[statusChanged],
					[],
				]
				mockResults.insert = [{ triggerId: 't1' }]

				bridge.emit('event', { ...baseEvent, action: 'status_changed' })
				await vi.advanceTimersByTimeAsync(0)

				expect(sessionManager.createSession).toHaveBeenCalled()
			})

			it('does not fire with is_not_set when the item is in a flow', async () => {
				mockResults.selectQueue = [
					[loopTrigger([{ field: 'loop_ids', operator: 'is_not_set' }])],
					[statusChanged],
					[{ sourceId: loopA }],
				]

				bridge.emit('event', { ...baseEvent, action: 'status_changed' })
				await vi.advanceTimersByTimeAsync(0)

				expect(sessionManager.createSession).not.toHaveBeenCalled()
			})
		})

		describe("item's driver target", () => {
			const driverA = 'a1111111-1111-4111-8111-111111111111'
			const driverB = 'b2222222-2222-4222-8222-222222222222'
			const placeholder = 'c3333333-3333-4333-8333-333333333333'
			const agentRow = [{ type: 'agent' }]
			const driverTrigger = (action: string) =>
				buildTrigger({
					workspaceId: 'ws-1',
					type: 'event',
					targetActorId: placeholder,
					config: { entity_type: 'task', action, target: 'item_driver' },
				})
			const startedActorIds = () =>
				(sessionManager.createSession as ReturnType<typeof vi.fn>).mock.calls.map(
					([, params]) => params.actorId,
				)
			const skippedEvents = () =>
				(calls.inserts as { action?: string }[]).filter((row) => row.action === 'trigger_skipped')

			it('starts the driver of the new item on created', async () => {
				mockResults.selectQueue = [
					[driverTrigger('created')],
					[{ data: { status: 'todo', driver: driverA } }],
					agentRow,
				]
				mockResults.insert = [{ triggerId: 't1' }]

				bridge.emit('event', baseEvent)
				await vi.advanceTimersByTimeAsync(0)

				expect(startedActorIds()).toEqual([driverA])
			})

			it('starts the driver of the item on updated', async () => {
				mockResults.selectQueue = [
					[driverTrigger('updated')],
					[
						{
							data: {
								previous: { status: 'todo', driver: driverB },
								updated: { status: 'todo', driver: driverA },
							},
						},
					],
					agentRow,
				]
				mockResults.insert = [{ triggerId: 't1' }]

				bridge.emit('event', { ...baseEvent, action: 'updated' })
				await vi.advanceTimersByTimeAsync(0)

				expect(startedActorIds()).toEqual([driverA])
			})

			it('starts the driver of the item on status_changed', async () => {
				mockResults.selectQueue = [
					[driverTrigger('status_changed')],
					[
						{
							data: {
								previous: { status: 'backlog', driver: driverA },
								updated: { status: 'todo', driver: driverA },
							},
						},
					],
					agentRow,
				]
				mockResults.insert = [{ triggerId: 't1' }]

				bridge.emit('event', { ...baseEvent, action: 'status_changed' })
				await vi.advanceTimersByTimeAsync(0)

				expect(startedActorIds()).toEqual([driverA])
			})

			it('starts the driver of the commented item on commented', async () => {
				mockResults.selectQueue = [
					[driverTrigger('commented')],
					[{ data: { content: 'hi' } }], // fetchEventData
					[{ id: baseEvent.entity_id, type: 'task', driver: driverA }], // target object row
					agentRow,
				]
				mockResults.insert = [{ triggerId: 't1' }]

				bridge.emit('event', { ...baseEvent, action: 'commented' })
				await vi.advanceTimersByTimeAsync(0)

				expect(startedActorIds()).toEqual([driverA])
			})

			it('starts nobody, and skips with a reason, when the item has no driver', async () => {
				mockResults.selectQueue = [
					[driverTrigger('created')],
					[{ data: { status: 'todo', driver: null } }],
				]
				mockResults.insert = [{ triggerId: 't1' }]

				bridge.emit('event', baseEvent)
				await vi.advanceTimersByTimeAsync(0)

				expect(sessionManager.createSession).not.toHaveBeenCalled()
				expect(skippedEvents()).toEqual([
					expect.objectContaining({
						action: 'trigger_skipped',
						data: expect.objectContaining({ reason: 'item_has_no_driver' }),
					}),
				])
			})

			it('starts nobody when a person drives the item', async () => {
				mockResults.selectQueue = [
					[driverTrigger('created')],
					[{ data: { status: 'todo', driver: driverA } }],
					[{ type: 'human' }],
				]
				mockResults.insert = [{ triggerId: 't1' }]

				bridge.emit('event', baseEvent)
				await vi.advanceTimersByTimeAsync(0)

				expect(sessionManager.createSession).not.toHaveBeenCalled()
				expect(skippedEvents()).toEqual([
					expect.objectContaining({
						data: expect.objectContaining({ reason: 'item_driver_not_agent' }),
					}),
				])
			})

			it('follows a driver change between two events', async () => {
				const trigger = driverTrigger('updated')
				const snapshot = (driver: string) => ({
					data: { previous: { driver }, updated: { status: 'todo', driver } },
				})
				mockResults.insert = [{ triggerId: 't1' }]

				mockResults.selectQueue = [[trigger], [snapshot(driverA)], agentRow]
				bridge.emit('event', { ...baseEvent, action: 'updated', event_id: 'evt-1' })
				await vi.advanceTimersByTimeAsync(0)

				mockResults.selectQueue = [[trigger], [snapshot(driverB)], agentRow]
				bridge.emit('event', { ...baseEvent, action: 'updated', event_id: 'evt-2' })
				await vi.advanceTimersByTimeAsync(0)

				expect(startedActorIds()).toEqual([driverA, driverB])
			})

			it('leaves a trigger with a fixed agent on that agent', async () => {
				mockResults.selectQueue = [
					[
						buildTrigger({
							workspaceId: 'ws-1',
							targetActorId: placeholder,
							config: { entity_type: 'task', action: 'created' },
						}),
					],
				]
				mockResults.insert = [{ triggerId: 't1' }]

				bridge.emit('event', baseEvent)
				await vi.advanceTimersByTimeAsync(0)

				expect(startedActorIds()).toEqual([placeholder])
			})
		})

		it('does not fire or throw when filter uses dotted path and intermediate is null', async () => {
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: {
					entity_type: 'task',
					action: 'status_changed',
					filter: { 'metadata.decision_type': 'ux' },
				},
			})
			mockResults.selectQueue = [
				[trigger],
				[
					{
						data: {
							previous: { status: 'todo', metadata: null },
							updated: { status: 'in_progress', metadata: null },
						},
					},
				],
			]

			bridge.emit('event', { ...baseEvent, action: 'status_changed' })
			await vi.advanceTimersByTimeAsync(0)

			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('fires created trigger with filter — regression guard', async () => {
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: { entity_type: 'relationship', action: 'created', filter: { type: 'informs' } },
			})
			mockResults.selectQueue = [
				[trigger],
				[{ data: { id: 'rel-1', type: 'informs', sourceId: 'obj-1', targetId: 'obj-2' } }],
			]
			mockResults.insert = [{ triggerId: 't1' }]

			bridge.emit('event', { ...baseEvent, action: 'created', entity_type: 'relationship' })
			await vi.advanceTimersByTimeAsync(0)

			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('fires status_changed trigger on a new {changes} shape event by hydrating current from the objects table', async () => {
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: {
					entity_type: 'task',
					action: 'status_changed',
					from_status: 'todo',
					to_status: 'in_progress',
				},
			})
			mockResults.selectQueue = [
				[trigger], // matching triggers
				// fetchEventData → new {changes} shape, no previous/updated snapshot
				[{ data: { changes: [{ field: 'status', old: 'todo', new: 'in_progress' }] } }],
				// hydrated current row from `objects`
				[{ status: 'in_progress', driver: null, metadata: null }],
			]
			mockResults.insert = [{ triggerId: 't1' }]

			bridge.emit('event', { ...baseEvent, action: 'status_changed' })
			await vi.advanceTimersByTimeAsync(0)

			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('fires status_changed trigger for a CUSTOM object type by hydrating from the objects table', async () => {
			// Workspaces define their own object types (extensions) — loop steps
			// filtering on a custom type's status must hydrate the current row the
			// same way built-in types do. Regression guard for the removed
			// ['bet','task','insight'] allow-list.
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: {
					entity_type: 'lead',
					action: 'status_changed',
					filter: { status: 'qualified' },
				},
			})
			mockResults.selectQueue = [
				[trigger], // matching triggers
				// fetchEventData → new {changes} shape, no previous/updated snapshot
				[{ data: { changes: [{ field: 'status', old: 'new', new: 'qualified' }] } }],
				// hydrated current row from `objects` — a custom-typed object
				[{ type: 'lead', status: 'qualified', driver: null, metadata: null }],
			]
			mockResults.insert = [{ triggerId: 't1' }]

			bridge.emit('event', { ...baseEvent, entity_type: 'lead', action: 'status_changed' })
			await vi.advanceTimersByTimeAsync(0)

			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('does not fire on new {changes} event when the object row is missing', async () => {
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: {
					entity_type: 'task',
					action: 'status_changed',
					from_status: 'todo',
					to_status: 'in_progress',
				},
			})
			mockResults.selectQueue = [
				[trigger],
				[{ data: { changes: [{ field: 'status', old: 'todo', new: 'in_progress' }] } }],
				[], // objects table lookup — row not found
			]

			bridge.emit('event', { ...baseEvent, action: 'status_changed' })
			await vi.advanceTimersByTimeAsync(0)

			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('fires status_changed trigger only when both to_status and filter match', async () => {
			const trigger = buildTrigger({
				workspaceId: 'ws-1',
				type: 'event',
				config: {
					entity_type: 'task',
					action: 'status_changed',
					to_status: 'in_progress',
					filter: { driver: 'actor-abc' },
				},
			})
			// Both conditions match
			mockResults.selectQueue = [
				[trigger],
				[
					{
						data: {
							previous: { status: 'todo', driver: 'actor-abc' },
							updated: { status: 'in_progress', driver: 'actor-abc' },
						},
					},
				],
			]
			mockResults.insert = [{ triggerId: 't1' }]

			bridge.emit('event', { ...baseEvent, action: 'status_changed' })
			await vi.advanceTimersByTimeAsync(0)

			expect(sessionManager.createSession).toHaveBeenCalled()
		})
	})

	describe('cron scheduling', () => {
		it('fires cron trigger at correct interval', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = buildTrigger({
				type: 'cron',
				config: { expression: '*/5 * * * *' },
			})
			mockResults.selectQueue = [
				[trigger], // cron triggers
				[], // reminder triggers
			]
			mockResults.insert = [{ triggerId: 't1' }]
			await runner.start()

			await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it("hands the trigger's model to the cron session", async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = buildTrigger({
				type: 'cron',
				config: { expression: '*/5 * * * *', model: 'claude-haiku-4-5-20251001' },
			})
			mockResults.selectQueue = [[trigger], []]
			mockResults.insert = [{ triggerId: 't1' }]
			await runner.start()

			await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

			const [, opts] = (sessionManager.createSession as ReturnType<typeof vi.fn>).mock.calls[0]
			expect(opts.config.requested_model).toEqual({
				model: 'claude-haiku-4-5-20251001',
				source: 'trigger',
			})
		})

		it('fires daily cron at the correct time', async () => {
			vi.setSystemTime(new Date('2026-01-01T08:59:00Z'))
			const trigger = buildTrigger({
				type: 'cron',
				config: { expression: '0 9 * * *' },
			})
			mockResults.selectQueue = [[trigger], []]
			mockResults.insert = [{ triggerId: 't1' }]
			await runner.start()

			// Should NOT have fired yet (still before 9:00)
			await vi.advanceTimersByTimeAsync(30_000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()

			// Advance to 9:00 AM
			await vi.advanceTimersByTimeAsync(30_000)
			expect(sessionManager.createSession).toHaveBeenCalledTimes(1)
		})

		it('fires weekday-only cron on correct days', async () => {
			// 2026-01-01 is a Thursday
			vi.setSystemTime(new Date('2026-01-01T08:00:00Z'))
			const trigger = buildTrigger({
				type: 'cron',
				config: { expression: '30 8 * * 1-5' },
			})
			mockResults.selectQueue = [[trigger], []]
			mockResults.insert = [{ triggerId: 't1' }]
			await runner.start()

			// Advance 30 minutes to 8:30 — Thursday is a weekday, should fire
			await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalledTimes(1)
		})

		it('handles invalid cron expression gracefully', async () => {
			const trigger = buildTrigger({
				type: 'cron',
				config: { expression: 'not-a-cron' },
			})
			mockResults.selectQueue = [[trigger], []]
			await runner.start()

			// Should not throw, should not create a session
			await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('skips session creation on a zero-row scope pass', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = buildTrigger({
				type: 'cron',
				workspaceId: 'ws-1',
				config: {
					expression: '*/5 * * * *',
					scope: {
						entity_type: 'knowledge',
						metadata_eq: { doc_type: 'profile' },
						metadata_before_now: 'review_by',
					},
				},
			})
			mockResults.selectQueue = [
				[trigger], // cron triggers on load
				[], // reminder triggers on load
				[], // scope query — 0 matches
			]
			const insertSpy = vi.fn().mockReturnValue({
				values: vi.fn().mockResolvedValue(undefined),
			})
			mockResults.insert = insertSpy as unknown as unknown[]
			await runner.start()

			await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		describe('skip_when_idle', () => {
			const idleTrigger = () =>
				buildTrigger({
					type: 'cron',
					workspaceId: 'ws-1',
					config: { expression: '*/5 * * * *', skip_when_idle: true },
				})

			it('skips the tick when no person acted since the last run', async () => {
				vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
				mockResults.selectQueue = [
					[idleTrigger()], // cron triggers on load
					[], // reminder triggers on load
					[], // trigger_cooldowns on load
					[], // workspace_suppressions on load
					[{ createdAt: new Date('2025-12-31T09:00:00Z') }], // last trigger_fired
					[], // human-authored events since then
					[], // person-started sessions since then
				]
				mockResults.insert = [{ triggerId: 't1' }]
				await runner.start()

				await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

				expect(sessionManager.createSession).not.toHaveBeenCalled()
			})

			it('fires when a person made a change since the last run', async () => {
				vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
				mockResults.selectQueue = [
					[idleTrigger()],
					[],
					[],
					[],
					[{ createdAt: new Date('2025-12-31T09:00:00Z') }], // last trigger_fired
					[{ id: 42 }], // a human-authored event since then
				]
				mockResults.insert = [{ triggerId: 't1' }]
				await runner.start()

				await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

				expect(sessionManager.createSession).toHaveBeenCalledOnce()
			})

			it('fires when a person started a session since the last run', async () => {
				vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
				mockResults.selectQueue = [
					[idleTrigger()],
					[],
					[],
					[],
					[{ createdAt: new Date('2025-12-31T09:00:00Z') }],
					[], // no human-authored events
					[{ id: 'session-9' }], // but a person-started session
				]
				mockResults.insert = [{ triggerId: 't1' }]
				await runner.start()

				await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

				expect(sessionManager.createSession).toHaveBeenCalledOnce()
			})

			it('does not apply the guard unless the flag is set', async () => {
				vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
				mockResults.selectQueue = [
					[
						buildTrigger({
							type: 'cron',
							workspaceId: 'ws-1',
							config: { expression: '*/5 * * * *' },
						}),
					],
					[],
					[],
					[],
				]
				mockResults.insert = [{ triggerId: 't1' }]
				await runner.start()

				await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

				expect(sessionManager.createSession).toHaveBeenCalledOnce()
			})
		})

		it('fires and appends scope matches to the action prompt when the scope is non-empty', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = buildTrigger({
				type: 'cron',
				workspaceId: 'ws-1',
				actionPrompt: 'Sweep stale profiles',
				config: {
					expression: '*/5 * * * *',
					scope: {
						entity_type: 'knowledge',
						metadata_eq: { doc_type: 'profile' },
						metadata_before_now: 'review_by',
					},
				},
			})
			const match = { id: 'kn-1', title: 'About this company' }
			mockResults.selectQueue = [
				[trigger], // cron triggers on load
				[], // reminder triggers on load
				[], // trigger_cooldowns on load (S1 — persistent cooldown store)
				[], // workspace_suppressions on load (S1)
				[match], // scope query — 1 match
			]
			mockResults.insert = [{ triggerId: 't1' }]
			await runner.start()

			await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

			expect(sessionManager.createSession).toHaveBeenCalledOnce()
			const [, opts] = (sessionManager.createSession as ReturnType<typeof vi.fn>).mock.calls[0]
			expect(opts.actionPrompt).toContain('Sweep stale profiles')
			expect(opts.actionPrompt).toContain('kn-1')
			expect(opts.actionPrompt).toContain('About this company')
			expect(opts.actionPrompt).toContain('Scope matches:')
		})
	})

	describe('reminder scheduling', () => {
		it('fires reminder and auto-disables', async () => {
			const scheduledAt = new Date(Date.now() + 10_000).toISOString()
			const trigger = buildTrigger({
				type: 'reminder',
				config: { scheduled_at: scheduledAt },
			})
			mockResults.selectQueue = [
				[], // cron triggers
				[trigger], // reminder triggers
				[], // trigger_cooldowns on load
				[], // workspace_suppressions on load
				[trigger], // the row re-read at fire time
			]
			mockResults.insert = [{ triggerId: 't1' }]
			await runner.start()

			await vi.advanceTimersByTimeAsync(10_000)

			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it("hands the trigger's model to the reminder session", async () => {
			const scheduledAt = new Date(Date.now() + 10_000).toISOString()
			const trigger = buildTrigger({
				type: 'reminder',
				config: { scheduled_at: scheduledAt, model: 'claude-haiku-4-5-20251001' },
			})
			mockResults.selectQueue = [[], [trigger], [], [], [trigger]]
			mockResults.insert = [{ triggerId: 't1' }]
			await runner.start()

			await vi.advanceTimersByTimeAsync(10_000)

			const [, opts] = (sessionManager.createSession as ReturnType<typeof vi.fn>).mock.calls[0]
			expect(opts.config.requested_model).toEqual({
				model: 'claude-haiku-4-5-20251001',
				source: 'trigger',
			})
		})

		it('does not fire a reminder set more than 24.8 days out until its real time', async () => {
			const thirtyDays = 30 * 24 * 60 * 60 * 1000
			const scheduledAt = new Date(Date.now() + thirtyDays).toISOString()
			const trigger = buildTrigger({
				type: 'reminder',
				config: { scheduled_at: scheduledAt },
			})
			mockResults.selectQueue = [
				[], // cron triggers
				[trigger], // reminder triggers
				[], // trigger_cooldowns on load
				[], // workspace_suppressions on load
				[trigger], // the row re-read at fire time
			]
			mockResults.insert = [{ triggerId: 't1' }]
			await runner.start()

			// Past the setTimeout ceiling (2^31-1 ms): the clamped timer re-arms, it does not fire.
			await vi.advanceTimersByTimeAsync(2_147_483_647 + 1_000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()

			await vi.advanceTimersByTimeAsync(thirtyDays - 2_147_483_647)
			expect(sessionManager.createSession).toHaveBeenCalledOnce()
		})
	})

	describe('hot-reload via events', () => {
		it('schedules a new cron trigger when created event arrives', async () => {
			// Start with no triggers
			mockResults.selectQueue = [[], []]
			await runner.start()

			const trigger = buildTrigger({
				type: 'cron',
				config: { expression: '*/1 * * * *' },
				enabled: true,
			})

			// Mock DB to return the new trigger when fetched
			mockResults.selectQueue = [[trigger]]
			mockResults.insert = [{ triggerId: 't1' }]

			bridge.emit('event', {
				workspace_id: trigger.workspaceId,
				actor_id: trigger.createdBy,
				action: 'created',
				entity_type: 'trigger',
				entity_id: trigger.id,
				event_id: 'evt-1',
			} satisfies PgEvent)

			// Let the async handler run
			await vi.advanceTimersByTimeAsync(0)

			// Advance 60s to hit the cron schedule
			await vi.advanceTimersByTimeAsync(60 * 1000)

			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('stops a cron trigger when updated to disabled', async () => {
			const trigger = buildTrigger({
				type: 'cron',
				config: { expression: '*/1 * * * *' },
				enabled: true,
			})
			mockResults.selectQueue = [[trigger], []]
			mockResults.insert = [{ triggerId: 't1' }]
			await runner.start()

			// Verify it fires
			await vi.advanceTimersByTimeAsync(60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalledTimes(1)
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()

			// Now disable via update event
			const disabled = { ...trigger, enabled: false }
			mockResults.selectQueue = [[disabled]]

			bridge.emit('event', {
				workspace_id: trigger.workspaceId,
				actor_id: trigger.createdBy,
				action: 'updated',
				entity_type: 'trigger',
				entity_id: trigger.id,
				event_id: 'evt-2',
			} satisfies PgEvent)

			await vi.advanceTimersByTimeAsync(0)

			// Should not fire again
			await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('stops a cron trigger when deleted event arrives', async () => {
			const trigger = buildTrigger({
				type: 'cron',
				config: { expression: '*/1 * * * *' },
				enabled: true,
			})
			mockResults.selectQueue = [[trigger], []]
			mockResults.insert = [{ triggerId: 't1' }]
			await runner.start()

			// Verify it fires
			await vi.advanceTimersByTimeAsync(60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalledTimes(1)
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()

			bridge.emit('event', {
				workspace_id: trigger.workspaceId,
				actor_id: trigger.createdBy,
				action: 'deleted',
				entity_type: 'trigger',
				entity_id: trigger.id,
				event_id: 'evt-3',
			} satisfies PgEvent)

			await vi.advanceTimersByTimeAsync(0)

			// Should not fire again
			await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})
	})

	// S9: only a human editing the trigger may reset its backoff. The runner
	// writes its own events on entity_type 'trigger' (trigger_fired), and
	// resetting on those meant a failing trigger cleared its own backoff.
	describe('handleTriggerChange backoff reset', () => {
		const triggerEvent = (action: string, entityId: string): PgEvent => ({
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			action,
			entity_type: 'trigger',
			entity_id: entityId,
			event_id: 'evt-1',
		})

		async function emit(action: string, entityId: string) {
			bridge.emit('event', triggerEvent(action, entityId))
			await vi.advanceTimersByTimeAsync(0)
		}

		let resetSpy: ReturnType<typeof vi.fn>

		beforeEach(async () => {
			mockResults.select = []
			await runner.start()
			resetSpy = vi
				.spyOn(
					runner as unknown as { resetTriggerBackoff: () => Promise<void> },
					'resetTriggerBackoff',
				)
				.mockResolvedValue(undefined) as unknown as ReturnType<typeof vi.fn>
		})

		it.each(['created', 'updated'])(
			'resets backoff on a %s event for an unseen trigger',
			async (action) => {
				const trigger = buildTrigger({ type: 'event', config: {} })
				mockResults.selectQueue = [[trigger]]

				await emit(action, trigger.id)

				expect(resetSpy).toHaveBeenCalledTimes(1)
				expect(resetSpy).toHaveBeenCalledWith(trigger.id)
			},
		)

		it('drops the in-memory backoff on a deleted event', async () => {
			const trigger = buildTrigger({ type: 'event', config: {} })
			// The deleted branch never re-reads the row, and a deleted trigger's
			// cooldown is cleared in memory (the row cascade already removed it).
			const failures = (runner as unknown as { triggerFailures: Map<string, unknown> })
				.triggerFailures
			failures.set(trigger.id, { count: 2, lastFailedAt: new Date(), backoffUntil: new Date() })

			await emit('deleted', trigger.id)

			expect(failures.has(trigger.id)).toBe(false)
		})

		it.each(['trigger_fired', 'session_failed', 'auto_paused', 'anything_else'])(
			'leaves backoff and schedules alone on a %s event',
			async (action) => {
				const trigger = buildTrigger({
					type: 'cron',
					config: { expression: '*/1 * * * *' },
					enabled: true,
				})
				mockResults.selectQueue = [[trigger]]

				await emit(action, trigger.id)

				expect(resetSpy).not.toHaveBeenCalled()
				// No re-read of the row and no cron job armed for it: the event was ignored.
				expect(
					(runner as unknown as { cronJobs: Map<string, unknown> }).cronJobs.has(trigger.id),
				).toBe(false)
				expect(mockResults.selectQueue).toHaveLength(1)
			},
		)

		it('does not reset again on an updated event that changed none of the editable fields', async () => {
			const trigger = buildTrigger({ type: 'event', config: { entity_type: 'object' } })
			mockResults.selectQueue = [[trigger]]
			await emit('updated', trigger.id)
			expect(resetSpy).toHaveBeenCalledTimes(1)

			// Same editable fields, different bookkeeping column: not an edit.
			mockResults.selectQueue = [
				[{ ...trigger, updatedAt: new Date(), lastEscalatedAt: new Date() }],
			]
			await emit('updated', trigger.id)

			expect(resetSpy).toHaveBeenCalledTimes(1)
		})

		it.each([
			['name', { name: 'renamed' }],
			['config', { config: { entity_type: 'session' } }],
			['actionPrompt', { actionPrompt: 'do something else' }],
			['targetActorId', { targetActorId: 'other-actor' }],
			['enabled', { enabled: false }],
		])('resets again when %s is edited', async (_field, change) => {
			const trigger = buildTrigger({ type: 'event', config: { entity_type: 'object' } })
			mockResults.selectQueue = [[trigger]]
			await emit('updated', trigger.id)
			expect(resetSpy).toHaveBeenCalledTimes(1)

			mockResults.selectQueue = [[{ ...trigger, ...change }]]
			await emit('updated', trigger.id)

			expect(resetSpy).toHaveBeenCalledTimes(2)
		})
	})

	// Regression coverage for Sentry MASKIN-DEV-K / MASKIN-DEV-6. The plan cap is
	// checked inside createSession BEFORE a session row exists, so no
	// session_failed event is emitted, so the per-trigger `triggerFailures`
	// backoff never engages. An over-cap workspace re-fired every cron trigger
	// at full rate indefinitely (~372 identical failures/day in production).
	//
	// The credentials case additionally has a production-only route: there
	// SessionManager hands off to the dispatch queue and returns, so the failure
	// never rejects a promise here — see the `dispatch permanent failure`
	// describe block below for that entry point.
	describe('workspace suppression', () => {
		const cronTrigger = (workspaceId: string) =>
			buildTrigger({ workspaceId, type: 'cron', config: { expression: '*/1 * * * *' } })

		/** Boots the runner with one every-minute cron trigger and fires it once. */
		const startWithCron = async (trigger: ReturnType<typeof buildTrigger>, rejection: unknown) => {
			mockResults.selectQueue = [[trigger], []]
			mockResults.insert = [{ triggerId: 't1' }]
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockRejectedValue(rejection)
			await runner.start()
			await vi.advanceTimersByTimeAsync(60 * 1000)
		}

		it('stops firing cron triggers after the workspace exceeds its plan cap', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = cronTrigger('ws-capped')
			await startWithCron(
				trigger,
				new PlanCapExceededError({
					plan: 'trial',
					used: 1054,
					cap: 1000,
					// Unix MILLISECONDS — what checkPlanCap actually builds the error
					// with, having already converted Stripe's seconds. 2 hours out.
					periodEnd: new Date('2026-01-01T02:00:00Z').getTime(),
				}),
			)
			expect(sessionManager.createSession).toHaveBeenCalledTimes(1)

			// 30 further scheduled ticks, none of which should reach createSession.
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('resumes firing once the billing period rolls over', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = cronTrigger('ws-capped')
			await startWithCron(
				trigger,
				new PlanCapExceededError({
					plan: 'trial',
					used: 1054,
					cap: 1000,
					periodEnd: new Date('2026-01-01T02:00:00Z').getTime(),
				}),
			)
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
				id: 'session-2',
			})

			// Still inside the period — suppressed.
			await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()

			// Past periodEnd — the entry expires on read, with no timer or sweep.
			await vi.advanceTimersByTimeAsync(70 * 60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('stops firing when the workspace has no LLM credentials connected', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			await startWithCron(
				cronTrigger('ws-nocreds'),
				new LlmCredentialsUnavailableError('no credentials configured'),
			)
			expect(sessionManager.createSession).toHaveBeenCalledTimes(1)
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		// Nothing configured has no natural expiry, so it gets a day rather than an
		// hour. A rejected credential can recover on its own, so it keeps the hour.
		it('keeps a nothing-configured workspace paused for a day', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			await startWithCron(
				cronTrigger('ws-empty'),
				new LlmCredentialsUnavailableError('nothing configured', false, {
					noCredentialsConfigured: true,
				}),
			)
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
				id: 'session-7',
			})

			await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()

			await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		// A free trial has a one-time budget and often no period end. Only buying a plan helps, and
		// that clears the pause by event, so the hourly retry was just refused starts.
		it('keeps a used-up trial with no period end paused for a day', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			await startWithCron(
				cronTrigger('ws-trial-full'),
				new PlanCapExceededError({ plan: 'trial', used: 1054, cap: 1000, periodEnd: null }),
			)
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
				id: 'session-trial',
			})

			await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()

			await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		// A 14 day trial whose clock has run out never resets on its own either, so it gets the
		// same day-long pause even though it does carry a (past) period end.
		it('keeps an ended trial with a past period end paused for a day', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			await startWithCron(
				cronTrigger('ws-trial-ended'),
				new PlanCapExceededError({
					plan: 'trial',
					used: 200,
					cap: 714,
					periodEnd: new Date('2025-12-31T00:00:00Z').getTime(),
				}),
			)
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
				id: 'session-trial-ended',
			})

			await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()

			await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('keeps an hour pause for a paid plan with no period end', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			await startWithCron(
				cronTrigger('ws-pro-full'),
				new PlanCapExceededError({ plan: 'pro', used: 5054, cap: 5000, periodEnd: null }),
			)
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
				id: 'session-pro',
			})

			await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()

			await vi.advanceTimersByTimeAsync(40 * 60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('lifts a used-up trial pause when the plan is bought', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = cronTrigger('ws-trial-buys')
			await startWithCron(
				trigger,
				new PlanCapExceededError({ plan: 'trial', used: 1054, cap: 1000, periodEnd: null }),
			)
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
				id: 'session-bought',
			})

			await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()

			mockResults.select = []
			bridge.emit('event', {
				workspace_id: 'ws-trial-buys',
				entity_type: 'workspace',
				entity_id: 'ws-trial-buys',
				action: 'workspace_billing_updated',
				actor_id: 'actor-1',
				event_id: 'evt-trial-buys',
			} as PgEvent)
			await vi.advanceTimersByTimeAsync(0)

			mockResults.selectQueue = [[trigger], []]
			await vi.advanceTimersByTimeAsync(2 * 60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('resumes a rejected-credential pause after an hour', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			await startWithCron(
				cronTrigger('ws-rejected'),
				new LlmCredentialsUnavailableError('refresh token rejected'),
			)
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
				id: 'session-8',
			})

			await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()

			await vi.advanceTimersByTimeAsync(40 * 60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('lifts a nothing-configured pause when the workspace is updated', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = cronTrigger('ws-connects')
			await startWithCron(
				trigger,
				new LlmCredentialsUnavailableError('nothing configured', false, {
					noCredentialsConfigured: true,
				}),
			)
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
				id: 'session-9',
			})

			await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()

			// What the Claude login import in Settings → Keys now logs.
			mockResults.select = []
			bridge.emit('event', {
				workspace_id: 'ws-connects',
				entity_type: 'workspace',
				entity_id: 'ws-connects',
				action: 'updated',
				actor_id: 'actor-1',
				event_id: 'evt-keys-connect',
			} as PgEvent)
			await vi.advanceTimersByTimeAsync(0)

			mockResults.selectQueue = [[trigger], []]
			await vi.advanceTimersByTimeAsync(2 * 60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('keeps firing when credentials are only transiently unverifiable', async () => {
			// `transient` means we could not REACH the provider, not that the
			// workspace is misconfigured — pausing on a network blip would take a
			// paying customer's automations offline for an hour.
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			await startWithCron(
				cronTrigger('ws-blip'),
				new LlmCredentialsUnavailableError('anthropic unreachable', true),
			)
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			await vi.advanceTimersByTimeAsync(3 * 60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('keeps firing after an unrelated session-creation failure', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			await startWithCron(cronTrigger('ws-other'), new Error('docker daemon unreachable'))
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			await vi.advanceTimersByTimeAsync(3 * 60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('resumes immediately when the workspace is updated', async () => {
			// Connecting a Claude subscription or upgrading a plan emits a
			// workspace-updated event; automations should resume on the next tick
			// rather than waiting out the pause.
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = cronTrigger('ws-upgrades')
			await startWithCron(trigger, new LlmCredentialsUnavailableError('no credentials configured'))
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
				id: 'session-3',
			})

			await vi.advanceTimersByTimeAsync(2 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()

			mockResults.select = []
			bridge.emit('event', {
				workspace_id: 'ws-upgrades',
				entity_type: 'workspace',
				entity_id: 'ws-upgrades',
				action: 'updated',
				actor_id: 'actor-1',
				event_id: 'evt-ws-1',
			} as PgEvent)
			await vi.advanceTimersByTimeAsync(0)

			mockResults.selectQueue = [[trigger], []]
			await vi.advanceTimersByTimeAsync(2 * 60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		// The failure paths emit workspace events too, and one of them emits on
		// the very path that opens the pause: resolveClaudeCredentialsWithFailover
		// inserts `claude_subscription_failover_triggered` while failing over, and
		// the same resolution then raises the credentials error that suppresses.
		// PG NOTIFY is async, so it lands AFTER the pause. An unfiltered
		// `entity_type === 'workspace'` clear deletes the pause here, and the
		// workspace goes back to suppress → clear → re-fire → fail forever —
		// the exact flood this suppression exists to stop.
		it('does not resume on a workspace event that reports a failure', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = cronTrigger('ws-failover')
			await startWithCron(trigger, new LlmCredentialsUnavailableError('no credentials configured'))
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
				id: 'session-4',
			})

			for (const action of [
				'claude_subscription_failover_triggered',
				'claude_subscription_backup_exhausted',
				'workspace_billing_canceled',
			]) {
				mockResults.select = []
				bridge.emit('event', {
					workspace_id: 'ws-failover',
					entity_type: 'workspace',
					entity_id: 'ws-failover',
					action,
					actor_id: 'actor-1',
					event_id: `evt-${action}`,
				} as PgEvent)
				await vi.advanceTimersByTimeAsync(0)
			}

			mockResults.selectQueue = [[trigger], []]
			await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		// The counterpart guard: the two most important resume signals for a plan
		// cap are NOT spelled `updated`. Stripe writes `workspace_billing_updated`
		// for an upgrade and `workspace_credit_topup` for a credit purchase, and a
		// top-up genuinely un-caps the workspace via canUseCreditBalance. Narrowing
		// the filter to `updated` would strand an upgrading customer for the rest
		// of the billing period.
		it.each(['workspace_billing_updated', 'workspace_credit_topup'])(
			'resumes immediately on a %s event',
			async (action) => {
				vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
				const trigger = cronTrigger('ws-billing')
				await startWithCron(
					trigger,
					new PlanCapExceededError({
						plan: 'trial',
						used: 1054,
						cap: 1000,
						periodEnd: new Date('2026-01-20T00:00:00Z').getTime(),
					}),
				)
				;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
				;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
					id: 'session-5',
				})

				await vi.advanceTimersByTimeAsync(2 * 60 * 1000)
				expect(sessionManager.createSession).not.toHaveBeenCalled()

				mockResults.select = []
				bridge.emit('event', {
					workspace_id: 'ws-billing',
					entity_type: 'workspace',
					entity_id: 'ws-billing',
					action,
					actor_id: 'actor-1',
					event_id: `evt-${action}`,
				} as PgEvent)
				await vi.advanceTimersByTimeAsync(0)

				mockResults.selectQueue = [[trigger], []]
				await vi.advanceTimersByTimeAsync(2 * 60 * 1000)
				expect(sessionManager.createSession).toHaveBeenCalled()
			},
		)

		// Guards the entity_type half of the filter: a busy workspace emits object
		// events constantly, and those must not lift a pause.
		it('does not resume on a non-workspace event', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = cronTrigger('ws-busy')
			await startWithCron(trigger, new LlmCredentialsUnavailableError('no credentials configured'))
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
				id: 'session-6',
			})

			mockResults.select = []
			bridge.emit('event', {
				workspace_id: 'ws-busy',
				entity_type: 'object',
				entity_id: 'obj-1',
				action: 'updated',
				actor_id: 'actor-1',
				event_id: 'evt-obj-1',
			} as PgEvent)
			await vi.advanceTimersByTimeAsync(0)

			mockResults.selectQueue = [[trigger], []]
			await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})
	})

	// In production SessionManager hands off to SessionDispatchQueue and returns,
	// and SessionDispatcher reports failures as return values rather than throws
	// — so a credentials failure never rejects the createSession promise the
	// classifier is attached to. `handleDispatchPermanentFailure` is the entry
	// point for that path (wired as the queue's `onPermanentFailure`); without it
	// the credentials branch above is dead in production (Sentry MASKIN-DEV-6).
	describe('dispatch permanent failure', () => {
		const cronTrigger = (workspaceId: string) =>
			buildTrigger({ workspaceId, type: 'cron', config: { expression: '*/1 * * * *' } })

		const startWithCron = async (trigger: ReturnType<typeof buildTrigger>) => {
			mockResults.selectQueue = [[trigger], []]
			mockResults.insert = [{ triggerId: 't1' }]
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
				id: 'session-1',
			})
			await runner.start()
			await vi.advanceTimersByTimeAsync(60 * 1000)
		}

		it('stops firing after a not_logged_in dispatch failure', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			await startWithCron(cronTrigger('ws-dispatch-nocreds'))
			expect(sessionManager.createSession).toHaveBeenCalledTimes(1)

			runner.handleDispatchPermanentFailure('ws-dispatch-nocreds', 'not_logged_in')
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()
		})

		it('pauses for a day when the dispatch failure means nothing is configured', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			await startWithCron(cronTrigger('ws-dispatch-empty'))

			runner.handleDispatchPermanentFailure('ws-dispatch-empty', 'not_logged_in', true)
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000)
			expect(sessionManager.createSession).not.toHaveBeenCalled()

			await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('keeps the one hour pause when a configured credential was rejected', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			await startWithCron(cronTrigger('ws-dispatch-rejected'))

			runner.handleDispatchPermanentFailure('ws-dispatch-rejected', 'not_logged_in')
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('keeps firing after an unrelated permanent dispatch failure', async () => {
			// `dispatch_failed` is about the fleet, not the workspace's
			// entitlement — and this path DOES emit session_failed, so the existing
			// per-trigger backoff is the right response to it.
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			await startWithCron(cronTrigger('ws-dispatch-other'))

			runner.handleDispatchPermanentFailure('ws-dispatch-other', 'dispatch_failed')
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			await vi.advanceTimersByTimeAsync(3 * 60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalled()
		})

		it('keeps firing when the dispatcher gave no classification', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			await startWithCron(cronTrigger('ws-dispatch-unclassified'))

			runner.handleDispatchPermanentFailure('ws-dispatch-unclassified', undefined)
			;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()
			await vi.advanceTimersByTimeAsync(3 * 60 * 1000)
			expect(sessionManager.createSession).toHaveBeenCalled()
		})
	})
})

describe('calculateBackoffUntil()', () => {
	it('calculates exponential backoff: 1min, 2min, 4min, 8min, 16min, 30min cap', () => {
		const now = new Date('2026-01-01T00:00:00Z')

		// 2^1 * 60s = 2min (failure count 1)
		expect(calculateBackoffUntil(1, now).getTime() - now.getTime()).toBe(2 * 60_000)
		// 2^2 * 60s = 4min
		expect(calculateBackoffUntil(2, now).getTime() - now.getTime()).toBe(4 * 60_000)
		// 2^3 * 60s = 8min
		expect(calculateBackoffUntil(3, now).getTime() - now.getTime()).toBe(8 * 60_000)
		// 2^4 * 60s = 16min
		expect(calculateBackoffUntil(4, now).getTime() - now.getTime()).toBe(16 * 60_000)
		// 2^5 * 60s = 32min → capped at 30min
		expect(calculateBackoffUntil(5, now).getTime() - now.getTime()).toBe(30 * 60_000)
		// Higher counts stay capped
		expect(calculateBackoffUntil(10, now).getTime() - now.getTime()).toBe(30 * 60_000)
	})
})

describe('TriggerRunner backoff', () => {
	let runner: TriggerRunner
	let bridge: EventEmitter & PgNotifyBridge
	let sessionManager: ReturnType<typeof createMockSessionManager>
	let mockResults: Record<string, unknown>
	let calls: { inserts: unknown[]; updates: unknown[] }

	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
		bridge = new EventEmitter() as EventEmitter & PgNotifyBridge
		sessionManager = createMockSessionManager()
		const ctx = createTestContext()
		mockResults = ctx.mockResults
		calls = ctx.calls
		configureSessionLifecycle({ db: ctx.db, sessionManager })
		runner = new TriggerRunner(ctx.db, bridge, sessionManager)
		;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
			id: 'session-1',
		})
	})

	afterEach(async () => {
		await runner.stop()
		vi.useRealTimers()
	})

	it('skips event trigger firing when in backoff period', async () => {
		const trigger = buildTrigger({
			id: 'trigger-1',
			workspaceId: 'ws-1',
			type: 'event',
			config: { entity_type: 'task', action: 'created' },
		})

		mockResults.selectQueue = [
			[], // cron triggers
			[], // reminder triggers
		]
		await runner.start()

		// Simulate a session failure event
		// eventHandler queries for matching triggers (entity_type=session), then sessionEventHandler looks up the session
		mockResults.selectQueue = [
			[], // eventHandler: no triggers match entity_type=session
			[{ triggerId: 'trigger-1' }], // sessionEventHandler: session lookup
		]

		bridge.emit('event', {
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			action: 'session_failed',
			entity_type: 'session',
			entity_id: 'session-1',
			event_id: 'evt-fail-1',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		// Now try to fire the trigger — it should be in backoff
		mockResults.select = [trigger]
		mockResults.insert = [{ triggerId: 't1' }]

		bridge.emit('event', {
			workspace_id: 'ws-1',
			entity_type: 'task',
			entity_id: 'obj-1',
			action: 'created',
			actor_id: 'actor-1',
			event_id: 'evt-2',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		expect(sessionManager.createSession).not.toHaveBeenCalled()
	})

	it('allows trigger firing after backoff period expires', async () => {
		const trigger = buildTrigger({
			id: 'trigger-1',
			workspaceId: 'ws-1',
			type: 'event',
			config: { entity_type: 'task', action: 'created' },
		})

		mockResults.selectQueue = [[], []]
		await runner.start()

		// Simulate one failure (backoff = 2 min for count=1)
		mockResults.selectQueue = [
			[], // eventHandler: no triggers match entity_type=session
			[{ triggerId: 'trigger-1' }], // sessionEventHandler: session lookup
		]
		bridge.emit('event', {
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			action: 'session_failed',
			entity_type: 'session',
			entity_id: 'session-1',
			event_id: 'evt-fail-1',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		// Advance past the 2-minute backoff
		await vi.advanceTimersByTimeAsync(2 * 60_000 + 1000)

		// Now the trigger should fire
		mockResults.select = [trigger]
		mockResults.insert = [{ triggerId: 't1' }]

		bridge.emit('event', {
			workspace_id: 'ws-1',
			entity_type: 'task',
			entity_id: 'obj-1',
			action: 'created',
			actor_id: 'actor-1',
			event_id: 'evt-3',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		expect(sessionManager.createSession).toHaveBeenCalled()
	})

	it('resets backoff on successful session', async () => {
		const trigger = buildTrigger({
			id: 'trigger-1',
			workspaceId: 'ws-1',
			type: 'event',
			config: { entity_type: 'task', action: 'created' },
		})

		mockResults.selectQueue = [[], []]
		await runner.start()

		// Simulate a failure
		mockResults.selectQueue = [
			[], // eventHandler: no triggers match entity_type=session
			[{ triggerId: 'trigger-1' }], // sessionEventHandler: session lookup
		]
		bridge.emit('event', {
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			action: 'session_failed',
			entity_type: 'session',
			entity_id: 'session-1',
			event_id: 'evt-fail-1',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		// Simulate a success (from a different session on the same trigger)
		mockResults.selectQueue = [
			[], // eventHandler: no triggers match entity_type=session
			[{ triggerId: 'trigger-1' }], // sessionEventHandler: session lookup
		]
		bridge.emit('event', {
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			action: 'session_completed',
			entity_type: 'session',
			entity_id: 'session-2',
			event_id: 'evt-success-1',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		// Trigger should fire immediately — no backoff
		mockResults.select = [trigger]
		mockResults.insert = [{ triggerId: 't1' }]

		bridge.emit('event', {
			workspace_id: 'ws-1',
			entity_type: 'task',
			entity_id: 'obj-1',
			action: 'created',
			actor_id: 'actor-1',
			event_id: 'evt-3',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		expect(sessionManager.createSession).toHaveBeenCalled()
	})

	it('does not record a trigger failure when the failed session has retry_at pending', async () => {
		// §17.6 / §7.7: subscription-limit-scheduled retries stay off the trigger
		// backoff ledger — recording a failure for a session the scheduler will
		// re-fire on the same triggerId inflates the count and pushes the trigger
		// into unwarranted backoff before the retry chain even runs.
		const trigger = buildTrigger({
			id: 'trigger-1',
			workspaceId: 'ws-1',
			type: 'event',
			config: { entity_type: 'task', action: 'created' },
		})

		mockResults.selectQueue = [[], []]
		await runner.start()

		mockResults.selectQueue = [
			[], // eventHandler: no triggers match entity_type=session
			[
				{
					triggerId: 'trigger-1',
					retryOf: null,
					retryAt: new Date('2026-09-29T20:05:00Z'),
				},
			], // sessionEventHandler: retry pending
		]
		bridge.emit('event', {
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			action: 'session_failed',
			entity_type: 'session',
			entity_id: 'session-limit-1',
			event_id: 'evt-fail-limit',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		// Trigger should still be able to fire — no backoff was recorded.
		mockResults.select = [trigger]
		// trigger_dispatches claim succeeds (a returned row = this runner owns the event)
		mockResults.insert = [{ triggerId: 't1' }]

		bridge.emit('event', {
			workspace_id: 'ws-1',
			entity_type: 'task',
			entity_id: 'obj-1',
			action: 'created',
			actor_id: 'actor-1',
			event_id: 'evt-3',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		expect(sessionManager.createSession).toHaveBeenCalled()
	})

	it('does not record a trigger failure when the failed session is itself a scheduler retry', async () => {
		// §17.6: a session with retry_of != null is a scheduler-fired retry —
		// the original session already accounted for the trigger's fire, and
		// the trigger-runner defers all retry-chain bookkeeping to the scheduler.
		const trigger = buildTrigger({
			id: 'trigger-1',
			workspaceId: 'ws-1',
			type: 'event',
			config: { entity_type: 'task', action: 'created' },
		})

		mockResults.selectQueue = [[], []]
		await runner.start()

		mockResults.selectQueue = [
			[], // eventHandler: no triggers match entity_type=session
			[
				{
					triggerId: 'trigger-1',
					retryOf: 'session-original-1',
					retryAt: null,
				},
			], // sessionEventHandler: retry session lookup
		]
		bridge.emit('event', {
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			action: 'session_failed',
			entity_type: 'session',
			entity_id: 'session-retry-1',
			event_id: 'evt-fail-retry',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		// Trigger should still be able to fire — no backoff was recorded.
		mockResults.select = [trigger]
		// trigger_dispatches claim succeeds (a returned row = this runner owns the event)
		mockResults.insert = [{ triggerId: 't1' }]

		bridge.emit('event', {
			workspace_id: 'ws-1',
			entity_type: 'task',
			entity_id: 'obj-1',
			action: 'created',
			actor_id: 'actor-1',
			event_id: 'evt-3',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		expect(sessionManager.createSession).toHaveBeenCalled()
	})

	it('counts a stop-then-genuine-report pair for the same session as one failure, not two', async () => {
		// Regression coverage: SessionManager.stopSession() writes a
		// provisional session_failed row, and the agent-server's own genuine
		// completion report (the normal path, not a rare race) can overwrite
		// it moments later — see markRemoteSessionComplete's stoppedByUser
		// handling in session-manager.ts. Both writes insert their own
		// session_failed event for the SAME session id. Without dedup by
		// session id, this would double-count as 2 failures (backoff = 2^2 *
		// 60s = 4 min) instead of 1 (backoff = 2^1 * 60s = 2 min).
		mockResults.selectQueue = [[], []]
		await runner.start()

		mockResults.selectQueue = [
			[], // eventHandler: no triggers match entity_type=session
			[{ triggerId: 'trigger-1' }], // sessionEventHandler: session lookup
		]
		bridge.emit('event', {
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			action: 'session_failed',
			entity_type: 'session',
			entity_id: 'session-1',
			event_id: 'evt-stop-provisional',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		// Genuine report for the SAME session lands moments later. Only one
		// select is queued here (eventHandler's "no triggers match
		// entity_type=session" lookup) — sessionEventHandler's own session
		// lookup must NOT fire for this second event; the dedup guard should
		// short-circuit handleSessionOutcome before it reaches that select.
		mockResults.selectQueue = [[]]
		bridge.emit('event', {
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			action: 'session_failed',
			entity_type: 'session',
			entity_id: 'session-1',
			event_id: 'evt-genuine-report',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		const trigger = buildTrigger({
			id: 'trigger-1',
			workspaceId: 'ws-1',
			type: 'event',
			config: { entity_type: 'task', action: 'created' },
		})

		// A single failure's backoff (2 min) should have expired; if the
		// second event were double-counted, backoff would be 4 min and this
		// would still be blocked.
		await vi.advanceTimersByTimeAsync(2 * 60_000 + 1000)

		mockResults.select = [trigger]
		mockResults.insert = [{ triggerId: 't1' }]

		bridge.emit('event', {
			workspace_id: 'ws-1',
			entity_type: 'task',
			entity_id: 'obj-1',
			action: 'created',
			actor_id: 'actor-1',
			event_id: 'evt-fire',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		expect(sessionManager.createSession).toHaveBeenCalled()
	})

	it('increases backoff duration with consecutive failures', async () => {
		mockResults.selectQueue = [[], []]
		await runner.start()

		// Simulate 3 consecutive failures
		for (let i = 1; i <= 3; i++) {
			mockResults.selectQueue = [
				[], // eventHandler: no triggers match entity_type=session
				[{ triggerId: 'trigger-1' }], // sessionEventHandler: session lookup
			]
			bridge.emit('event', {
				workspace_id: 'ws-1',
				actor_id: 'actor-1',
				action: 'session_failed',
				entity_type: 'session',
				entity_id: `session-${i}`,
				event_id: `evt-fail-${i}`,
			} satisfies PgEvent)
			await vi.advanceTimersByTimeAsync(0)
		}

		const trigger = buildTrigger({
			id: 'trigger-1',
			workspaceId: 'ws-1',
			type: 'event',
			config: { entity_type: 'task', action: 'created' },
		})

		// After 3 failures, backoff = 2^3 * 60s = 8 minutes
		// Advance 4 minutes — should still be in backoff
		await vi.advanceTimersByTimeAsync(4 * 60_000)

		mockResults.select = [trigger]
		mockResults.insert = [{ triggerId: 't1' }]

		bridge.emit('event', {
			workspace_id: 'ws-1',
			entity_type: 'task',
			entity_id: 'obj-1',
			action: 'created',
			actor_id: 'actor-1',
			event_id: 'evt-4',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		expect(sessionManager.createSession).not.toHaveBeenCalled()

		// Advance past 8 minutes total — should now fire
		await vi.advanceTimersByTimeAsync(5 * 60_000)

		mockResults.select = [trigger]
		bridge.emit('event', {
			workspace_id: 'ws-1',
			entity_type: 'task',
			entity_id: 'obj-1',
			action: 'created',
			actor_id: 'actor-1',
			event_id: 'evt-5',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		expect(sessionManager.createSession).toHaveBeenCalled()
	})

	it('clears backoff when trigger is updated', async () => {
		const trigger = buildTrigger({
			id: 'trigger-1',
			workspaceId: 'ws-1',
			type: 'event',
			config: { entity_type: 'task', action: 'created' },
		})

		mockResults.selectQueue = [[], []]
		await runner.start()

		// Simulate a failure
		mockResults.selectQueue = [
			[], // eventHandler: no triggers match entity_type=session
			[{ triggerId: 'trigger-1' }], // sessionEventHandler: session lookup
		]
		bridge.emit('event', {
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			action: 'session_failed',
			entity_type: 'session',
			entity_id: 'session-1',
			event_id: 'evt-fail-1',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		// Now update the trigger (re-enable it)
		mockResults.selectQueue = [[trigger]]
		bridge.emit('event', {
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			action: 'updated',
			entity_type: 'trigger',
			entity_id: 'trigger-1',
			event_id: 'evt-update-1',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		// Now the trigger should fire — backoff was cleared
		mockResults.select = [trigger]
		mockResults.insert = [{ triggerId: 't1' }]

		bridge.emit('event', {
			workspace_id: 'ws-1',
			entity_type: 'task',
			entity_id: 'obj-1',
			action: 'created',
			actor_id: 'actor-1',
			event_id: 'evt-3',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		expect(sessionManager.createSession).toHaveBeenCalled()
	})

	it('skips cron trigger firing when in backoff', async () => {
		vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
		const trigger = buildTrigger({
			id: 'trigger-cron-1',
			type: 'cron',
			config: { expression: '*/1 * * * *' },
		})
		mockResults.selectQueue = [
			[trigger], // cron triggers
			[], // reminder triggers
		]
		mockResults.insert = [{ triggerId: 't1' }]
		await runner.start()

		// Fire once to confirm it works
		await vi.advanceTimersByTimeAsync(60 * 1000)
		expect(sessionManager.createSession).toHaveBeenCalledTimes(1)
		;(sessionManager.createSession as ReturnType<typeof vi.fn>).mockClear()

		// Simulate a session failure for this trigger
		mockResults.selectQueue = [
			[], // eventHandler: no triggers match entity_type=session
			[{ triggerId: 'trigger-cron-1' }], // sessionEventHandler: session lookup
		]
		bridge.emit('event', {
			workspace_id: trigger.workspaceId,
			actor_id: 'actor-1',
			action: 'session_failed',
			entity_type: 'session',
			entity_id: 'session-1',
			event_id: 'evt-fail-1',
		} satisfies PgEvent)
		await vi.advanceTimersByTimeAsync(0)

		vi.mocked(capturePosthogEvent).mockClear()

		// Next cron tick (1 minute later) — should be skipped due to backoff
		await vi.advanceTimersByTimeAsync(60 * 1000)
		expect(sessionManager.createSession).not.toHaveBeenCalled()

		const dropped = vi
			.mocked(capturePosthogEvent)
			.mock.calls.filter(([name]) => name === 'trigger_cron_tick_dropped')
		expect(dropped).toHaveLength(1)
		expect(dropped[0][1]).toBe(trigger.workspaceId)
		expect(dropped[0][2]).toEqual({
			workspace_id: trigger.workspaceId,
			trigger_id: 'trigger-cron-1',
			backoff_until: expect.any(String),
		})
	})

	describe('skipped cron ticks leave an event on the trigger', () => {
		const cronTrigger = () =>
			buildTrigger({
				id: 'trigger-cron-1',
				type: 'cron',
				config: { expression: '*/1 * * * *' },
			})

		// Starts the runner, lets one tick fire, then fails the session so the
		// trigger sits in backoff. Backoff windows are overridden by the test.
		const putInBackoff = async (trigger: ReturnType<typeof cronTrigger>) => {
			mockResults.selectQueue = [[trigger], []]
			mockResults.insert = [{ triggerId: 't1' }]
			await runner.start()
			await vi.advanceTimersByTimeAsync(60 * 1000)
			mockResults.selectQueue = [[], [{ triggerId: trigger.id }]]
			bridge.emit('event', {
				workspace_id: trigger.workspaceId,
				actor_id: 'actor-1',
				action: 'session_failed',
				entity_type: 'session',
				entity_id: 'session-1',
				event_id: 'evt-fail-1',
			} satisfies PgEvent)
			await vi.advanceTimersByTimeAsync(0)
			calls.inserts.length = 0
		}

		const skipEvents = () =>
			(calls.inserts as { action?: string }[]).filter((row) => row.action === 'trigger_skipped')

		it('writes a trigger_skipped event with the reason, backoff end and failure count', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = cronTrigger()
			await putInBackoff(trigger)

			await vi.advanceTimersByTimeAsync(60 * 1000)

			expect(sessionManager.createSession).toHaveBeenCalledTimes(1)
			expect(skipEvents()).toEqual([
				expect.objectContaining({
					action: 'trigger_skipped',
					entityType: 'trigger',
					entityId: 'trigger-cron-1',
					data: expect.objectContaining({
						reason: 'trigger_backoff',
						backoff_until: expect.any(String),
						failure_count: 1,
						skipped_in_a_row: 1,
					}),
				}),
			])
		})

		// The four other silent skips in fireCronTrigger, and a failed registration. Each
		// writes one trigger_skipped event with a plain reason.
		const skipReasons = () =>
			(calls.inserts as { action?: string; data?: { reason?: string } }[])
				.filter((row) => row.action === 'trigger_skipped')
				.map((row) => row.data?.reason)

		it('writes an event when the workspace is suppressed', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = cronTrigger()
			mockResults.selectQueue = [[trigger], []]
			mockResults.insert = [{ triggerId: 't1' }]
			await runner.start()
			;(
				runner as unknown as { workspaceSuppressions: Map<string, unknown> }
			).workspaceSuppressions.set(trigger.workspaceId, {
				until: new Date('2026-01-01T02:00:00Z'),
				reason: 'plan_cap',
			})

			await vi.advanceTimersByTimeAsync(60 * 1000)

			expect(sessionManager.createSession).not.toHaveBeenCalled()
			expect(skipEvents()).toEqual([
				expect.objectContaining({
					entityId: 'trigger-cron-1',
					data: expect.objectContaining({
						reason: 'workspace_suppressed',
						suppressed_reason: 'plan_cap',
					}),
				}),
			])
		})

		it('writes an event when skip_when_idle finds no human activity', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = buildTrigger({
				id: 'trigger-cron-1',
				type: 'cron',
				config: { expression: '*/5 * * * *', skip_when_idle: true },
			})
			mockResults.selectQueue = [
				[trigger],
				[],
				[],
				[],
				[{ createdAt: new Date('2025-12-31T09:00:00Z') }], // last trigger_fired
				[], // human-authored events since then
				[], // person-started sessions since then
			]
			mockResults.insert = [{ triggerId: 't1' }]
			await runner.start()

			await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

			expect(sessionManager.createSession).not.toHaveBeenCalled()
			expect(skipReasons()).toEqual(['idle'])
		})

		it('writes an event when the scope matched nothing', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = buildTrigger({
				id: 'trigger-cron-1',
				type: 'cron',
				config: {
					expression: '*/5 * * * *',
					scope: { entity_type: 'knowledge', metadata_eq: { doc_type: 'profile' } },
				},
			})
			mockResults.selectQueue = [[trigger], [], [], [], []] // last: scope query, 0 rows
			mockResults.insert = [{ triggerId: 't1' }]
			await runner.start()

			await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

			expect(sessionManager.createSession).not.toHaveBeenCalled()
			expect(skipReasons()).toEqual(['scope_matched_nothing'])
		})

		it('writes an event when another process already claimed the tick', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			mockResults.selectQueue = [[cronTrigger()], []]
			mockResults.insert = [] // the dispatch claim returns no row
			await runner.start()

			await vi.advanceTimersByTimeAsync(60 * 1000)

			expect(sessionManager.createSession).not.toHaveBeenCalled()
			expect(skipReasons()).toEqual(['already_claimed'])
		})

		it('writes an event when the cron schedule could not be registered', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = buildTrigger({
				id: 'trigger-cron-1',
				type: 'cron',
				config: { expression: 'not a cron expression' },
			})
			mockResults.selectQueue = [[trigger], []]
			mockResults.insert = [{ triggerId: 't1' }]

			await runner.start()
			await vi.advanceTimersByTimeAsync(0)

			expect(skipEvents()).toEqual([
				expect.objectContaining({
					entityId: 'trigger-cron-1',
					data: expect.objectContaining({
						reason: 'registration_failed',
						expression: 'not a cron expression',
					}),
				}),
			])
		})

		it('writes one event per tick up to 24 in a row, then one per day', async () => {
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
			const trigger = cronTrigger()
			await putInBackoff(trigger)
			// A provider reset time: far longer than the 30 minute cap.
			;(runner as unknown as { triggerFailures: Map<string, unknown> }).triggerFailures.set(
				trigger.id,
				{
					count: 1,
					lastFailedAt: new Date(),
					backoffUntil: new Date('2026-01-05T00:00:00Z'),
				},
			)

			await vi.advanceTimersByTimeAsync(24 * 60 * 1000)
			expect(skipEvents()).toHaveLength(24)

			// Ticks 25 onward in the same day write nothing.
			await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
			expect(skipEvents()).toHaveLength(24)

			// A day after the last event, the next skipped tick writes one more.
			await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
			expect(skipEvents()).toHaveLength(25)
		})
	})
})

describe('evaluateCondition()', () => {
	it('is_set: true when field has value', () => {
		expect(
			evaluateCondition(
				{ field: 'priority', operator: 'is_set' },
				{ metadata: { priority: 'high' } },
			),
		).toBe(true)
	})

	it('is_set: false when field is null', () => {
		expect(
			evaluateCondition(
				{ field: 'priority', operator: 'is_set' },
				{ metadata: { priority: null } },
			),
		).toBe(false)
	})

	it('is_not_set: true when field missing', () => {
		expect(evaluateCondition({ field: 'priority', operator: 'is_not_set' }, { metadata: {} })).toBe(
			true,
		)
	})

	it('equals: loose comparison', () => {
		expect(
			evaluateCondition(
				{ field: 'count', operator: 'equals', value: 5 },
				{ metadata: { count: 5 } },
			),
		).toBe(true)
	})

	it('not_equals', () => {
		expect(
			evaluateCondition(
				{ field: 'count', operator: 'not_equals', value: 5 },
				{ metadata: { count: 10 } },
			),
		).toBe(true)
	})

	it('greater_than', () => {
		expect(
			evaluateCondition(
				{ field: 'score', operator: 'greater_than', value: 50 },
				{ metadata: { score: 75 } },
			),
		).toBe(true)
	})

	it('less_than', () => {
		expect(
			evaluateCondition(
				{ field: 'score', operator: 'less_than', value: 50 },
				{ metadata: { score: 25 } },
			),
		).toBe(true)
	})

	it('before: date comparison', () => {
		expect(
			evaluateCondition(
				{ field: 'due', operator: 'before', value: '2025-06-01' },
				{ metadata: { due: '2025-05-01' } },
			),
		).toBe(true)
	})

	it('after: date comparison', () => {
		expect(
			evaluateCondition(
				{ field: 'due', operator: 'after', value: '2025-01-01' },
				{ metadata: { due: '2025-06-01' } },
			),
		).toBe(true)
	})

	it('within_days: date within range', () => {
		const futureDate = new Date(Date.now() + 2 * 86_400_000).toISOString()
		expect(
			evaluateCondition(
				{ field: 'due', operator: 'within_days', value: 5 },
				{ metadata: { due: futureDate } },
			),
		).toBe(true)
	})

	it('within_days: date out of range', () => {
		const pastDate = new Date(Date.now() - 86_400_000).toISOString()
		expect(
			evaluateCondition(
				{ field: 'due', operator: 'within_days', value: 5 },
				{ metadata: { due: pastDate } },
			),
		).toBe(false)
	})

	it('contains: string inclusion', () => {
		expect(
			evaluateCondition(
				{ field: 'tags', operator: 'contains', value: 'urgent' },
				{ metadata: { tags: 'urgent,important' } },
			),
		).toBe(true)
	})

	it('contains: array inclusion', () => {
		expect(
			evaluateCondition(
				{ field: 'tags', operator: 'contains', value: 'urgent' },
				{ metadata: { tags: ['urgent', 'important'] } },
			),
		).toBe(true)
	})

	it('contains: array exclusion', () => {
		expect(
			evaluateCondition(
				{ field: 'tags', operator: 'contains', value: 'critical' },
				{ metadata: { tags: ['urgent', 'important'] } },
			),
		).toBe(false)
	})

	it('unknown operator returns false', () => {
		expect(
			evaluateCondition({ field: 'x', operator: 'unknown_op', value: 1 }, { metadata: { x: 1 } }),
		).toBe(false)
	})

	it('in: matches when value is in the array', () => {
		expect(
			evaluateCondition(
				{ field: 'event.channel', operator: 'in', value: ['C1', 'C2'] },
				{ event: { channel: 'C1' } },
			),
		).toBe(true)
	})

	it('in: does not match when value not in the array', () => {
		expect(
			evaluateCondition(
				{ field: 'event.channel', operator: 'in', value: ['C1', 'C2'] },
				{ event: { channel: 'C3' } },
			),
		).toBe(false)
	})

	it('in: returns false when value is non-array', () => {
		expect(
			evaluateCondition(
				{ field: 'event.channel', operator: 'in', value: 'C1' },
				{ event: { channel: 'C1' } },
			),
		).toBe(false)
	})

	it('in: returns false when field is undefined', () => {
		expect(
			evaluateCondition({ field: 'event.channel', operator: 'in', value: ['C1'] }, { event: {} }),
		).toBe(false)
	})

	it('not_in: matches when value not in the array', () => {
		expect(
			evaluateCondition(
				{ field: 'event.channel', operator: 'not_in', value: ['C1', 'C2'] },
				{ event: { channel: 'C3' } },
			),
		).toBe(true)
	})

	it('not_in: does not match when value is in the array', () => {
		expect(
			evaluateCondition(
				{ field: 'event.channel', operator: 'not_in', value: ['C1', 'C2'] },
				{ event: { channel: 'C1' } },
			),
		).toBe(false)
	})

	it('not_in: returns true when field is undefined', () => {
		expect(
			evaluateCondition(
				{ field: 'event.channel', operator: 'not_in', value: ['C1'] },
				{ event: {} },
			),
		).toBe(true)
	})

	it('resolves nested dotted paths (Slack reaction)', () => {
		expect(
			evaluateCondition(
				{ field: 'event.item.channel', operator: 'equals', value: 'C1' },
				{ event: { item: { channel: 'C1' } } },
			),
		).toBe(true)
	})

	it('backward compat: bare field name resolves via metadata fallback', () => {
		expect(
			evaluateCondition(
				{ field: 'priority', operator: 'equals', value: 'high' },
				{ metadata: { priority: 'high' } },
			),
		).toBe(true)
	})
})

describe('resolvePath()', () => {
	it('returns undefined when root is nullish', () => {
		expect(resolvePath(null, 'a')).toBeUndefined()
		expect(resolvePath(undefined, 'a')).toBeUndefined()
	})

	it('resolves top-level keys', () => {
		expect(resolvePath({ a: 1 }, 'a')).toBe(1)
	})

	it('resolves nested keys via dotted path', () => {
		expect(resolvePath({ a: { b: { c: 'x' } } }, 'a.b.c')).toBe('x')
	})

	it('returns undefined when a segment is missing', () => {
		expect(resolvePath({ a: { b: 1 } }, 'a.c')).toBeUndefined()
		expect(resolvePath({ a: 1 }, 'a.b.c')).toBeUndefined()
	})
})

describe('evaluateConditions()', () => {
	it('returns true when all conditions match', () => {
		expect(
			evaluateConditions(
				[
					{ field: 'a', operator: 'is_set' },
					{ field: 'b', operator: 'equals', value: 'x' },
				],
				{ metadata: { a: 1, b: 'x' } },
			),
		).toBe(true)
	})

	it('returns false when any condition fails', () => {
		expect(
			evaluateConditions(
				[
					{ field: 'a', operator: 'is_set' },
					{ field: 'b', operator: 'equals', value: 'x' },
				],
				{ metadata: { a: 1, b: 'y' } },
			),
		).toBe(false)
	})
})

describe('getObjectFromData()', () => {
	it('extracts current/previous from update event data', () => {
		const data = {
			previous: { status: 'todo' },
			updated: { status: 'done' },
		}

		const result = getObjectFromData(data)
		expect(result.current?.status).toBe('done')
		expect(result.previous?.status).toBe('todo')
	})

	it('extracts current from create event data', () => {
		const data = { status: 'new' }

		const result = getObjectFromData(data)
		expect(result.current?.status).toBe('new')
		expect(result.previous).toBeUndefined()
	})

	it('returns empty for null data', () => {
		const result = getObjectFromData(null)
		expect(result).toEqual({})
	})
})

describe('namesLoopIds()', () => {
	it('sees loop_ids as a condition field', () => {
		expect(namesLoopIds([{ field: 'loop_ids', operator: 'contains', value: 'x' }])).toBe(true)
		expect(namesLoopIds([{ field: 'driver', operator: 'equals', value: 'x' }])).toBe(false)
	})

	it('is false for missing or malformed input', () => {
		expect(namesLoopIds(undefined)).toBe(false)
		expect(namesLoopIds([null])).toBe(false)
	})
})
