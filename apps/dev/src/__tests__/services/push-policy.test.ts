import { describe, expect, it } from 'vitest'
import {
	DEFAULT_PUSH_PREFS,
	LIMITS,
	type PolicyNotification,
	type PushCard,
	PushLedger,
	type PushPrefs,
	type RecentPush,
	channelsWanted,
	dueAtOf,
	evaluatePush,
	floorsOnlyHold,
	formatDeadline,
	inQuietHours,
	localMinuteOfDay,
	pushCategoryOf,
	withDeadline,
} from '../../services/push-policy'

const NOW = new Date('2026-06-01T12:00:00Z')
const MIN = 60_000
const ACTOR = 'human'

const note = (over: Partial<PolicyNotification> = {}): PolicyNotification => ({
	id: 'n-new',
	type: 'message',
	workspaceId: 'ws',
	targetActorId: ACTOR,
	createdAt: NOW,
	metadata: {},
	...over,
})
const prefs = (over: Partial<PushPrefs> = {}): PushPrefs => ({ ...DEFAULT_PUSH_PREFS, ...over })
const recent = (over: Partial<RecentPush> = {}): RecentPush => ({
	notificationId: `r-${Math.random()}`,
	actorId: ACTOR,
	workspaceId: 'ws',
	category: 'conversation',
	collapseKey: null,
	at: NOW.getTime() - MIN,
	sent: true,
	forYou: false,
	critical: false,
	rollup: false,
	...over,
})
const forYouNote = (over: Record<string, unknown> = {}) =>
	note({ type: 'needs_input', metadata: { kind: 'for_you', ...over } })
const card = (over: Partial<RecentPush> = {}) =>
	recent({ category: 'needs_you', forYou: true, sent: false, ...over })

const run = (
	n: PolicyNotification,
	opts: { prefs?: PushPrefs; recentPushes?: RecentPush[]; now?: Date; dayCap?: boolean } = {},
) =>
	evaluatePush({
		notification: n,
		category: pushCategoryOf(n),
		prefs: opts.prefs ?? DEFAULT_PUSH_PREFS,
		now: opts.now ?? NOW,
		recentPushes: opts.recentPushes ?? [],
		dayCap: opts.dayCap,
	})

describe('pushCategoryOf', () => {
	it('infers needs_you for needs_input and digest for everything else', () => {
		expect(pushCategoryOf(note({ type: 'needs_input' }))).toBe('needs_you')
		expect(pushCategoryOf(note({ type: 'good_news' }))).toBe('digest')
	})
	it('honours a valid metadata.push_category and ignores an invalid one', () => {
		expect(pushCategoryOf(note({ metadata: { push_category: 'conversation' } }))).toBe(
			'conversation',
		)
		expect(pushCategoryOf(note({ metadata: { push_category: 'bogus' } }))).toBe('digest')
	})
})

describe('categories and muting', () => {
	const conv = note({ metadata: { push_category: 'conversation' } })

	it('sends needs_you time-sensitive and conversation active', () => {
		expect(run(note({ type: 'needs_input' }))).toMatchObject({
			action: 'send',
			interruption: 'time-sensitive',
		})
		expect(run(conv)).toMatchObject({ action: 'send', interruption: 'active' })
	})

	it('skips a disabled category, including needs_you', () => {
		const off = (c: string) =>
			prefs({ categories: { ...DEFAULT_PUSH_PREFS.categories, [c]: false } })
		expect(run(conv, { prefs: off('conversation') })).toMatchObject({
			action: 'skip',
			reason: 'category-disabled',
		})
		expect(run(note({ type: 'needs_input' }), { prefs: off('needs_you') }).action).toBe('skip')
	})

	it('Flow activity is off until chosen, then pushes one banner per flow', () => {
		const flow = note({
			metadata: { push_category: 'flow_activity', push_collapse_key: 'flow:f1' },
		})
		expect(run(flow)).toMatchObject({ action: 'skip', reason: 'category-disabled' })
		const on = prefs({ categories: { ...DEFAULT_PUSH_PREFS.categories, flow_activity: true } })
		expect(run(flow, { prefs: on })).toMatchObject({ action: 'send', collapseKey: 'flow:f1' })
		expect(channelsWanted(on, 'flow_activity')).toEqual({ push: true, browser: true })
		expect(
			channelsWanted({ ...on, browserCategories: { flow_activity: false } }, 'flow_activity'),
		).toEqual({ push: true, browser: false })
	})

	it('keeps a kind that is off for push but on in the browser, and skips it only when both are off', () => {
		const pushOff = { ...DEFAULT_PUSH_PREFS.categories, conversation: false }
		expect(
			run(conv, {
				prefs: prefs({ categories: pushOff, browserCategories: { conversation: true } }),
			}).action,
		).toBe('send')
		expect(
			run(conv, {
				prefs: prefs({ categories: pushOff, browserCategories: { conversation: false } }),
			}),
		).toMatchObject({ action: 'skip', reason: 'category-disabled' })
	})

	it('reads a kind never asked about for the browser from its push switch', () => {
		const pushOff = { ...DEFAULT_PUSH_PREFS.categories, tips: false }
		expect(channelsWanted({ categories: pushOff }, 'tips')).toEqual({ push: false, browser: false })
		expect(channelsWanted({ categories: pushOff, browserCategories: {} }, 'tips')).toEqual({
			push: false,
			browser: false,
		})
		expect(
			channelsWanted({ categories: pushOff, browserCategories: { tips: true } }, 'tips'),
		).toEqual({ push: false, browser: true })
		expect(
			channelsWanted(
				{ categories: DEFAULT_PUSH_PREFS.categories, browserCategories: { tips: false } },
				'tips',
			),
		).toEqual({ push: true, browser: false })
	})

	it('skips digest and tips unless push_force is set', () => {
		for (const push_category of ['digest', 'tips']) {
			expect(run(note({ metadata: { push_category } }))).toMatchObject({
				action: 'skip',
				reason: 'digest-only',
			})
			expect(run(note({ metadata: { push_category, push_force: true } })).action).toBe('send')
		}
		expect(run(note({ type: 'good_news' })).reason).toBe('digest-only')
	})

	it('skips a muted workspace but still delivers needs_you as active', () => {
		const muted = prefs({ mutedWorkspaceIds: ['ws'] })
		expect(run(conv, { prefs: muted })).toMatchObject({ action: 'skip', reason: 'workspace-muted' })
		expect(run(note({ type: 'needs_input' }), { prefs: muted })).toMatchObject({
			action: 'send',
			interruption: 'active',
		})
		expect(run(conv, { prefs: prefs({ mutedWorkspaceIds: ['other'] }) }).action).toBe('send')
	})
})

describe('quiet hours', () => {
	it('computes local minutes in the actor timezone, UTC when null or invalid', () => {
		expect(localMinuteOfDay(NOW, null)).toBe(720)
		expect(localMinuteOfDay(NOW, 'Not/AZone')).toBe(720)
		expect(localMinuteOfDay(NOW, 'Europe/Oslo')).toBe(14 * 60) // CEST, UTC+2
		expect(localMinuteOfDay(NOW, 'America/New_York')).toBe(8 * 60)
		expect(localMinuteOfDay(new Date('2026-06-01T22:30:00Z'), 'Asia/Kolkata')).toBe(4 * 60)
	})

	it('handles a same-day window with an exclusive end', () => {
		const p = prefs({ quietHoursStart: 12 * 60, quietHoursEnd: 13 * 60 })
		expect(inQuietHours(p, NOW)).toBe(true)
		expect(inQuietHours(p, new Date('2026-06-01T13:00:00Z'))).toBe(false)
		expect(inQuietHours(p, new Date('2026-06-01T11:59:00Z'))).toBe(false)
	})

	it('wraps a window past midnight', () => {
		const p = prefs({ quietHoursStart: 22 * 60, quietHoursEnd: 7 * 60 })
		expect(inQuietHours(p, new Date('2026-06-01T23:00:00Z'))).toBe(true)
		expect(inQuietHours(p, new Date('2026-06-02T02:00:00Z'))).toBe(true)
		expect(inQuietHours(p, new Date('2026-06-02T06:59:00Z'))).toBe(true)
		expect(inQuietHours(p, new Date('2026-06-02T07:00:00Z'))).toBe(false)
		expect(inQuietHours(p, NOW)).toBe(false)
	})

	it('applies the window in the actor timezone, not the server one', () => {
		const p = prefs({ timezone: 'Europe/Oslo', quietHoursStart: 22 * 60, quietHoursEnd: 7 * 60 })
		// 21:30Z is 23:30 in Oslo (inside); 12:00Z is 14:00 (outside)
		expect(inQuietHours(p, new Date('2026-06-01T21:30:00Z'))).toBe(true)
		expect(inQuietHours(p, NOW)).toBe(false)
		expect(inQuietHours({ ...p, timezone: null }, new Date('2026-06-01T21:30:00Z'))).toBe(false)
	})

	it('treats null or equal bounds as no quiet hours', () => {
		expect(inQuietHours(prefs({ quietHoursStart: 100, quietHoursEnd: null }), NOW)).toBe(false)
		expect(inQuietHours(prefs({ quietHoursStart: 100, quietHoursEnd: 100 }), NOW)).toBe(false)
	})

	it('downgrades to passive but never drops needs_you or conversation', () => {
		const p = prefs({ quietHoursStart: 11 * 60, quietHoursEnd: 13 * 60 })
		expect(run(note({ type: 'needs_input' }), { prefs: p })).toMatchObject({
			action: 'send',
			interruption: 'passive',
			reason: 'quiet-hours',
		})
		expect(run(note({ metadata: { push_category: 'conversation' } }), { prefs: p })).toMatchObject({
			action: 'send',
			interruption: 'passive',
		})
	})
})

describe('rate limits', () => {
	const conv = (key?: string) =>
		note({
			metadata: { push_category: 'conversation', ...(key ? { push_collapse_key: key } : {}) },
		})

	const sent = (n: number) =>
		Array.from({ length: n }, (_, i) => recent({ at: NOW.getTime() - (i + 3) * MIN }))

	it('allows 20 conversation pushes an hour, then summarises instead of dropping', () => {
		expect(run(conv(), { recentPushes: sent(LIMITS.conversationPerHour - 1) }).action).toBe('send')
		expect(run(conv(), { recentPushes: sent(LIMITS.conversationPerHour) })).toMatchObject({
			action: 'rollup',
			reason: 'chat-rollup',
			rollupCount: 1,
			interruption: 'active',
			collapseKey: 'chat-rollup:ws',
		})
	})

	it('counts the replies held back and refreshes the summary quietly', () => {
		const held = (n: number) =>
			Array.from({ length: n }, (_, i) =>
				recent({ collapseKey: 'chat-rollup:ws', at: NOW.getTime() - (i + 1) * MIN }),
			)
		const verdict = run(conv(), {
			recentPushes: [...sent(LIMITS.conversationPerHour), ...held(2)],
		})
		expect(verdict).toMatchObject({ action: 'rollup', rollupCount: 3, interruption: 'passive' })
	})

	it('never rate-limits a message a person wrote', () => {
		const human = note({
			metadata: { push_category: 'conversation', push_collapse_key: 'chat:1', from_human: true },
		})
		const busy = [
			...Array.from({ length: 8 }, (_, i) => recent({ at: NOW.getTime() - (i + 3) * MIN })),
			recent({ collapseKey: 'chat:1', at: NOW.getTime() - 30_000 }),
		]
		expect(run(human, { recentPushes: busy }).action).toBe('send')
	})

	it('forgets pushes older than an hour and other actors’ pushes', () => {
		const old = Array.from({ length: 6 }, () => recent({ at: NOW.getTime() - 61 * MIN }))
		expect(run(conv(), { recentPushes: old }).action).toBe('send')
		const other = Array.from({ length: 6 }, () => recent({ actorId: 'someone-else' }))
		expect(run(conv(), { recentPushes: other }).action).toBe('send')
	})

	it('does not count unsent entries', () => {
		const unsent = Array.from({ length: 6 }, () => recent({ sent: false }))
		expect(run(conv(), { recentPushes: unsent }).action).toBe('send')
	})

	it('allows 1 push per collapse key per 2 minutes', () => {
		const one = (agoMs: number) => [recent({ collapseKey: 'chat:1', at: NOW.getTime() - agoMs })]
		expect(run(conv('chat:1'), { recentPushes: one(60_000) })).toMatchObject({
			action: 'skip',
			reason: 'rate-limit-collapse-key',
		})
		expect(run(conv('chat:1'), { recentPushes: one(121_000) }).action).toBe('send')
		expect(run(conv('chat:2'), { recentPushes: one(60_000) }).action).toBe('send')
	})

	it('allows 2 forced tips a day', () => {
		const tip = note({ metadata: { push_category: 'tips', push_force: true } })
		const tips = (n: number) =>
			Array.from({ length: n }, (_, i) =>
				recent({ category: 'tips', at: NOW.getTime() - (i + 1) * 60 * MIN }),
			)
		expect(run(tip, { recentPushes: tips(1) }).action).toBe('send')
		expect(run(tip, { recentPushes: tips(2) })).toMatchObject({
			action: 'skip',
			reason: 'rate-limit-day',
		})
	})

	describe('day cap on pushes, Ask cards included', () => {
		const flow = note({ metadata: { push_category: 'flow_activity' } })
		const flowOn = prefs({
			categories: { ...DEFAULT_PUSH_PREFS.categories, flow_activity: true },
		})
		const sentToday = (n: number, category: RecentPush['category'] = 'flow_activity') =>
			Array.from({ length: n }, (_, i) =>
				recent({ category, at: NOW.getTime() - (i + 1) * 60 * MIN }),
			)
		const runFlow = (recentPushes: RecentPush[], dayCap = true) =>
			run(flow, { dayCap, recentPushes, prefs: flowOn })
		const ask = note({ type: 'needs_input' })

		it('is three a day', () => {
			expect(LIMITS.pushesPerDay).toBe(3)
		})

		it('holds the fourth push in 24 hours and marks it as a cap hit', () => {
			expect(runFlow(sentToday(LIMITS.pushesPerDay - 1)).action).toBe('send')
			expect(runFlow(sentToday(LIMITS.pushesPerDay))).toMatchObject({
				action: 'skip',
				reason: 'rate-limit-push-day',
				capHit: true,
			})
			const mixed = [...sentToday(2, 'flow_activity'), ...sentToday(1, 'tips')]
			expect(runFlow(mixed)).toMatchObject({ reason: 'rate-limit-push-day' })
		})

		it('ignores pushes older than 24 hours', () => {
			const old = Array.from({ length: 8 }, () => recent({ at: NOW.getTime() - 25 * 60 * MIN }))
			expect(runFlow(old).action).toBe('send')
		})

		it('does nothing when the flag is off', () => {
			expect(runFlow(sentToday(8), false).action).toBe('send')
			expect(run(ask, { dayCap: false, recentPushes: sentToday(8, 'needs_you') }).action).toBe(
				'send',
			)
		})

		it('holds an Ask card past the cap and counts Ask cards that already went out', () => {
			const asks = sentToday(LIMITS.pushesPerDay, 'needs_you')
			expect(run(ask, { dayCap: true, recentPushes: asks })).toMatchObject({
				action: 'skip',
				reason: 'rate-limit-push-day',
				capHit: true,
			})
			// Two Ask cards plus one other push use up the three.
			const mixed = [...sentToday(2, 'needs_you'), ...sentToday(1, 'flow_activity')]
			expect(run(ask, { dayCap: true, recentPushes: mixed }).reason).toBe('rate-limit-push-day')
			expect(runFlow(asks).reason).toBe('rate-limit-push-day')
		})

		it('holds a decision card the same way', () => {
			const decision = forYouNote({ priority: 'critical' })
			expect(run(decision, { dayCap: true, recentPushes: sentToday(3, 'needs_you') }).reason).toBe(
				'rate-limit-push-day',
			)
		})

		it('lets a push for a deadline inside a few hours go out while the cap has room', () => {
			const due = new Date(NOW.getTime() + 2 * 60 * MIN).toISOString()
			const urgent = forYouNote({ due_at: due })
			expect(run(urgent, { dayCap: true, recentPushes: sentToday(2, 'needs_you') }).action).toBe(
				'send',
			)
			expect(run(urgent, { dayCap: true, recentPushes: sentToday(3, 'needs_you') }).action).toBe(
				'skip',
			)
		})

		it('never holds an agent chat reply and does not count one', () => {
			const conv = note({ metadata: { push_category: 'conversation' } })
			const chatter = sentToday(8, 'conversation')
			// Spread over the day so the hourly chat limit is not the thing under test.
			const spread = chatter.map((r, i) => ({ ...r, at: NOW.getTime() - (i + 1) * 120 * MIN }))
			expect(run(conv, { dayCap: true, recentPushes: spread }).action).toBe('send')
			expect(runFlow(spread).action).toBe('send')
			expect(run(ask, { dayCap: true, recentPushes: spread }).action).toBe('send')
			// Even with the cap used up by other pushes, a reply still arrives.
			expect(run(conv, { dayCap: true, recentPushes: sentToday(5, 'needs_you') }).action).toBe(
				'send',
			)
		})

		it('never holds a message a person wrote', () => {
			const human = note({ metadata: { push_category: 'flow_activity', from_human: true } })
			expect(run(human, { dayCap: true, recentPushes: sentToday(8), prefs: flowOn }).action).toBe(
				'send',
			)
		})

		it('counts a banner refresh of the same For You rollup once', () => {
			const key = 'foryou:ws'
			const rollups = [1, 2, 3].map((i) =>
				recent({
					category: 'needs_you',
					rollup: true,
					forYou: true,
					collapseKey: key,
					at: NOW.getTime() - (4 - i) * MIN,
				}),
			)
			// Three refreshes of one banner are one buzz, so the cap has room left.
			expect(run(ask, { dayCap: true, recentPushes: rollups }).action).toBe('send')
		})
	})

	it('never rate limits needs_you', () => {
		const flood = Array.from({ length: 20 }, () => recent({ category: 'needs_you' }))
		expect(run(note({ type: 'needs_input' }), { recentPushes: flood }).action).toBe('send')
	})
})

describe('For You rollup', () => {
	it('sends individually below 3 cards in the window', () => {
		expect(run(forYouNote(), { recentPushes: [card({ notificationId: 'a' })] }).action).toBe('send')
	})

	it('rolls up when 3 cards (2 earlier + this one) landed within 10 minutes', () => {
		const v = run(forYouNote(), {
			recentPushes: [card({ notificationId: 'a' }), card({ notificationId: 'b' })],
		})
		expect(v).toMatchObject({
			action: 'rollup',
			rollupCount: 3,
			collapseKey: 'foryou:ws',
			interruption: 'time-sensitive',
		})
	})

	it('ignores cards older than 10 minutes, in other workspaces, or already counted twice', () => {
		const stale = [
			card({ notificationId: 'a', at: NOW.getTime() - 11 * MIN }),
			card({ notificationId: 'b' }),
		]
		expect(run(forYouNote(), { recentPushes: stale }).action).toBe('send')
		const elsewhere = [
			card({ notificationId: 'a', workspaceId: 'other' }),
			card({ notificationId: 'b' }),
		]
		expect(run(forYouNote(), { recentPushes: elsewhere }).action).toBe('send')
		const dupes = [card({ notificationId: 'a' }), card({ notificationId: 'a' })]
		expect(run(forYouNote(), { recentPushes: dupes }).action).toBe('send')
	})

	it('counts the current notification only once if it is also in the recent list', () => {
		const self = card({ notificationId: 'n-new' })
		expect(run(forYouNote(), { recentPushes: [self, card({ notificationId: 'a' })] }).action).toBe(
			'send',
		)
	})

	it('lets a critical or blocking card bypass the rollup, and does not count it', () => {
		const crowd = [card({ notificationId: 'a' }), card({ notificationId: 'b' })]
		expect(run(forYouNote({ priority: 'critical' }), { recentPushes: crowd }).action).toBe('send')
		expect(run(forYouNote({ blocking: true }), { recentPushes: crowd }).action).toBe('send')
		const withCritical = [
			card({ notificationId: 'a' }),
			card({ notificationId: 'b', critical: true }),
		]
		expect(run(forYouNote(), { recentPushes: withCritical }).action).toBe('send')
	})

	it('does not roll up needs_input that is not a For You card', () => {
		const crowd = [card({ notificationId: 'a' }), card({ notificationId: 'b' })]
		expect(run(note({ type: 'needs_input' }), { recentPushes: crowd }).action).toBe('send')
	})

	it('refreshes an earlier rollup quietly instead of buzzing again', () => {
		const earlier = [
			card({ notificationId: 'a' }),
			card({ notificationId: 'b', sent: true, rollup: true }),
			card({ notificationId: 'c' }),
		]
		expect(run(forYouNote(), { recentPushes: earlier })).toMatchObject({
			action: 'rollup',
			rollupCount: 4,
			interruption: 'passive',
		})
	})

	it('goes passive in quiet hours', () => {
		const p = prefs({ quietHoursStart: 11 * 60, quietHoursEnd: 13 * 60 })
		const v = run(forYouNote(), {
			prefs: p,
			recentPushes: [card({ notificationId: 'a' }), card({ notificationId: 'b' })],
		})
		expect(v).toMatchObject({ action: 'rollup', interruption: 'passive' })
	})
})

describe('push_delay_seconds', () => {
	const delayed = (ageMs: number) =>
		note({
			createdAt: new Date(NOW.getTime() - ageMs),
			metadata: { push_category: 'conversation', push_delay_seconds: 30 },
		})

	it('delays for the remaining time, then sends', () => {
		expect(run(delayed(5_000))).toMatchObject({ action: 'delay', delayMs: 25_000 })
		expect(run(delayed(30_000)).action).toBe('send')
	})

	it('ignores non-positive or non-numeric delays', () => {
		for (const push_delay_seconds of [0, -5, 'x', Number.NaN]) {
			const n = note({ metadata: { push_category: 'conversation', push_delay_seconds } })
			expect(run(n).action).toBe('send')
		}
	})
})

describe('PushLedger', () => {
	it('keeps recent entries per actor, replaces by notification id and prunes old ones', () => {
		const ledger = new PushLedger(3, 10 * MIN)
		const at = NOW.getTime()
		ledger.record(recent({ notificationId: 'a', at: at - 20 * MIN }))
		ledger.record(recent({ notificationId: 'b', at }))
		ledger.record(recent({ notificationId: 'b', at }))
		expect(ledger.recent(ACTOR, at).map((r) => r.notificationId)).toEqual(['b'])
		expect(ledger.hasSent(ACTOR, 'b')).toBe(true)
		expect(ledger.hasSent(ACTOR, 'zzz')).toBe(false)
		for (const id of ['c', 'd', 'e']) ledger.record(recent({ notificationId: id, at }))
		expect(ledger.recent(ACTOR, at)).toHaveLength(3)
	})
})

describe('evaluatePush for human decisions only', () => {
	const mention = (over: Partial<PolicyNotification> = {}) =>
		note({
			type: 'needs_input',
			objectId: 'obj-1',
			metadata: { source: 'comment_mention', from_agent: true },
			...over,
		})
	const gated = (n: PolicyNotification, extra: { hasDecision?: boolean } = {}) =>
		evaluatePush({
			notification: n,
			category: pushCategoryOf(n),
			prefs: DEFAULT_PUSH_PREFS,
			now: NOW,
			recentPushes: [],
			...extra,
		})

	it('still pushes an @mention a person wrote', () => {
		const fromPerson = mention({ metadata: { source: 'comment_mention', from_agent: false } })
		expect(gated(fromPerson).action).toBe('send')
	})

	it("skips an agent's plain @mention", () => {
		expect(gated(mention())).toMatchObject({ action: 'skip', reason: 'mention-without-decision' })
	})

	it('still pushes an @mention that carries a decision block', () => {
		expect(gated(mention(), { hasDecision: true }).action).toBe('send')
	})

	it('still pushes a card or question that is not a mention', () => {
		expect(gated(note({ type: 'needs_input', metadata: {} })).action).toBe('send')
		expect(
			gated(note({ type: 'needs_input', metadata: { push_category: 'needs_you' } })).action,
		).toBe('send')
	})

	it('collapses on the object when the producer gave no key', () => {
		const v = gated(note({ type: 'needs_input', objectId: 'obj-9', metadata: {} }))
		expect(v.collapseKey).toBe('object:obj-9')
	})

	it('keeps a key the producer chose', () => {
		const v = gated(
			note({ type: 'needs_input', objectId: 'obj-9', metadata: { push_collapse_key: 'mine' } }),
		)
		expect(v.collapseKey).toBe('mine')
	})
})

describe('floors only: pushes for a hard floor or a near deadline', () => {
	const mention = (over: Record<string, unknown> = {}) =>
		note({
			type: 'needs_input',
			objectId: 'obj-1',
			metadata: { source: 'comment_mention', from_agent: true, ...over },
		})
	const cardOf = (over: Partial<PushCard> = {}): PushCard => ({
		kind: 'decision',
		expiresAt: new Date(NOW.getTime() + 48 * 60 * MIN).toISOString(),
		critical: false,
		hold: null,
		...over,
	})
	const floors = (n: PolicyNotification, card: PushCard | null, floorsOnly = true) =>
		evaluatePush({
			notification: n,
			category: pushCategoryOf(n),
			prefs: DEFAULT_PUSH_PREFS,
			now: NOW,
			recentPushes: [],
			hasDecision: card !== null,
			card,
			floorsOnly,
		})

	it('holds a routine card with a far end date and says why', () => {
		expect(floors(mention(), cardOf())).toMatchObject({
			action: 'skip',
			reason: 'push-held-not-floor-or-due-soon',
			heldReason: 'not_floor_or_due_soon',
		})
	})

	it('sends a floor card', () => {
		expect(floors(mention(), cardOf({ kind: 'exception' })).action).toBe('send')
	})

	it('sends a card that ends in 6 hours, and one already past its end', () => {
		const in6h = new Date(NOW.getTime() + 6 * 60 * MIN).toISOString()
		const past = new Date(NOW.getTime() - MIN).toISOString()
		expect(floors(mention(), cardOf({ expiresAt: in6h })).action).toBe('send')
		expect(floors(mention(), cardOf({ expiresAt: past })).action).toBe('send')
	})

	it('holds a card that ends just past 24 hours', () => {
		const at25h = new Date(NOW.getTime() + 25 * 60 * MIN).toISOString()
		expect(floors(mention(), cardOf({ expiresAt: at25h })).action).toBe('skip')
	})

	it('sends a critical or blocking card', () => {
		expect(floors(mention(), cardOf({ critical: true })).action).toBe('send')
		expect(floors(mention({ blocking: true }), cardOf()).action).toBe('send')
		expect(floors(mention({ priority: 'critical' }), cardOf()).action).toBe('send')
	})

	it('holds a permission hold, even one that ends in 6 hours', () => {
		const hold = cardOf({
			hold: 'permission_hold',
			expiresAt: new Date(NOW.getTime() + 6 * 60 * MIN).toISOString(),
		})
		expect(floors(mention(), hold)).toMatchObject({
			action: 'skip',
			heldReason: 'permission_hold',
		})
	})

	it('holds the notice that an agent keeps running', () => {
		const notice = forYouNote({ source: 'self_start_limits', push_hold: 'keeps_running' })
		expect(floors(notice, null)).toMatchObject({ action: 'skip', heldReason: 'keeps_running' })
	})

	it('never holds a chat reply or a question in a chat', () => {
		const reply = note({ metadata: { push_category: 'conversation' } })
		expect(floors(reply, null).action).toBe('send')
		const person = note({ metadata: { push_category: 'conversation', from_human: true } })
		expect(floors(person, null).action).toBe('send')
		const question = note({
			type: 'needs_input',
			metadata: { push_category: 'needs_you', conversation_id: 'c-1' },
		})
		expect(floors(question, null).action).toBe('send')
	})

	it('leaves other For You rows alone', () => {
		expect(floors(forYouNote({ source: 'run_death' }), null).action).toBe('send')
	})

	it('behaves as before with the flag off', () => {
		expect(floors(mention(), cardOf(), false).action).toBe('send')
		const notice = forYouNote({ push_hold: 'keeps_running' })
		expect(floors(notice, null, false).action).toBe('send')
	})

	it('reads the end date from due_at when the card has none', () => {
		const soon = new Date(NOW.getTime() + 2 * 60 * MIN).toISOString()
		const n = mention({ due_at: soon })
		expect(floorsOnlyHold(n, cardOf({ expiresAt: null }), NOW.getTime())).toBeNull()
	})

	it('the day cap stays the backstop on a card that passes the floors rule', () => {
		const sent = Array.from({ length: LIMITS.pushesPerDay }, () =>
			recent({ category: 'needs_you', at: NOW.getTime() - 5 * MIN }),
		)
		const v = evaluatePush({
			notification: mention(),
			category: 'needs_you',
			prefs: DEFAULT_PUSH_PREFS,
			now: NOW,
			recentPushes: sent,
			hasDecision: true,
			card: cardOf({ kind: 'exception' }),
			floorsOnly: true,
			dayCap: true,
		})
		expect(v).toMatchObject({ action: 'skip', capHit: true, heldReason: 'day_cap' })
	})
})

describe('deadline text', () => {
	it('reads a valid due_at and ignores anything else', () => {
		expect(dueAtOf({ due_at: '2026-10-26T08:00:00Z' })?.toISOString()).toBe(
			'2026-10-26T08:00:00.000Z',
		)
		expect(dueAtOf({ due_at: 'soon' })).toBeNull()
		expect(dueAtOf({ due_at: 12 })).toBeNull()
		expect(dueAtOf({})).toBeNull()
	})

	it("formats in the person's timezone and falls back to UTC", () => {
		const at = new Date('2026-10-26T08:00:00Z')
		expect(formatDeadline(at, null)).toBe('Mon 26 Oct 08:00 UTC')
		expect(formatDeadline(at, 'Not/AZone')).toBe('Mon 26 Oct 08:00 UTC')
		expect(formatDeadline(at, 'Europe/Copenhagen')).toContain('09:00')
	})

	it('leads the body with the deadline, or says overdue', () => {
		const due = new Date('2026-10-26T08:00:00Z')
		expect(withDeadline('Flip the bet', due, new Date('2026-10-25T08:00:00Z'), null)).toBe(
			'Before Mon 26 Oct 08:00 UTC · Flip the bet',
		)
		expect(withDeadline(null, due, new Date('2026-10-27T08:00:00Z'), null)).toBe(
			'Overdue since Mon 26 Oct 08:00 UTC',
		)
	})
})
