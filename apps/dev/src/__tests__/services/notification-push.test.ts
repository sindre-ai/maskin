import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { trackNotificationSent, trackPushSent } from '../../lib/analytics/notification-events'
import { _resetFeatureFlagConfig } from '../../lib/feature-flags'
import { NotificationPushFanout } from '../../services/notification-push'
import { PushLedger, type RecentPush } from '../../services/push-policy'
import type { PushChannel } from '../../services/push-types'
import { createTestContext } from '../setup'

vi.mock('../../lib/analytics/notification-events', () => ({
	trackNotificationSent: vi.fn(),
	trackPushSent: vi.fn(),
}))

const event = {
	workspace_id: 'ws',
	actor_id: 'a',
	action: 'created',
	entity_type: 'notification',
	entity_id: 'n-1',
	event_id: '1',
}
const notif = (over: Record<string, unknown> = {}) => ({
	id: 'n-1',
	workspaceId: 'ws',
	title: 'Hello',
	content: 'World',
	metadata: { push_category: 'conversation' },
	status: 'pending',
	type: 'message',
	createdAt: new Date(),
	sourceActorId: 'agent',
	targetActorId: 'human',
	objectId: 'obj',
	...over,
})

function setup(rows: unknown[], enabled = true, queue?: unknown[][]) {
	const { db, mockResults } = createTestContext()
	mockResults.select = rows
	if (queue) mockResults.selectQueue = queue
	const sender = { isEnabled: () => enabled, sendToActor: vi.fn() }
	const bridge = new EventEmitter()
	const fanout = new NotificationPushFanout(db, bridge as never, [sender as unknown as PushChannel])
	return { fanout, sender, bridge }
}

describe('NotificationPushFanout for human decisions only', () => {
	it('keeps a plain @mention in the app', async () => {
		const { fanout, sender } = setup([], true, [
			[notif({ type: 'needs_input', metadata: { source: 'comment_mention', from_agent: true } })],
			[], // preferences
			[], // decision lookup: no decision block
		])
		await fanout.handleEvent(event)
		expect(sender.sendToActor).not.toHaveBeenCalled()
	})

	it('leads the push text with the deadline and collapses on the object', async () => {
		const { fanout, sender } = setup([], true, [
			[notif({ type: 'needs_input', metadata: { due_at: '2099-10-26T08:00:00Z' } })],
			[], // preferences
			[], // decision lookup
			[{ value: 2 }],
		])
		await fanout.handleEvent(event)
		expect(sender.sendToActor).toHaveBeenCalledWith(
			'human',
			expect.objectContaining({
				body: 'Before Mon 26 Oct 08:00 UTC · World',
				collapseKey: 'object:obj',
			}),
		)
	})
})

describe('NotificationPushFanout with the floors-only rule', () => {
	const askCard = (kind: 'decision' | 'exception') => ({
		id: 7,
		data: {
			content: 'World',
			mentions: ['human'],
			attention: 3,
			decision: {
				title: 'Send the note to Acme?',
				summary: 'The note is written and the date is Friday.',
				kind,
				expires_at: new Date(Date.now() + 48 * 60 * 60_000).toISOString(),
				options: [
					{ label: 'Send it', recommended: true, consequences: ['It goes out', 'It is final'] },
					{ label: 'Hold', consequences: ['Nothing goes out', 'It waits'] },
				],
			},
		},
	})
	const mentionRow = () =>
		notif({
			type: 'needs_input',
			metadata: { source: 'comment_mention', from_agent: true },
		})

	afterEach(() => {
		Reflect.deleteProperty(process.env, 'FF_TESTER_ACTOR_IDS')
		Reflect.deleteProperty(process.env, 'FF_TESTER_FEATURES')
		_resetFeatureFlagConfig()
	})

	it('holds a routine card with push_sent cap_hit true and the reason, and sends nothing', async () => {
		process.env.FF_TESTER_ACTOR_IDS = 'human'
		process.env.FF_TESTER_FEATURES = 'push-floors-only'
		_resetFeatureFlagConfig()
		vi.mocked(trackPushSent).mockClear()
		const { fanout, sender } = setup([], true, [
			[mentionRow()],
			[], // preferences
			[askCard('decision')], // decision lookup
		])
		await fanout.handleEvent(event)
		expect(sender.sendToActor).not.toHaveBeenCalled()
		expect(trackPushSent).toHaveBeenCalledTimes(1)
		expect(trackPushSent).toHaveBeenCalledWith(
			expect.objectContaining({
				notificationId: 'n-1',
				capHit: true,
				heldReason: 'not_floor_or_due_soon',
			}),
		)
	})

	it('still sends a floor card', async () => {
		process.env.FF_TESTER_ACTOR_IDS = 'human'
		process.env.FF_TESTER_FEATURES = 'push-floors-only'
		_resetFeatureFlagConfig()
		const { fanout, sender } = setup([], true, [
			[mentionRow()],
			[], // preferences
			[askCard('exception')], // decision lookup
			[{ value: 1 }],
		])
		await fanout.handleEvent(event)
		expect(sender.sendToActor).toHaveBeenCalledTimes(1)
	})

	it('sends the routine card when the flag is off', async () => {
		const { fanout, sender } = setup([], true, [
			[mentionRow()],
			[], // preferences
			[askCard('decision')], // decision lookup
			[{ value: 1 }],
		])
		await fanout.handleEvent(event)
		expect(sender.sendToActor).toHaveBeenCalledTimes(1)
	})
})

describe('NotificationPushFanout', () => {
	it('sends notification_sent once for a push that goes out, and carries the type on the message', async () => {
		vi.mocked(trackNotificationSent).mockClear()
		const { fanout, sender } = setup([notif()])
		await fanout.handleEvent(event)
		expect(sender.sendToActor).toHaveBeenCalledWith(
			'human',
			expect.objectContaining({ notificationId: 'n-1', notificationType: 'message' }),
		)
		expect(trackNotificationSent).toHaveBeenCalledTimes(1)
		expect(trackNotificationSent).toHaveBeenCalledWith({
			workspaceId: 'ws',
			actorId: 'human',
			notificationId: 'n-1',
			notificationType: 'message',
			category: 'conversation',
			rollup: false,
		})
	})

	it('sends push_sent once for a push that goes out, and not again for a repeated event', async () => {
		vi.mocked(trackPushSent).mockClear()
		const { fanout } = setup([notif()])
		await fanout.handleEvent(event)
		await fanout.handleEvent(event)
		expect(trackPushSent).toHaveBeenCalledTimes(1)
		expect(trackPushSent).toHaveBeenCalledWith({
			workspaceId: 'ws',
			actorId: 'human',
			notificationId: 'n-1',
			notificationType: 'message',
			category: 'conversation',
			rollup: false,
			capHit: false,
		})
	})

	it('sends no push_sent for a notification the policy keeps in the app', async () => {
		vi.mocked(trackPushSent).mockClear()
		const { fanout } = setup([notif({ targetActorId: 'agent' })])
		await fanout.handleEvent(event)
		expect(trackPushSent).not.toHaveBeenCalled()
	})

	describe('the daily cap', () => {
		const flowNote = (id: string) =>
			notif({ id, type: 'flow_activity', metadata: { push_category: 'flow_activity' } })
		const flowPrefs = {
			timezone: null,
			quietHoursStart: null,
			quietHoursEnd: null,
			categories: { flow_activity: true },
			mutedWorkspaceIds: [],
		}
		const earlier = Array.from({ length: 5 }, (_, i) => ({
			notificationId: `old-${i}`,
			actorId: 'human',
			workspaceId: 'ws',
			category: 'flow_activity' as const,
			collapseKey: null,
			at: Date.now() - (i + 1) * 60_000,
			sent: true,
			forYou: false,
			critical: false,
			rollup: false,
		}))

		afterEach(() => {
			Reflect.deleteProperty(process.env, 'FF_TESTER_ACTOR_IDS')
			Reflect.deleteProperty(process.env, 'FF_TESTER_FEATURES')
			_resetFeatureFlagConfig()
		})

		it('sends push_sent with cap_hit true once for a push the cap held back, and sends nothing', async () => {
			process.env.FF_TESTER_ACTOR_IDS = 'human'
			process.env.FF_TESTER_FEATURES = 'push-day-cap'
			_resetFeatureFlagConfig()
			vi.mocked(trackPushSent).mockClear()
			const { db, mockResults } = createTestContext()
			mockResults.selectQueue = [
				[flowNote('n-1')],
				[flowPrefs],
				[flowNote('n-1')], // the same event again
				[flowPrefs],
			]
			const ledger = new PushLedger()
			for (const e of earlier) ledger.record({ ...e })
			const sender = { isEnabled: () => true, sendToActor: vi.fn() }
			const fanout = new NotificationPushFanout(
				db,
				new EventEmitter() as never,
				[sender as unknown as PushChannel],
				ledger,
			)
			await fanout.handleEvent(event)
			await fanout.handleEvent(event)
			expect(sender.sendToActor).not.toHaveBeenCalled()
			expect(trackPushSent).toHaveBeenCalledTimes(1)
			expect(trackPushSent).toHaveBeenCalledWith(
				expect.objectContaining({ notificationId: 'n-1', capHit: true }),
			)
		})
	})

	it('sends no notification_sent for a notification the policy keeps in the app', async () => {
		vi.mocked(trackNotificationSent).mockClear()
		const { fanout, sender } = setup([notif({ targetActorId: 'agent' })])
		await fanout.handleEvent(event)
		expect(sender.sendToActor).not.toHaveBeenCalled()
		expect(trackNotificationSent).not.toHaveBeenCalled()
	})

	it('pushes to the target actor of a created notification', async () => {
		const { fanout, sender } = setup([notif()])
		await fanout.handleEvent(event)
		expect(sender.sendToActor).toHaveBeenCalledWith(
			'human',
			expect.objectContaining({ title: 'Hello', notificationId: 'n-1', objectId: 'obj' }),
		)
	})

	it('marks a needs_input push time-sensitive and carries the pending count as badge', async () => {
		const { fanout, sender } = setup([], true, [
			[notif({ type: 'needs_input', metadata: null })],
			[], // preferences
			[], // decision lookup
			[{ value: 4 }],
		])
		await fanout.handleEvent(event)
		expect(sender.sendToActor).toHaveBeenCalledWith(
			'human',
			expect.objectContaining({ interruption: 'time-sensitive', badge: 4 }),
		)
	})

	it('sends an active push with no badge when the count is unavailable', async () => {
		const { fanout, sender } = setup([], true, [[notif()], [], []])
		await fanout.handleEvent(event)
		expect(sender.sendToActor).toHaveBeenCalledWith(
			'human',
			expect.objectContaining({ interruption: 'active', badge: null }),
		)
	})

	it('skips untargeted and self-targeted notifications', async () => {
		for (const over of [{ targetActorId: null }, { targetActorId: 'agent' }]) {
			const { fanout, sender } = setup([notif(over)])
			await fanout.handleEvent(event)
			expect(sender.sendToActor).not.toHaveBeenCalled()
		}
	})

	it('does no DB work when push is disabled', async () => {
		const { fanout, sender } = setup([notif()], false)
		await fanout.handleEvent(event)
		expect(sender.sendToActor).not.toHaveBeenCalled()
	})

	it('only reacts to notification/created events on the bridge', async () => {
		const { fanout, sender, bridge } = setup([notif()])
		fanout.start()
		bridge.emit('event', { ...event, entity_type: 'object' })
		await new Promise((r) => setTimeout(r, 10))
		expect(sender.sendToActor).not.toHaveBeenCalled()
		bridge.emit('event', event)
		await vi.waitFor(() => expect(sender.sendToActor).toHaveBeenCalled())
	})

	describe('decision pushes', () => {
		const decision = {
			title: 'Is the onboarding bet worth running?',
			summary: '3 of 5 signups stall on step 2.',
			ask: 'This changes what every new customer sees first, so I will not ship it alone.',
			options: [
				{ label: 'Ship it', recommended: true, consequences: ['a', 'b'] },
				{ label: 'Hold', consequences: ['c', 'd'] },
			],
		}
		const comment = (over: Record<string, unknown> = {}) => ({
			id: 99,
			data: { content: 'World', mentions: ['human'], decision, parentEventId: 12, ...over },
		})
		const needsInput = notif({ type: 'needs_input', metadata: null })

		it('attaches the decision, using its title and ask as the alert', async () => {
			const { fanout, sender } = setup([], true, [[needsInput], [], [comment()]])
			await fanout.handleEvent(event)
			expect(sender.sendToActor).toHaveBeenCalledWith(
				'human',
				expect.objectContaining({
					title: decision.title,
					body: decision.ask,
					decision: {
						eventId: 99,
						parentEventId: 12,
						objectId: 'obj',
						options: [{ label: 'Ship it' }, { label: 'Hold' }],
						recommended: 0,
					},
				}),
			)
		})

		it('forwards destructive options to the push decision', async () => {
			const risky = {
				...decision,
				options: [
					{ label: 'Send', recommended: true, destructive: true, consequences: ['a', 'b'] },
					{ label: 'Hold', consequences: ['c', 'd'] },
				],
			}
			const { fanout, sender } = setup([], true, [[needsInput], [], [comment({ decision: risky })]])
			await fanout.handleEvent(event)
			expect(sender.sendToActor).toHaveBeenCalledWith(
				'human',
				expect.objectContaining({
					decision: expect.objectContaining({
						options: [{ label: 'Send', destructive: true }, { label: 'Hold' }],
					}),
				}),
			)
		})

		it('falls back to a plain push when the comment does not match the notification', async () => {
			for (const over of [{ content: 'other' }, { mentions: ['someone-else'] }, { decision: {} }]) {
				const { fanout, sender } = setup([], true, [[needsInput], [], [comment(over)]])
				await fanout.handleEvent(event)
				expect(sender.sendToActor).toHaveBeenCalledWith(
					'human',
					expect.objectContaining({ title: 'Hello', decision: null }),
				)
			}
		})

		it('does not look for a decision on other notification types', async () => {
			const { fanout, sender } = setup([notif({ type: 'good_news' })])
			await fanout.handleEvent(event)
			expect(sender.sendToActor).toHaveBeenCalledWith(
				'human',
				expect.objectContaining({ decision: null }),
			)
		})
	})
	describe('multiple channels', () => {
		function setupChannels(channels: PushChannel[]) {
			const { db, mockResults } = createTestContext()
			mockResults.select = [notif()]
			const fanout = new NotificationPushFanout(db, new EventEmitter() as never, channels)
			return fanout
		}

		it('sends the same message to every enabled channel and skips disabled ones', async () => {
			const apns = { isEnabled: () => true, sendToActor: vi.fn() }
			const web = { isEnabled: () => true, sendToActor: vi.fn() }
			const off = { isEnabled: () => false, sendToActor: vi.fn() }
			await setupChannels([apns, web, off]).handleEvent(event)
			expect(apns.sendToActor).toHaveBeenCalledTimes(1)
			expect(web.sendToActor).toHaveBeenCalledWith('human', apns.sendToActor.mock.calls[0]?.[1])
			expect(off.sendToActor).not.toHaveBeenCalled()
		})

		it('still delivers on the other channels when one rejects', async () => {
			const broken = {
				isEnabled: () => true,
				sendToActor: vi.fn().mockRejectedValue(new Error('x')),
			}
			const web = { isEnabled: () => true, sendToActor: vi.fn() }
			await setupChannels([broken, web]).handleEvent(event)
			expect(web.sendToActor).toHaveBeenCalledTimes(1)
		})
	})
	describe('push policy wiring', () => {
		const forYou = (id: string, over: Record<string, unknown> = {}) =>
			notif({
				id,
				type: 'needs_input',
				metadata: { kind: 'for_you', rank: 1, headline: 'x', ...over },
			})

		it('does not push a notification that carries no push category (digest-only)', async () => {
			const { fanout, sender } = setup([notif({ type: 'good_news', metadata: null })])
			await fanout.handleEvent(event)
			expect(sender.sendToActor).not.toHaveBeenCalled()
		})

		it('skips a category the actor switched off', async () => {
			const prefs = { categories: { conversation: false }, mutedWorkspaceIds: [] }
			const { fanout, sender } = setup([], true, [[notif()], [prefs]])
			await fanout.handleEvent(event)
			expect(sender.sendToActor).not.toHaveBeenCalled()
		})

		it('passes the collapse key through and downgrades to passive in quiet hours', async () => {
			const prefs = {
				timezone: null,
				quietHoursStart: 0,
				quietHoursEnd: 1439,
				categories: {},
				mutedWorkspaceIds: [],
			}
			const n = notif({ metadata: { push_category: 'conversation', push_collapse_key: 'chat:c1' } })
			const { fanout, sender } = setup([], true, [[n], [prefs], [{ value: 1 }]])
			await fanout.handleEvent(event)
			expect(sender.sendToActor).toHaveBeenCalledWith(
				'human',
				expect.objectContaining({ collapseKey: 'chat:c1', interruption: 'passive' }),
			)
		})

		it('rate limits a second push with the same collapse key', async () => {
			const n = notif({ metadata: { push_category: 'conversation', push_collapse_key: 'chat:c1' } })
			const { fanout, sender } = setup([], true, [
				[n],
				[],
				[],
				[{ value: 1 }],
				[{ ...n, id: 'n-2' }],
				[],
			])
			await fanout.handleEvent(event)
			await fanout.handleEvent({ ...event, entity_id: 'n-2' })
			expect(sender.sendToActor).toHaveBeenCalledTimes(1)
		})

		it('sends one rollup instead of a push per For You card', async () => {
			const others = [
				{ id: 'c1', metadata: { kind: 'for_you' }, createdAt: new Date() },
				{ id: 'c2', metadata: { kind: 'for_you' }, createdAt: new Date() },
			]
			const { fanout, sender } = setup([], true, [[forYou('n-1')], [], others, [{ value: 3 }]])
			await fanout.handleEvent(event)
			expect(sender.sendToActor).toHaveBeenCalledTimes(1)
			expect(sender.sendToActor).toHaveBeenCalledWith(
				'human',
				expect.objectContaining({
					title: '3 things need you',
					collapseKey: 'foryou:ws',
					interruption: 'time-sensitive',
					badge: 3,
					objectId: null,
					decision: null,
				}),
			)
		})

		it('never rolls a critical For You card up', async () => {
			const { fanout, sender } = setup([], true, [
				[forYou('n-1', { priority: 'critical' })],
				[],
				[],
				[{ value: 3 }],
			])
			await fanout.handleEvent(event)
			expect(sender.sendToActor).toHaveBeenCalledWith(
				'human',
				expect.objectContaining({ title: 'Hello', interruption: 'time-sensitive' }),
			)
		})

		describe('push_delay_seconds', () => {
			const delayed = notif({
				metadata: {
					push_category: 'conversation',
					push_delay_seconds: 30,
					conversation_id: '11111111-1111-4111-8111-111111111111',
					message_id: 5,
				},
			})
			afterEach(() => vi.useRealTimers())

			it('holds the push, then skips it when the conversation was read meanwhile', async () => {
				vi.useFakeTimers()
				const { fanout, sender } = setup([], true, [
					[delayed],
					[], // preferences
					[delayed], // re-read after the wait
					[{ lastRead: 5 }], // participant read up to message 5
				])
				await fanout.handleEvent(event)
				expect(sender.sendToActor).not.toHaveBeenCalled()
				await vi.advanceTimersByTimeAsync(31_000)
				expect(sender.sendToActor).not.toHaveBeenCalled()
			})

			it('sends once after the wait when still unread, and never twice', async () => {
				vi.useFakeTimers()
				const { fanout, sender } = setup([], true, [
					[delayed],
					[], // preferences, first event
					[delayed],
					[], // preferences, duplicate event
					[delayed], // re-read after the wait
					[{ lastRead: 3 }], // read check
					[], // preferences
					[{ value: 1 }], // badge
				])
				await fanout.handleEvent(event)
				await fanout.handleEvent(event) // duplicate event: a timer is already pending
				expect(sender.sendToActor).not.toHaveBeenCalled()
				await vi.advanceTimersByTimeAsync(31_000)
				expect(sender.sendToActor).toHaveBeenCalledTimes(1)
			})

			describe('thread replies', () => {
				const threadReply = notif({
					metadata: {
						push_category: 'conversation',
						push_delay_seconds: 30,
						conversation_id: '11111111-1111-4111-8111-111111111111',
						message_id: 5,
						thread_root_id: 2,
					},
				})

				it('skips the push once the thread was read up to the reply', async () => {
					vi.useFakeTimers()
					const { fanout, sender } = setup([], true, [
						[threadReply],
						[], // preferences
						[threadReply], // re-read after the wait
						[{ lastRead: 5 }], // the thread's cursor, not the chat's
					])
					await fanout.handleEvent(event)
					await vi.advanceTimersByTimeAsync(31_000)
					expect(sender.sendToActor).not.toHaveBeenCalled()
				})

				it('still sends when only the chat was read: reading the chat is not reading the thread', async () => {
					vi.useFakeTimers()
					const { fanout, sender } = setup([], true, [
						[threadReply],
						[], // preferences
						[threadReply], // re-read after the wait
						[], // no thread cursor row: the thread was never opened
						[], // preferences
						[{ value: 1 }], // badge
					])
					await fanout.handleEvent(event)
					await vi.advanceTimersByTimeAsync(31_000)
					expect(sender.sendToActor).toHaveBeenCalledWith(
						'human',
						expect.objectContaining({ threadRootId: 2 }),
					)
				})
			})

			it('still sends a push-only row (stored seen) after the wait', async () => {
				vi.useFakeTimers()
				const pushOnly = {
					...delayed,
					status: 'seen',
					metadata: { ...(delayed.metadata as Record<string, unknown>), push_only: true },
				}
				const { fanout, sender } = setup([], true, [
					[pushOnly],
					[], // preferences
					[pushOnly], // re-read after the wait
					[{ lastRead: 3 }], // read check
					[], // preferences
					[{ value: 0 }], // badge
				])
				await fanout.handleEvent(event)
				await vi.advanceTimersByTimeAsync(31_000)
				expect(sender.sendToActor).toHaveBeenCalledTimes(1)
			})

			it('drops a seen row that is not push-only', async () => {
				vi.useFakeTimers()
				const { fanout, sender } = setup([], true, [
					[delayed],
					[],
					[{ ...delayed, status: 'seen' }],
				])
				await fanout.handleEvent(event)
				await vi.advanceTimersByTimeAsync(31_000)
				expect(sender.sendToActor).not.toHaveBeenCalled()
			})

			it('drops the push when the notification is no longer pending', async () => {
				vi.useFakeTimers()
				const { fanout, sender } = setup([], true, [
					[delayed],
					[],
					[{ ...delayed, status: 'resolved' }],
				])
				await fanout.handleEvent(event)
				await vi.advanceTimersByTimeAsync(31_000)
				expect(sender.sendToActor).not.toHaveBeenCalled()
			})
		})
	})
})

describe('NotificationPushFanout clear on handled', () => {
	const leftEvent = { ...event, action: 'resolved' }
	const sentEntry = (over: Partial<RecentPush> = {}): RecentPush => ({
		notificationId: 'n-1',
		actorId: 'human',
		workspaceId: 'ws',
		category: 'needs_you',
		collapseKey: null,
		at: Date.now(),
		sent: true,
		forYou: false,
		critical: false,
		rollup: false,
		...over,
	})
	function setupClear(queue: unknown[][], entries: RecentPush[]) {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = queue
		const ledger = new PushLedger()
		// copy: the ledger mutates entries (cleared flag), so scenarios must not share them
		for (const e of entries) ledger.record({ ...e })
		const sender = { isEnabled: () => true, sendToActor: vi.fn(), sendClearToActor: vi.fn() }
		const fanout = new NotificationPushFanout(
			db,
			new EventEmitter() as never,
			[sender as unknown as PushChannel],
			ledger,
		)
		return { fanout, sender, ledger }
	}

	it('sends one clear when a pushed card is answered, and none the second time', async () => {
		const { fanout, sender } = setupClear(
			[[notif({ status: 'resolved' })], [{ value: 3 }], [notif({ status: 'resolved' })]],
			[sentEntry()],
		)
		await fanout.handleLeftPending(leftEvent)
		await fanout.handleLeftPending(leftEvent)
		expect(sender.sendClearToActor).toHaveBeenCalledTimes(1)
		expect(sender.sendClearToActor).toHaveBeenCalledWith('human', {
			workspaceId: 'ws',
			notificationIds: ['n-1'],
			collapseKey: null,
			badge: 3,
		})
	})

	it('sends nothing for a row that never pushed', async () => {
		const { fanout, sender } = setupClear([[notif({ status: 'resolved' })]], [])
		await fanout.handleLeftPending(leftEvent)
		expect(sender.sendClearToActor).not.toHaveBeenCalled()
	})

	it('sends nothing while the row is still pending', async () => {
		const { fanout, sender } = setupClear([[notif({ status: 'pending' })]], [sentEntry()])
		await fanout.handleLeftPending({ ...event, action: 'updated' })
		expect(sender.sendClearToActor).not.toHaveBeenCalled()
	})

	it('clears the collapse key only when no other card behind it is pending', async () => {
		const entries = [
			sentEntry({ collapseKey: 'object:obj' }),
			sentEntry({ notificationId: 'n-2', collapseKey: 'object:obj' }),
		]
		const stillPending = setupClear(
			[[notif({ status: 'resolved' })], [{ value: 1 }], [{ value: 1 }]],
			entries,
		)
		await stillPending.fanout.handleLeftPending(leftEvent)
		expect(stillPending.sender.sendClearToActor).toHaveBeenCalledWith(
			'human',
			expect.objectContaining({ notificationIds: ['n-1'], collapseKey: null }),
		)

		const allDone = setupClear(
			[[notif({ status: 'resolved' })], [{ value: 0 }], [{ value: 0 }]],
			entries,
		)
		await allDone.fanout.handleLeftPending(leftEvent)
		expect(allDone.sender.sendClearToActor).toHaveBeenCalledWith(
			'human',
			expect.objectContaining({ notificationIds: ['n-1'], collapseKey: 'object:obj' }),
		)
	})

	it('clears a push-only chat reply once the chat is read past it', async () => {
		const chatRow = notif({
			status: 'seen',
			metadata: { conversation_id: '11111111-1111-4111-8111-111111111111', message_id: 5 },
		})
		const { fanout, sender } = setupClear(
			[[chatRow], [{ lastRead: 7 }], [{ value: 0 }]],
			[sentEntry({ category: 'conversation' })],
		)
		await fanout.handleChatRead({
			...event,
			actor_id: 'human',
			action: 'conversation_participant_state_updated',
			entity_type: 'conversation',
			entity_id: '11111111-1111-4111-8111-111111111111',
		})
		expect(sender.sendClearToActor).toHaveBeenCalledWith(
			'human',
			expect.objectContaining({ notificationIds: ['n-1'] }),
		)
	})

	it('leaves a chat reply alone when the read cursor is behind it', async () => {
		const chatRow = notif({
			status: 'seen',
			metadata: { conversation_id: '11111111-1111-4111-8111-111111111111', message_id: 9 },
		})
		const { fanout, sender } = setupClear([[chatRow], [{ lastRead: 7 }]], [sentEntry()])
		await fanout.handleChatRead({
			...event,
			actor_id: 'human',
			action: 'conversation_participant_state_updated',
			entity_type: 'conversation',
			entity_id: '11111111-1111-4111-8111-111111111111',
		})
		expect(sender.sendClearToActor).not.toHaveBeenCalled()
	})
})

describe('NotificationPushFanout channel switches', () => {
	const prefsRow = (over: Record<string, unknown>) => ({
		timezone: null,
		quietHoursStart: null,
		quietHoursEnd: null,
		categories: { needs_you: true, conversation: true, digest: true, tips: true },
		browserCategories: null,
		mutedWorkspaceIds: [],
		...over,
	})

	async function run(prefs: Record<string, unknown>) {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [[notif()], [prefsRow(prefs)]]
		const phone = { channelKind: 'push', isEnabled: () => true, sendToActor: vi.fn() }
		const browser = { channelKind: 'browser', isEnabled: () => true, sendToActor: vi.fn() }
		const fanout = new NotificationPushFanout(db, new EventEmitter() as never, [
			phone as unknown as PushChannel,
			browser as unknown as PushChannel,
		])
		await fanout.handleEvent(event)
		return { phone, browser }
	}

	it('sends to the phone and the browser when both are on', async () => {
		const { phone, browser } = await run({})
		expect(phone.sendToActor).toHaveBeenCalledTimes(1)
		expect(browser.sendToActor).toHaveBeenCalledTimes(1)
	})

	it('keeps the phone push when only the browser switch is off', async () => {
		const { phone, browser } = await run({ browserCategories: { conversation: false } })
		expect(phone.sendToActor).toHaveBeenCalledTimes(1)
		expect(browser.sendToActor).not.toHaveBeenCalled()
	})

	it('keeps the browser push when only the push switch is off', async () => {
		const { phone, browser } = await run({
			categories: { needs_you: true, conversation: false, digest: true, tips: true },
			browserCategories: { conversation: true },
		})
		expect(phone.sendToActor).not.toHaveBeenCalled()
		expect(browser.sendToActor).toHaveBeenCalledTimes(1)
	})

	it('sends notification_sent only for a notification that reaches a channel', async () => {
		vi.mocked(trackNotificationSent).mockClear()
		await run({})
		expect(trackNotificationSent).toHaveBeenCalledTimes(1)
	})

	it('sends no notification_sent when every channel we hold is switched off', async () => {
		vi.mocked(trackNotificationSent).mockClear()
		// Push switch on, browser switch off, and the browser is the only channel registered:
		// the policy lets the notification through but no target is left to receive it.
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [
			[notif()],
			[prefsRow({ browserCategories: { conversation: false } })],
		]
		const browser = { channelKind: 'browser', isEnabled: () => true, sendToActor: vi.fn() }
		const fanout = new NotificationPushFanout(db, new EventEmitter() as never, [
			browser as unknown as PushChannel,
		])
		await fanout.handleEvent(event)
		expect(browser.sendToActor).not.toHaveBeenCalled()
		expect(trackNotificationSent).not.toHaveBeenCalled()
	})

	it('treats a browser switch never asked about as the push switch', async () => {
		const { phone, browser } = await run({
			categories: { needs_you: true, conversation: false, digest: true, tips: true },
		})
		expect(phone.sendToActor).not.toHaveBeenCalled()
		expect(browser.sendToActor).not.toHaveBeenCalled()
	})
})
