import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { objects } from '@maskin/db/schema'
import type { PgNotifyBridge } from '@maskin/realtime'
import { eq, sql } from 'drizzle-orm'
import { createApiError, formatZodError } from '../../lib/errors'
import type { SessionManager } from '../../services/session-manager'
import { buildCreateObjectBody, insertActor, insertObject, insertWorkspace } from '../factories'
import { jsonDelete, jsonGet, jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'
import { withHistoryUnlocked } from './history-unlock'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		notifyBridge: PgNotifyBridge
		sessionManager: SessionManager
	}
}

const { default: subscriptionsRoutes } = await import('../../routes/subscriptions')
const { default: objectsRoutes } = await import('../../routes/objects')
const { default: eventsRoutes } = await import('../../routes/events')
const { default: graphRoutes } = await import('../../routes/graph')
const { default: relationshipsRoutes } = await import('../../routes/relationships')
const { default: notificationsRoutes } = await import('../../routes/notifications')

// Mock session manager — we don't exercise container startup in this test, but
// the events route reads c.get('sessionManager') for @mention handling. Empty
// mock is fine because we never @mention in this test.
const mockSessionManager = {
	createSession: async () => ({ id: 'noop' }),
	stopSession: async () => undefined,
	pauseSession: async () => undefined,
	resumeSession: async () => undefined,
	writeInput: async () => undefined,
	on: () => undefined,
	off: () => undefined,
} as unknown as SessionManager

function appAs(actorId: string) {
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
		c.set('actorId', actorId)
		c.set('actorType', 'human')
		c.set('notifyBridge', {} as PgNotifyBridge)
		c.set('sessionManager', mockSessionManager)
		await next()
	})
	app.route('/api/objects', objectsRoutes)
	app.route('/api/subscriptions', subscriptionsRoutes)
	app.route('/api/events', eventsRoutes)
	app.route('/api/graph', graphRoutes)
	app.route('/api/relationships', relationshipsRoutes)
	app.route('/api/notifications', notificationsRoutes)
	return app
}

describe('Subscriptions Integration', () => {
	let workspaceId: string
	let aId: string
	let bId: string

	beforeEach(async () => {
		aId = getTestActorId()
		const ws = await insertWorkspace(db, aId)
		workspaceId = ws.id

		const b = await insertActor(db, {
			name: 'Actor B',
			email: `b-${Date.now()}@test.com`,
			apiKey: `ank_b_${Date.now()}`,
		})
		bId = b.id
		// Add B as a member of the same workspace.
		await db
			.insert((await import('@maskin/db/schema')).workspaceMembers)
			.values({ workspaceId, actorId: bId, role: 'member' })
	})

	it('auto-subscribes the creator and any commenter; unread tracks correctly', async () => {
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		// A creates an object → A is auto-subscribed as 'author'.
		const createRes = await appA.request(
			jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headersA),
		)
		expect(createRes.status).toBe(201)
		const obj = await createRes.json()

		// A's detail view: is_subscribed=true, unread=0, subscriber_count=1.
		const detailA1 = await appA
			.request(jsonGet(`/api/objects/${obj.id}`, headersA))
			.then((r) => r.json())
		expect(detailA1.is_subscribed).toBe(true)
		expect(detailA1.unread_count).toBe(0)
		expect(detailA1.subscriber_count).toBe(1)

		// B has not commented yet → B is not subscribed, unread=0.
		const detailB1 = await appB
			.request(jsonGet(`/api/objects/${obj.id}`, headersB))
			.then((r) => r.json())
		expect(detailB1.is_subscribed).toBe(false)
		expect(detailB1.unread_count).toBe(0)

		// B comments and @-mentions A → B is auto-subscribed; A now has unread=1.
		// For You is mentions-only, so the comment must mention A to land there
		// (the object-detail unread_count above is a separate, unmentioned-comment
		// count and is unaffected).
		const commentRes = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: obj.id, content: "B's comment", mentions: [aId] },
				headersB,
			),
		)
		expect(commentRes.status).toBe(201)
		const bComment = await commentRes.json()

		const detailA2 = await appA
			.request(jsonGet(`/api/objects/${obj.id}`, headersA))
			.then((r) => r.json())
		expect(detailA2.unread_count).toBe(1)
		expect(detailA2.subscriber_count).toBe(2)
		expect(detailA2.is_subscribed).toBe(true)

		// B doesn't see their own comment as unread.
		const detailB2 = await appB
			.request(jsonGet(`/api/objects/${obj.id}`, headersB))
			.then((r) => r.json())
		expect(detailB2.is_subscribed).toBe(true)
		expect(detailB2.unread_count).toBe(0)

		// A's For You: unread feed lists the object (B's comment mentions A).
		const unreadA = await appA
			.request(jsonGet('/api/subscriptions/unread', headersA))
			.then((r) => r.json())
		expect(unreadA.items).toHaveLength(1)
		expect(unreadA.items[0].entity_id).toBe(obj.id)
		expect(unreadA.items[0].unread_count).toBe(1)

		// A marks read up to the comment event id.
		const markRes = await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions/read',
				{ entity_type: 'object', entity_id: obj.id, last_event_id: bComment.id },
				headersA,
			),
		)
		expect(markRes.status).toBe(200)

		// A's unread is now 0; Pulse feed empties.
		const detailA3 = await appA
			.request(jsonGet(`/api/objects/${obj.id}`, headersA))
			.then((r) => r.json())
		expect(detailA3.unread_count).toBe(0)

		const unreadAfter = await appA
			.request(jsonGet('/api/subscriptions/unread', headersA))
			.then((r) => r.json())
		expect(unreadAfter.items).toEqual([])
	})

	it('shows a mention that arrives after an earlier unread poll, and only the mentions of this person', async () => {
		// The unread route keeps each person's list of mentioned entities between polls and only looks
		// at what was written since. The first poll fills it; every later poll must still be exact.
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headers = { 'x-workspace-id': workspaceId }
		const first = await appA
			.request(jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headers))
			.then((r) => r.json())
		const second = await appA
			.request(jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headers))
			.then((r) => r.json())

		// Nothing mentions A yet: the poll fills the list with nothing in it.
		const before = await appA
			.request(jsonGet('/api/subscriptions/unread', headers))
			.then((r) => r.json())
		expect(before.items).toEqual([])

		// B mentions A on the first object after that poll. A comment that mentions nobody
		// on the second object must not appear.
		const mention = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: first.id, content: 'late mention', mentions: [aId] },
				headers,
			),
		)
		expect(mention.status).toBe(201)
		const plain = await appB.request(
			jsonRequest('POST', '/api/events', { entity_id: second.id, content: 'no mention' }, headers),
		)
		expect(plain.status).toBe(201)

		const after = await appA
			.request(jsonGet('/api/subscriptions/unread', headers))
			.then((r) => r.json())
		expect(after.items.map((i: { entity_id: string }) => i.entity_id)).toEqual([first.id])
		expect(after.items[0].unread_count).toBe(1)

		// A reads it; a second mention on the same object arrives and shows up again.
		const mentionBody = await mention.json()
		await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions/read',
				{ entity_type: 'object', entity_id: first.id, last_event_id: mentionBody.id },
				headers,
			),
		)
		const again = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: first.id, content: 'another one', mentions: [aId] },
				headers,
			),
		)
		expect(again.status).toBe(201)

		const last = await appA
			.request(jsonGet('/api/subscriptions/unread', headers))
			.then((r) => r.json())
		expect(last.items.map((i: { entity_id: string }) => i.entity_id)).toEqual([first.id])
		expect(last.items[0].unread_count).toBe(1)
	})

	it('mark_unread clears the read_state row so the card reappears in the mixed feed with unread > 0', async () => {
		// T3 on bet/foryou-swipe-unread: the reverse swipe deletes the actor's
		// read_state row so the entity flips back to "unread" — both in the
		// default unread-only feed and in the mixed feed used by the For You
		// dashboard. Guards the Slack-style toggle semantics against a future
		// tempting refactor that stores a "manually_unread_at" instead of
		// deleting the row.
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const createRes = await appA.request(
			jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headersA),
		)
		const obj = await createRes.json()

		// B comments and mentions A (For You is mentions-only); A marks read so
		// the card drops out of the default feed.
		const comment = await appB
			.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: obj.id, content: 'hi', mentions: [aId] },
					headersB,
				),
			)
			.then((r) => r.json())
		await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions/read',
				{ entity_type: 'object', entity_id: obj.id, last_event_id: comment.id },
				headersA,
			),
		)

		// Baseline: mixed feed reports unread_count=0 for the recently-read card.
		const mixedBefore = await appA
			.request(jsonGet('/api/subscriptions/unread?include_recently_read=true', headersA))
			.then((r) => r.json())
		const beforeItem = mixedBefore.items.find((i: { entity_id: string }) => i.entity_id === obj.id)
		expect(beforeItem).toBeDefined()
		expect(beforeItem.unread_count).toBe(0)

		// A reverse-swipes → mark unread.
		const markUnreadRes = await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions/unread',
				{ entity_type: 'object', entity_id: obj.id },
				headersA,
			),
		)
		expect(markUnreadRes.status).toBe(200)

		// Default unread-only feed now carries the card again with unread_count=1.
		const unreadAfter = await appA
			.request(jsonGet('/api/subscriptions/unread', headersA))
			.then((r) => r.json())
		const item = unreadAfter.items.find((i: { entity_id: string }) => i.entity_id === obj.id)
		expect(item).toBeDefined()
		expect(item.unread_count).toBe(1)
		expect(item.latest_event_id).toBe(comment.id)

		// Detail endpoint agrees — the badge should light up again.
		const detailA = await appA
			.request(jsonGet(`/api/objects/${obj.id}`, headersA))
			.then((r) => r.json())
		expect(detailA.unread_count).toBe(1)
	})

	it('mark_unread is idempotent and scoped to the calling actor only', async () => {
		// Two guards in one: (1) calling mark_unread twice does not error and
		// leaves the second call as a no-op delete (defence against a future
		// "delete-then-insert" refactor that would double-emit events), and
		// (2) B's read state is untouched when A toggles their own card back
		// to unread — read_state rows are per-(actor, entity), not global.
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const createRes = await appA.request(
			jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headersA),
		)
		const obj = await createRes.json()

		// Both actors subscribe and read the same comment.
		await appB.request(
			jsonRequest(
				'POST',
				'/api/subscriptions',
				{ entity_type: 'object', entity_id: obj.id },
				headersB,
			),
		)
		const comment = await appB
			.request(
				jsonRequest('POST', '/api/events', { entity_id: obj.id, content: 'shared' }, headersB),
			)
			.then((r) => r.json())
		// Only A has real read state to clear — B posted the comment so unread=0.
		await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions/read',
				{ entity_type: 'object', entity_id: obj.id, last_event_id: comment.id },
				headersA,
			),
		)

		// First mark-unread: 200.
		const first = await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions/unread',
				{ entity_type: 'object', entity_id: obj.id },
				headersA,
			),
		)
		expect(first.status).toBe(200)

		// Second mark-unread against a row that is already gone: still 200.
		const second = await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions/unread',
				{ entity_type: 'object', entity_id: obj.id },
				headersA,
			),
		)
		expect(second.status).toBe(200)

		// A now has the card unread again.
		const detailA = await appA
			.request(jsonGet(`/api/objects/${obj.id}`, headersA))
			.then((r) => r.json())
		expect(detailA.unread_count).toBe(1)

		// B never marked read (didn't need to — their own comment doesn't count),
		// so their unread stays at 0.
		const detailB = await appB
			.request(jsonGet(`/api/objects/${obj.id}`, headersB))
			.then((r) => r.json())
		expect(detailB.unread_count).toBe(0)
	})

	it('mark_unread returns 404 when the entity is not in the caller’s workspace', async () => {
		// Same cross-workspace guard as POST /read — refuse to touch a row
		// pointing at an entity_id that doesn't belong to the caller's workspace.
		const appA = appAs(aId)
		const headersA = { 'x-workspace-id': workspaceId }

		const otherActor = await insertActor(db, {
			name: 'Other author',
			email: `other-${Date.now()}@test.com`,
			apiKey: `ank_other_${Date.now()}`,
		})
		const otherWs = await insertWorkspace(db, otherActor.id)
		const appOther = appAs(otherActor.id)
		const otherRes = await appOther.request(
			jsonRequest('POST', '/api/objects', buildCreateObjectBody(), {
				'x-workspace-id': otherWs.id,
			}),
		)
		const otherObj = await otherRes.json()

		const res = await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions/unread',
				{ entity_type: 'object', entity_id: otherObj.id },
				headersA,
			),
		)
		expect(res.status).toBe(404)
	})

	it('mark_read never moves the high-water-mark backward', async () => {
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const createRes = await appA.request(
			jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headersA),
		)
		const obj = await createRes.json()

		const c1 = await appB
			.request(jsonRequest('POST', '/api/events', { entity_id: obj.id, content: '1' }, headersB))
			.then((r) => r.json())
		const c2 = await appB
			.request(jsonRequest('POST', '/api/events', { entity_id: obj.id, content: '2' }, headersB))
			.then((r) => r.json())

		// Read up to c2 first, then try to read up to c1 — should not regress.
		await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions/read',
				{ entity_type: 'object', entity_id: obj.id, last_event_id: c2.id },
				headersA,
			),
		)
		await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions/read',
				{ entity_type: 'object', entity_id: obj.id, last_event_id: c1.id },
				headersA,
			),
		)

		const detail = await appA
			.request(jsonGet(`/api/objects/${obj.id}`, headersA))
			.then((r) => r.json())
		expect(detail.unread_count).toBe(0)
	})

	it('manual subscribe / unsubscribe round trip', async () => {
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const createRes = await appA.request(
			jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headersA),
		)
		const obj = await createRes.json()

		// B manually subscribes.
		const subRes = await appB.request(
			jsonRequest(
				'POST',
				'/api/subscriptions',
				{ entity_type: 'object', entity_id: obj.id },
				headersB,
			),
		)
		expect(subRes.status).toBe(201)

		const detail1 = await appB
			.request(jsonGet(`/api/objects/${obj.id}`, headersB))
			.then((r) => r.json())
		expect(detail1.is_subscribed).toBe(true)
		expect(detail1.subscriber_count).toBe(2)

		// B unsubscribes.
		const unsubRes = await appB.request(
			jsonRequest(
				'DELETE',
				'/api/subscriptions',
				{ entity_type: 'object', entity_id: obj.id },
				headersB,
			),
		)
		expect(unsubRes.status).toBe(200)

		const detail2 = await appB
			.request(jsonGet(`/api/objects/${obj.id}`, headersB))
			.then((r) => r.json())
		expect(detail2.is_subscribed).toBe(false)
		expect(detail2.subscriber_count).toBe(1)
	})

	it('a watcher of a bet is NOT subscribed to its child tasks via breaks_into', async () => {
		// Locks the invariant behind the "stop bet→task notification cascade" bet:
		// subscribing to a bet must never surface its child tasks' activity in the
		// watcher's For You unless the watcher is directly involved with the task.
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		// A creates a bet → A is auto-subscribed as 'author'.
		const betRes = await appA.request(
			jsonRequest(
				'POST',
				'/api/objects',
				buildCreateObjectBody({ type: 'bet', title: 'Parent bet', status: 'active' }),
				headersA,
			),
		)
		expect(betRes.status).toBe(201)
		const bet = await betRes.json()

		// B creates a task → B is auto-subscribed; A is NOT.
		const taskRes = await appB.request(
			jsonRequest(
				'POST',
				'/api/objects',
				buildCreateObjectBody({ type: 'task', title: 'Child task', status: 'todo' }),
				headersB,
			),
		)
		expect(taskRes.status).toBe(201)
		const task = await taskRes.json()

		// Link bet → task via `breaks_into`. This must not subscribe A to the task.
		const relRes = await appA.request(
			jsonRequest(
				'POST',
				'/api/relationships',
				{
					source_type: 'object',
					source_id: bet.id,
					target_type: 'object',
					target_id: task.id,
					type: 'breaks_into',
				},
				headersA,
			),
		)
		expect(relRes.status).toBe(201)

		// B comments on the task with NO @mention of A. The cascade we're guarding
		// against would surface this in A's For You via bet-membership.
		const commentRes = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: task.id, content: 'progress update on the task' },
				headersB,
			),
		)
		expect(commentRes.status).toBe(201)

		// A's view of the task: not subscribed. `unread_count` on the detail
		// endpoint is "comments since you last read this entity" and intentionally
		// doesn't gate on subscription, so it can be non-zero here — the invariant
		// we lock is the For You feed below, not the per-entity unread badge.
		const taskDetailA = await appA
			.request(jsonGet(`/api/objects/${task.id}`, headersA))
			.then((r) => r.json())
		expect(taskDetailA.is_subscribed).toBe(false)

		// A's For You: the task must NOT appear. The bet has no comment activity
		// of its own, so the unread feed should be empty for A.
		const unreadA = await appA
			.request(jsonGet('/api/subscriptions/unread', headersA))
			.then((r) => r.json())
		const taskIds = unreadA.items.map((i: { entity_id: string }) => i.entity_id)
		expect(taskIds).not.toContain(task.id)
	})

	it('a bet watcher receives a notification on terminal status_changed, but the unread feed stays mentions-only', async () => {
		// For You dropped the status_changed arm (T2 on bet/notif-cascade-fix)
		// once the feed became mentions-only — a terminal bet transition still
		// fires the separate /api/notifications row (unaffected by this change),
		// but no longer appears in /api/subscriptions/unread on its own.
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		// A creates a bet (auto-subscribed as 'author'). B manually subscribes so
		// we exercise the fan-out across two subscribers.
		const betRes = await appA.request(
			jsonRequest(
				'POST',
				'/api/objects',
				buildCreateObjectBody({ type: 'bet', title: 'Watched bet', status: 'active' }),
				headersA,
			),
		)
		expect(betRes.status).toBe(201)
		const bet = await betRes.json()

		await appB.request(
			jsonRequest(
				'POST',
				'/api/subscriptions',
				{ entity_type: 'object', entity_id: bet.id },
				headersB,
			),
		)

		// A flips the bet to succeeded. The actor making the flip (A) should NOT
		// be notified — you don't notify yourself about your own action.
		const patchRes = await appA.request(
			jsonRequest('PATCH', `/api/objects/${bet.id}`, { status: 'succeeded' }, headersA),
		)
		expect(patchRes.status).toBe(200)

		// B's For You: the status_changed event carries no @mention, so the bet
		// does NOT appear in the mentions-only unread feed.
		const unreadB = await appB
			.request(jsonGet('/api/subscriptions/unread', headersB))
			.then((r) => r.json())
		const itemB = unreadB.items.find((i: { entity_id: string }) => i.entity_id === bet.id)
		expect(itemB).toBeUndefined()

		// A's For You: A made the change, so the bet should NOT appear in their
		// unread feed for this transition either.
		const unreadA = await appA
			.request(jsonGet('/api/subscriptions/unread', headersA))
			.then((r) => r.json())
		const itemA = unreadA.items.find((i: { entity_id: string }) => i.entity_id === bet.id)
		expect(itemA).toBeUndefined()

		// B gets a `good_news` notification row pointing at the bet. A does not
		// (they made the flip). The list endpoint serializes Drizzle records as-is
		// (camelCase keys), so target_actor_id surfaces as targetActorId.
		const notifsForB = await appB
			.request(jsonGet(`/api/notifications?object_id=${bet.id}`, headersB))
			.then((r) => r.json())
		const bGoodNews = notifsForB.find(
			(n: { type: string; targetActorId: string }) =>
				n.type === 'good_news' && n.targetActorId === bId,
		)
		expect(bGoodNews).toBeDefined()
		expect(bGoodNews.title).toContain('succeeded')
		expect(bGoodNews.objectId).toBe(bet.id)
		expect(bGoodNews.status).toBe('pending')

		const aGoodNews = notifsForB.find(
			(n: { type: string; targetActorId: string }) =>
				n.type === 'good_news' && n.targetActorId === aId,
		)
		expect(aGoodNews).toBeUndefined()
	})

	it('a bet flipping straight to failed with no comments still notifies, but not via the unread feed', async () => {
		// The bet's notification row (separate system, unaffected by this change)
		// still fires with no comments in between. The unread feed, now
		// mentions-only, has nothing to show since there's no comment at all.
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const betRes = await appA.request(
			jsonRequest(
				'POST',
				'/api/objects',
				buildCreateObjectBody({ type: 'bet', title: 'Silent bet', status: 'active' }),
				headersA,
			),
		)
		const bet = await betRes.json()

		// B subscribes manually; no comments are ever posted.
		await appB.request(
			jsonRequest(
				'POST',
				'/api/subscriptions',
				{ entity_type: 'object', entity_id: bet.id },
				headersB,
			),
		)

		const patchRes = await appA.request(
			jsonRequest('PATCH', `/api/objects/${bet.id}`, { status: 'failed' }, headersA),
		)
		expect(patchRes.status).toBe(200)

		const unreadB = await appB
			.request(jsonGet('/api/subscriptions/unread', headersB))
			.then((r) => r.json())
		const itemB = unreadB.items.find((i: { entity_id: string }) => i.entity_id === bet.id)
		expect(itemB).toBeUndefined()

		const notifsForB = await appB
			.request(jsonGet(`/api/notifications?object_id=${bet.id}`, headersB))
			.then((r) => r.json())
		const bAlert = notifsForB.find(
			(n: { type: string; targetActorId: string }) => n.type === 'alert' && n.targetActorId === bId,
		)
		expect(bAlert).toBeDefined()
		expect(bAlert.title).toContain('failed')
	})

	it('a bet watcher receives the paused notification, but the unread feed stays mentions-only', async () => {
		// 'paused' is a terminal bet status alongside succeeded/failed (see
		// TERMINAL_BET_STATUSES in packages/shared/src/schemas/objects.ts). The
		// notification row still fires like succeeded/failed; the unread feed
		// (mentions-only) has nothing to show for a plain status flip.
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const betRes = await appA.request(
			jsonRequest(
				'POST',
				'/api/objects',
				buildCreateObjectBody({ type: 'bet', title: 'Paused bet', status: 'active' }),
				headersA,
			),
		)
		const bet = await betRes.json()

		await appB.request(
			jsonRequest(
				'POST',
				'/api/subscriptions',
				{ entity_type: 'object', entity_id: bet.id },
				headersB,
			),
		)

		const patchRes = await appA.request(
			jsonRequest('PATCH', `/api/objects/${bet.id}`, { status: 'paused' }, headersA),
		)
		expect(patchRes.status).toBe(200)

		const unreadB = await appB
			.request(jsonGet('/api/subscriptions/unread', headersB))
			.then((r) => r.json())
		const itemB = unreadB.items.find((i: { entity_id: string }) => i.entity_id === bet.id)
		expect(itemB).toBeUndefined()

		const notifsForB = await appB
			.request(jsonGet(`/api/notifications?object_id=${bet.id}`, headersB))
			.then((r) => r.json())
		const bAlert = notifsForB.find(
			(n: { type: string; targetActorId: string }) => n.type === 'alert' && n.targetActorId === bId,
		)
		expect(bAlert).toBeDefined()
		expect(bAlert.title).toContain('paused')
	})

	it('concurrent PATCHes flipping the same bet to succeeded notify each subscriber exactly once', async () => {
		// Regression test for the TOCTOU race: the terminal-notification guard
		// used to compare against a pre-transaction `existing` snapshot, so two
		// concurrent PATCHes could both observe the pre-transition status and
		// both fan out. The fix re-reads the row under FOR UPDATE inside the
		// transaction, so the second PATCH blocks on the row lock and then
		// observes the already-terminal status.
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const betRes = await appA.request(
			jsonRequest(
				'POST',
				'/api/objects',
				buildCreateObjectBody({ type: 'bet', title: 'Racy bet', status: 'active' }),
				headersA,
			),
		)
		const bet = await betRes.json()

		await appB.request(
			jsonRequest(
				'POST',
				'/api/subscriptions',
				{ entity_type: 'object', entity_id: bet.id },
				headersB,
			),
		)

		// Fire two concurrent PATCHes flipping the same bet to 'succeeded'.
		const [res1, res2] = await Promise.all([
			appA.request(
				jsonRequest('PATCH', `/api/objects/${bet.id}`, { status: 'succeeded' }, headersA),
			),
			appA.request(
				jsonRequest('PATCH', `/api/objects/${bet.id}`, { status: 'succeeded' }, headersA),
			),
		])
		expect(res1.status).toBe(200)
		expect(res2.status).toBe(200)

		const notifsForB = await appB
			.request(jsonGet(`/api/notifications?object_id=${bet.id}`, headersB))
			.then((r) => r.json())
		const bGoodNews = notifsForB.filter(
			(n: { type: string; targetActorId: string }) =>
				n.type === 'good_news' && n.targetActorId === bId,
		)
		expect(bGoodNews).toHaveLength(1)
	})

	it('non-terminal bet status changes do NOT trigger watcher notifications', async () => {
		// Guards against accidentally widening the trigger to every status_changed
		// event. proposed → active is part of the normal bet lifecycle and must
		// not page watchers.
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const betRes = await appA.request(
			jsonRequest(
				'POST',
				'/api/objects',
				buildCreateObjectBody({
					type: 'bet',
					title: 'Lifecycle bet',
					status: 'proposed',
					metadata: { success_event: 'signup_completed | threshold: >= 10' },
				}),
				headersA,
			),
		)
		const bet = await betRes.json()

		await appB.request(
			jsonRequest(
				'POST',
				'/api/subscriptions',
				{ entity_type: 'object', entity_id: bet.id },
				headersB,
			),
		)

		const patchRes = await appA.request(
			jsonRequest('PATCH', `/api/objects/${bet.id}`, { status: 'active' }, headersA),
		)
		expect(patchRes.status).toBe(200)

		const unreadB = await appB
			.request(jsonGet('/api/subscriptions/unread', headersB))
			.then((r) => r.json())
		const itemB = unreadB.items.find((i: { entity_id: string }) => i.entity_id === bet.id)
		expect(itemB).toBeUndefined()

		const notifsForB = await appB
			.request(jsonGet(`/api/notifications?object_id=${bet.id}`, headersB))
			.then((r) => r.json())
		expect(notifsForB).toEqual([])
	})

	it('non-mentioning comments never enter the unread feed; only the @mention does', async () => {
		// For You is mentions-only: nine comments that don't mention A contribute
		// nothing to the feed. Only the tenth comment, which @-mentions A, makes
		// the object appear at all — so unread_count and mentioning_unread_count
		// both land on 1, not 10. Also locks that the legacy object-level
		// mentions_you rollup boolean stays gone.
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const createRes = await appA.request(
			jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headersA),
		)
		const obj = await createRes.json()

		// B comments nine times without mentioning A.
		for (let i = 0; i < 9; i++) {
			const r = await appB.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: obj.id, content: `agent chatter ${i}` },
					headersB,
				),
			)
			expect(r.status).toBe(201)
		}

		// B posts one comment that actually @-mentions A.
		const mentioningRes = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: obj.id, content: 'hey there', mentions: [aId] },
				headersB,
			),
		)
		expect(mentioningRes.status).toBe(201)

		const unreadA = await appA
			.request(jsonGet('/api/subscriptions/unread', headersA))
			.then((r) => r.json())
		const itemA = unreadA.items.find((i: { entity_id: string }) => i.entity_id === obj.id)
		expect(itemA).toBeDefined()
		expect(itemA.unread_count).toBe(1)
		expect(itemA.mentioning_unread_count).toBe(1)
		// The legacy object-level rollup boolean must not be present.
		expect('mentions_you' in itemA).toBe(false)
	})

	it('max_unread_attention reflects the highest attention score among unread mentioning comments', async () => {
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const createRes = await appA.request(
			jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headersA),
		)
		const obj = await createRes.json()

		// A low-attention mention, then a higher-attention mention. The item's
		// max_unread_attention should surface the higher of the two, not the
		// latest or the first.
		const lowRes = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: obj.id, content: 'fyi', mentions: [aId], attention: 2 },
				headersB,
			),
		)
		expect(lowRes.status).toBe(201)

		const highRes = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: obj.id, content: 'urgent', mentions: [aId], attention: 5 },
				headersB,
			),
		)
		expect(highRes.status).toBe(201)

		const unreadA = await appA
			.request(jsonGet('/api/subscriptions/unread', headersA))
			.then((r) => r.json())
		const itemA = unreadA.items.find((i: { entity_id: string }) => i.entity_id === obj.id)
		expect(itemA).toBeDefined()
		expect(itemA.max_unread_attention).toBe(5)
	})

	it('max_unread_attention is null when no unread mentioning comment carries a score', async () => {
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const createRes = await appA.request(
			jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headersA),
		)
		const obj = await createRes.json()

		const commentRes = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: obj.id, content: 'hey there', mentions: [aId] },
				headersB,
			),
		)
		expect(commentRes.status).toBe(201)

		const unreadA = await appA
			.request(jsonGet('/api/subscriptions/unread', headersA))
			.then((r) => r.json())
		const itemA = unreadA.items.find((i: { entity_id: string }) => i.entity_id === obj.id)
		expect(itemA).toBeDefined()
		expect(itemA.max_unread_attention).toBeNull()
	})

	it("max_unread_attention ignores a non-mentioning comment's score, even when it's the highest", async () => {
		// For a regular object, max_unread_attention is scoped by the same join
		// predicate as mentioning_unread_count: only mentioning comments are
		// joined in the first place, so a high-attention comment that never
		// @-mentions A never reaches the aggregate. (The onboarding_session
		// carve-out below is the one exception — see the next test — where any
		// coach reply is joined regardless of mention, so its attention score
		// *does* count.) A high-attention comment that never @-mentions A must
		// not leak into A's max, even though a lower-attention mentioning
		// comment is also unread.
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const createRes = await appA.request(
			jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headersA),
		)
		const obj = await createRes.json()

		// High attention, but no mention of A — must be invisible to A's feed.
		const nonMentioningRes = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: obj.id, content: 'urgent but not for A', attention: 5 },
				headersB,
			),
		)
		expect(nonMentioningRes.status).toBe(201)

		// Low attention, but does mention A.
		const mentioningRes = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: obj.id, content: 'fyi', mentions: [aId], attention: 2 },
				headersB,
			),
		)
		expect(mentioningRes.status).toBe(201)

		const unreadA = await appA
			.request(jsonGet('/api/subscriptions/unread', headersA))
			.then((r) => r.json())
		const itemA = unreadA.items.find((i: { entity_id: string }) => i.entity_id === obj.id)
		expect(itemA).toBeDefined()
		expect(itemA.max_unread_attention).toBe(2)
	})

	it("include_recently_read excludes a recently-read comment's attention score from max_unread_attention", async () => {
		// maxUnreadAttentionExpr filters on `events.id > lastReadExpr` only,
		// deliberately narrower than the recently-read join predicate — a scored
		// comment A has already read must not surface in max_unread_attention
		// just because the mixed feed still joins it for unread_count = 0 display.
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const createRes = await appA.request(
			jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headersA),
		)
		const obj = await createRes.json()

		// A high-attention comment that A reads immediately.
		const readRes = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: obj.id, content: 'urgent', mentions: [aId], attention: 5 },
				headersB,
			),
		)
		const readComment = await readRes.json()
		await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions/read',
				{ entity_type: 'object', entity_id: obj.id, last_event_id: readComment.id },
				headersA,
			),
		)

		// A second, unscored comment that stays unread.
		const unreadRes = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: obj.id, content: 'another update', mentions: [aId] },
				headersB,
			),
		)
		expect(unreadRes.status).toBe(201)

		const mixedFeed = await appA
			.request(jsonGet('/api/subscriptions/unread?include_recently_read=true', headersA))
			.then((r) => r.json())
		const item = mixedFeed.items.find((i: { entity_id: string }) => i.entity_id === obj.id)
		expect(item).toBeDefined()
		expect(item.unread_count).toBe(1)
		// The read comment's attention=5 must not leak in — only the unread,
		// unscored comment counts, so the max is null rather than 5.
		expect(item.max_unread_attention).toBeNull()
	})

	it("agent-to-agent mentions on a shared object never surface in a human watcher's For You", async () => {
		// The bet's contract: agent→agent mentions route to the target agent via
		// the per-event notification path and never surface to a human's For You.
		// Reuse B as a stand-in for "another agent" mentioned in passing.
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		// A (human) creates the object and is auto-subscribed.
		const createRes = await appA.request(
			jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headersA),
		)
		const obj = await createRes.json()

		// B posts a comment that mentions B themselves (i.e. an agent→agent
		// mention that does not target A). Since For You is mentions-only and
		// this comment never mentions A, the object must not appear at all.
		const commentRes = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: obj.id, content: 'agent ping', mentions: [bId] },
				headersB,
			),
		)
		expect(commentRes.status).toBe(201)

		const unreadA = await appA
			.request(jsonGet('/api/subscriptions/unread', headersA))
			.then((r) => r.json())
		const itemA = unreadA.items.find((i: { entity_id: string }) => i.entity_id === obj.id)
		expect(itemA).toBeUndefined()
	})

	it('an onboarding coach reply surfaces in the feed without @mentioning the human, unlike a regular object', async () => {
		// Carve-out preserved from the pre-mentions-only feed: the onboarding
		// coach conversation doesn't @-mention the human on every turn, so it
		// would otherwise go silent under the mentions-only rule. A comment on
		// a regular object still needs an explicit @mention (contrast case).
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		// onboarding_session isn't a type POST /api/objects accepts for a bare
		// test workspace (no type/status validated in its settings) — insert the
		// row directly, as the real onboarding flow does internally, and then
		// subscribe A the same way object creation would (author subscription).
		const session = await insertObject(db, workspaceId, aId, {
			type: 'onboarding_session',
			title: 'Getting started',
			status: 'active',
		})
		await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions',
				{ entity_type: 'object', entity_id: session.id },
				headersA,
			),
		)

		const coachReply = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: session.id, content: 'What are you hoping to ship first?' },
				headersB,
			),
		)
		expect(coachReply.status).toBe(201)

		const unreadA = await appA
			.request(jsonGet('/api/subscriptions/unread', headersA))
			.then((r) => r.json())
		const item = unreadA.items.find((i: { entity_id: string }) => i.entity_id === session.id)
		expect(item).toBeDefined()
		expect(item.unread_count).toBe(1)
		expect(item.mentioning_unread_count).toBe(0)

		// Contrast: a plain object needs an actual @mention to show up at all.
		const objRes = await appA.request(
			jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headersA),
		)
		const obj = await objRes.json()
		await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: obj.id, content: 'no mention here' },
				headersB,
			),
		)
		const unreadA2 = await appA
			.request(jsonGet('/api/subscriptions/unread', headersA))
			.then((r) => r.json())
		expect(
			unreadA2.items.find((i: { entity_id: string }) => i.entity_id === obj.id),
		).toBeUndefined()
	})

	it("a scored onboarding coach reply's attention counts toward max_unread_attention despite not @-mentioning the human", async () => {
		// max_unread_attention shares unread_count's join scope, not
		// mentioning_unread_count's narrower one (see the onboarding carve-out
		// test above): any coach reply on an onboarding_session is joined
		// regardless of mention, so a scored one contributes its score here too.
		// This is the one case where max_unread_attention is NOT mentions-only.
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const session = await insertObject(db, workspaceId, aId, {
			type: 'onboarding_session',
			title: 'Getting started',
			status: 'active',
		})
		await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions',
				{ entity_type: 'object', entity_id: session.id },
				headersA,
			),
		)

		const coachReply = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: session.id, content: 'You should decide on a name soon', attention: 4 },
				headersB,
			),
		)
		expect(coachReply.status).toBe(201)

		const unreadA = await appA
			.request(jsonGet('/api/subscriptions/unread', headersA))
			.then((r) => r.json())
		const item = unreadA.items.find((i: { entity_id: string }) => i.entity_id === session.id)
		expect(item).toBeDefined()
		expect(item.mentioning_unread_count).toBe(0)
		expect(item.max_unread_attention).toBe(4)
	})

	it('counts a mention and a plain coach reply on one onboarding thread once each, in a single item', async () => {
		// The unread route answers the mention part and the onboarding part with two queries and merges
		// them. A thread that has both must come back as one item whose counts add up, with the mention
		// counted only once, and a read pointer must still cut both parts off.
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headers = { 'x-workspace-id': workspaceId }

		const session = await insertObject(db, workspaceId, aId, {
			type: 'onboarding_session',
			title: 'Getting started',
			status: 'active',
		})
		await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions',
				{ entity_type: 'object', entity_id: session.id },
				headers,
			),
		)

		const plain = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: session.id, content: 'Welcome', attention: 2 },
				headers,
			),
		)
		const mention = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: session.id, content: 'Over to you', mentions: [aId], attention: 5 },
				headers,
			),
		)
		expect(plain.status).toBe(201)
		expect(mention.status).toBe(201)
		const mentionBody = await mention.json()

		const unread = await appA
			.request(jsonGet('/api/subscriptions/unread', headers))
			.then((r) => r.json())
		const items = unread.items.filter((i: { entity_id: string }) => i.entity_id === session.id)
		expect(items).toHaveLength(1)
		expect(items[0].unread_count).toBe(2)
		expect(items[0].mentioning_unread_count).toBe(1)
		expect(items[0].max_unread_attention).toBe(5)
		expect(items[0].latest_event_id).toBe(mentionBody.id)

		await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions/read',
				{ entity_type: 'object', entity_id: session.id, last_event_id: mentionBody.id },
				headers,
			),
		)
		const afterRead = await appA
			.request(jsonGet('/api/subscriptions/unread', headers))
			.then((r) => r.json())
		expect(
			afterRead.items.find((i: { entity_id: string }) => i.entity_id === session.id),
		).toBeUndefined()
	})

	it('Loop status changes — paused, born, or recovered — never surface in the mentions-only unread feed', async () => {
		// For You dropped the status_changed/created status arms once the feed
		// became mentions-only. A watcher's unread feed no longer reacts to a
		// Loop's status at all — transition, birth, or recovery — only an
		// @-mentioning comment does.
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const loopRes = await appA.request(
			jsonRequest(
				'POST',
				'/api/objects',
				buildCreateObjectBody({
					type: 'loop',
					title: 'Seeded paused loop',
					status: 'paused',
				}),
				headersA,
			),
		)
		expect(loopRes.status).toBe(201)
		const loop = await loopRes.json()

		await appB.request(
			jsonRequest(
				'POST',
				'/api/subscriptions',
				{ entity_type: 'object', entity_id: loop.id },
				headersB,
			),
		)

		// Born already breached: no `created` arm left to catch this.
		const unreadAfterBirth = await appB
			.request(jsonGet('/api/subscriptions/unread', headersB))
			.then((r) => r.json())
		expect(
			unreadAfterBirth.items.find((i: { entity_id: string }) => i.entity_id === loop.id),
		).toBeUndefined()

		// A transition to another loop status: no `status_changed` arm left either.
		const patchRes = await appA.request(
			jsonRequest('PATCH', `/api/objects/${loop.id}`, { status: 'waiting' }, headersA),
		)
		expect(patchRes.status).toBe(200)

		const unreadAfterTransition = await appB
			.request(jsonGet('/api/subscriptions/unread', headersB))
			.then((r) => r.json())
		expect(
			unreadAfterTransition.items.find((i: { entity_id: string }) => i.entity_id === loop.id),
		).toBeUndefined()
	})

	it('auto-subscribes the creator to every node created via POST /api/graph', async () => {
		const appA = appAs(aId)
		const headersA = { 'x-workspace-id': workspaceId }

		const graphRes = await appA.request(
			jsonRequest(
				'POST',
				'/api/graph',
				{
					nodes: [
						{ $id: 'bet-1', type: 'bet', title: 'Bet via graph', status: 'proposed' },
						{ $id: 'task-1', type: 'task', title: 'Task via graph', status: 'todo' },
					],
					edges: [{ source: 'bet-1', target: 'task-1', type: 'breaks_into' }],
				},
				headersA,
			),
		)
		expect(graphRes.status).toBe(201)
		const { nodes } = await graphRes.json()
		expect(nodes).toHaveLength(2)

		for (const node of nodes) {
			const detail = await appA
				.request(jsonGet(`/api/objects/${node.id}`, headersA))
				.then((r) => r.json())
			expect(detail.is_subscribed).toBe(true)
			expect(detail.subscriber_count).toBe(1)
		}
	})

	it('include_recently_read keeps a marked-read card in the feed within the 48h window', async () => {
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const createRes = await appA.request(
			jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headersA),
		)
		const obj = await createRes.json()
		const commentRes = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: obj.id, content: "B's comment", mentions: [aId] },
				headersB,
			),
		)
		const comment = await commentRes.json()
		await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions/read',
				{ entity_type: 'object', entity_id: obj.id, last_event_id: comment.id },
				headersA,
			),
		)

		// Opted-out default excludes the read card — same behavior as before.
		const defaultFeed = await appA
			.request(jsonGet('/api/subscriptions/unread', headersA))
			.then((r) => r.json())
		expect(
			defaultFeed.items.find((i: { entity_id: string }) => i.entity_id === obj.id),
		).toBeUndefined()

		// Opted-in mixed feed keeps the card with unread_count = 0.
		const mixedFeed = await appA
			.request(jsonGet('/api/subscriptions/unread?include_recently_read=true', headersA))
			.then((r) => r.json())
		const item = mixedFeed.items.find((i: { entity_id: string }) => i.entity_id === obj.id)
		expect(item).toBeDefined()
		expect(item.unread_count).toBe(0)
		expect(item.mentioning_unread_count).toBe(0)
		expect(item.latest_activity_at).not.toBeNull()
	})

	it('include_recently_read drops a marked-read card whose latest activity is older than 48h', async () => {
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const createRes = await appA.request(
			jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headersA),
		)
		const obj = await createRes.json()
		const commentRes = await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: obj.id, content: 'stale', mentions: [aId] },
				headersB,
			),
		)
		const comment = await commentRes.json()
		await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions/read',
				{ entity_type: 'object', entity_id: obj.id, last_event_id: comment.id },
				headersA,
			),
		)

		// Age the comment past the 48h window so the recently-read arm no
		// longer keeps it in the feed.
		await withHistoryUnlocked(db, () =>
			db.execute(
				sql`update events set created_at = now() - interval '72 hours' where id = ${comment.id}`,
			),
		)

		const mixedFeed = await appA
			.request(jsonGet('/api/subscriptions/unread?include_recently_read=true', headersA))
			.then((r) => r.json())
		expect(
			mixedFeed.items.find((i: { entity_id: string }) => i.entity_id === obj.id),
		).toBeUndefined()
	})

	it('include_recently_read still reports the true unread count for partially-read cards', async () => {
		const appA = appAs(aId)
		const appB = appAs(bId)
		const headersA = { 'x-workspace-id': workspaceId }
		const headersB = { 'x-workspace-id': workspaceId }

		const createRes = await appA.request(
			jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headersA),
		)
		const obj = await createRes.json()
		const c1 = await appB
			.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: obj.id, content: 'first', mentions: [aId] },
					headersB,
				),
			)
			.then((r) => r.json())
		await appB.request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: obj.id, content: 'second', mentions: [aId] },
				headersB,
			),
		)

		// A reads up to the first comment only — second is still unread, and
		// the first is now a recently-read event that the mixed feed also
		// joins but does not count toward unread_count.
		await appA.request(
			jsonRequest(
				'POST',
				'/api/subscriptions/read',
				{ entity_type: 'object', entity_id: obj.id, last_event_id: c1.id },
				headersA,
			),
		)

		const mixedFeed = await appA
			.request(jsonGet('/api/subscriptions/unread?include_recently_read=true', headersA))
			.then((r) => r.json())
		const item = mixedFeed.items.find((i: { entity_id: string }) => i.entity_id === obj.id)
		expect(item).toBeDefined()
		expect(item.unread_count).toBe(1)
	})

	// Regression: mention ids arrive from the request body, so they can name an
	// actor that no longer exists (deleted, or a stale client cache). Inserting
	// one into subscriptions.actor_id violates subscriptions_actor_id_fkey and
	// rolls back the entire comment transaction (Sentry MASKIN-DEV-8).
	it('posts the comment and skips the subscription when a mention names a non-existent actor', async () => {
		const appA = appAs(aId)
		const headersA = { 'x-workspace-id': workspaceId }

		const obj = await appA
			.request(jsonRequest('POST', '/api/objects', buildCreateObjectBody(), headersA))
			.then((r) => r.json())

		const ghostActorId = '3e16ed51-e5e1-4b57-959f-7eda01b21bea'
		const commentRes = await appA.request(
			jsonRequest(
				'POST',
				'/api/events',
				{
					action: 'commented',
					entity_type: 'object',
					entity_id: obj.id,
					content: `Hello @${ghostActorId}`,
					mentions: [ghostActorId, bId],
				},
				headersA,
			),
		)
		expect(commentRes.status).toBe(201)

		// The caller is told which mention evaporated, and what to do about it.
		const commentBody = await commentRes.json()
		expect(commentBody.unresolved_mentions).toEqual([ghostActorId])
		expect(commentBody.warning).toContain('list_actors')

		// The real mentioned actor is still subscribed...
		const subs = await db.execute(
			sql`select actor_id, source from subscriptions where entity_id = ${obj.id}`,
		)
		const rows = subs as unknown as Array<{ actor_id: string; source: string }>
		expect(rows.some((r) => r.actor_id === bId && r.source === 'mentioned')).toBe(true)
		// ...and the ghost simply produced no row.
		expect(rows.some((r) => r.actor_id === ghostActorId)).toBe(false)
	})

	// The For You card leads with the comment that mentioned the reader, so the
	// feed has to carry that comment. These run against real Postgres because
	// the payload is assembled from the aggregate's `latest_event_id` — a
	// mocked db cannot tell us whether that id is the row we think it is.
	describe('latest_mention', () => {
		const decision = {
			title: 'Merge the trigger rewrite?',
			summary:
				'A page 200 people use daily was rewritten and nobody has opened it. I have run the suite.',
			ask: 'This ships to every workspace at once, so I will not merge it alone.',
			options: [
				{ label: 'Send back', consequences: ['Nothing ships today', 'Costs another round'] },
				{
					label: 'Merge now',
					recommended: true,
					consequences: ['Ships tonight', 'No rollback once migrations run'],
				},
			],
		}

		async function seedObject() {
			const appA = appAs(aId)
			const res = await appA.request(
				jsonRequest('POST', '/api/objects', buildCreateObjectBody(), {
					'x-workspace-id': workspaceId,
				}),
			)
			return (await res.json()) as { id: string }
		}

		it('returns the newest comment that mentions the reader, with its decision parsed', async () => {
			const appA = appAs(aId)
			const appB = appAs(bId)
			const headers = { 'x-workspace-id': workspaceId }
			const obj = await seedObject()

			// An older mention, then a newer one. Only the newer should surface.
			await appB.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: obj.id, content: 'first ask', mentions: [aId] },
					headers,
				),
			)
			const second = await appB.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: obj.id, content: 'second ask', mentions: [aId], decision, attention: 4 },
					headers,
				),
			)
			expect(second.status).toBe(201)

			const res = await appA.request(jsonGet('/api/subscriptions/unread', headers))
			expect(res.status).toBe(200)
			const body = (await res.json()) as {
				items: Array<{ entity_id: string; latest_mention?: Record<string, unknown> }>
			}
			const item = body.items.find((i) => i.entity_id === obj.id)

			expect(item?.latest_mention).toBeDefined()
			expect(item?.latest_mention?.content).toBe('second ask')
			expect(item?.latest_mention?.attention).toBe(4)
			// A person wrote it, so no run is named.
			expect(item?.latest_mention?.session_id).toBeNull()
			// Posting stamps the status the object had, so a card with no status button drops later,
			// the kind (decision, unless the poster said exception), and an end date when the writer
			// left it out.
			expect(item?.latest_mention?.decision).toEqual({
				...decision,
				kind: 'decision',
				status_stamp: { object_id: obj.id, status: 'todo' },
				expires_at: expect.any(String),
			})
		})

		it('carries the draft on the decision to the feed untouched, dash and all', async () => {
			const appA = appAs(aId)
			const appB = appAs(bId)
			const headers = { 'x-workspace-id': workspaceId }
			const obj = await seedObject()
			// The draft is a human's text. It must reach the card exactly as written:
			// a dash and a hedge word would be rejected anywhere in the card's own prose.
			const draft = {
				label: 'Email to Hans',
				to: 'Hans Jensen, Netwerk',
				body: 'Hej Hans,\n\nMange tak \u2014 jeg ringer i morgen.\n\nMvh Seb',
			}

			const posted = await appB.request(
				jsonRequest(
					'POST',
					'/api/events',
					{
						entity_id: obj.id,
						content: 'Approve the note to Hans.',
						mentions: [aId],
						decision: { ...decision, draft },
						attention: 3,
					},
					headers,
				),
			)
			expect(posted.status).toBe(201)

			const res = await appA.request(jsonGet('/api/subscriptions/unread', headers))
			const body = (await res.json()) as {
				items: Array<{
					entity_id: string
					latest_mention?: { decision: { draft?: Record<string, unknown> } | null }
				}>
			}
			const item = body.items.find((i) => i.entity_id === obj.id)
			expect(item?.latest_mention?.decision?.draft).toEqual(draft)
		})

		describe('a draft that points at an object', () => {
			const DRAFT_TEXT = 'Hej Hans,\n\nMå jeg ringe i morgen?\n\nMvh Seb'

			async function seedDraftTask(workspace: string, content: string) {
				const [task] = await db
					.insert(objects)
					.values({
						workspaceId: workspace,
						type: 'task',
						title: 'Approve email to Hans',
						content,
						status: 'backlog',
						createdBy: aId,
					})
					.returning()
				if (!task) throw new Error('failed to seed draft task')
				return task
			}

			async function ask(entityId: string, draft: Record<string, unknown>) {
				const res = await appAs(bId).request(
					jsonRequest(
						'POST',
						'/api/events',
						{
							entity_id: entityId,
							content: 'Approve the note to Hans.',
							mentions: [aId],
							decision: { ...decision, draft },
						},
						{ 'x-workspace-id': workspaceId },
					),
				)
				expect(res.status).toBe(201)
			}

			async function cardDraft(entityId: string) {
				const res = await appAs(aId).request(
					jsonGet('/api/subscriptions/unread', { 'x-workspace-id': workspaceId }),
				)
				const body = (await res.json()) as {
					items: Array<{
						entity_id: string
						latest_mention?: { decision: { draft?: Record<string, unknown> } | null }
					}>
				}
				return body.items.find((i) => i.entity_id === entityId)?.latest_mention?.decision?.draft
			}

			it('shows the description of the object the comment is on, with the default label', async () => {
				const task = await seedDraftTask(workspaceId, DRAFT_TEXT)
				await ask(task.id, { object_id: task.id })

				expect(await cardDraft(task.id)).toMatchObject({
					object_id: task.id,
					label: 'Draft',
					body: DRAFT_TEXT,
				})
			})

			it('shows the description of a different object than the one commented on', async () => {
				const task = await seedDraftTask(workspaceId, DRAFT_TEXT)
				const other = await seedObject()
				await ask(other.id, { object_id: task.id, label: 'Email to Hans', to: 'Hans Jensen' })

				expect(await cardDraft(other.id)).toMatchObject({
					label: 'Email to Hans',
					to: 'Hans Jensen',
					body: DRAFT_TEXT,
				})
			})

			it('shows an edit made after the card was posted', async () => {
				const task = await seedDraftTask(workspaceId, DRAFT_TEXT)
				await ask(task.id, { object_id: task.id })
				await db
					.update(objects)
					.set({ content: 'Hej Hans, ring til mig.' })
					.where(eq(objects.id, task.id))

				expect((await cardDraft(task.id))?.body).toBe('Hej Hans, ring til mig.')
			})

			it('prefers the live description over a stored body', async () => {
				const task = await seedDraftTask(workspaceId, DRAFT_TEXT)
				await ask(task.id, { object_id: task.id, body: 'an older copy' })

				expect((await cardDraft(task.id))?.body).toBe(DRAFT_TEXT)
			})

			it('falls back to the stored body when the object has no description', async () => {
				const task = await seedDraftTask(workspaceId, '')
				await ask(task.id, { object_id: task.id, body: 'the saved text' })

				expect((await cardDraft(task.id))?.body).toBe('the saved text')
			})

			it('adds the preview and where the draft stands when the object is an email', async () => {
				const task = await seedDraftTask(workspaceId, 'Hej Hans,\n\nMå jeg ringe?')
				await db
					.update(objects)
					.set({
						metadata: { kind: 'email', to: 'Hans Jensen <hans@example.com>', subject: 'Opkald' },
					})
					.where(eq(objects.id, task.id))
				await ask(task.id, { object_id: task.id })

				const draft = (await cardDraft(task.id)) as {
					label?: string
					body?: string
					preview?: {
						subject: string | null
						recipients: unknown[]
						delivery?: { state: string }
					}
				}
				expect(draft.label).toBe('Email')
				expect(draft.body).toBe('Hej Hans,\n\nMå jeg ringe?')
				expect(draft.preview).toMatchObject({ subject: 'Opkald', delivery: { state: 'draft' } })
				expect(draft.preview?.recipients).toEqual([
					{ role: 'to', name: 'Hans Jensen', address: 'hans@example.com' },
				])
			})

			it('never reads an object from another workspace', async () => {
				const otherWorkspace = await insertWorkspace(db, aId)
				if (!otherWorkspace) throw new Error('failed to seed workspace')
				const foreign = await seedDraftTask(otherWorkspace.id, 'secret text from elsewhere')
				const obj = await seedObject()
				await ask(obj.id, { object_id: foreign.id, body: 'safe fallback' })

				const draft = await cardDraft(obj.id)

				expect(draft?.body).toBe('safe fallback')
				expect(JSON.stringify(draft)).not.toContain('secret text')
			})

			it('drops the draft when the object is gone and there is no stored body', async () => {
				const obj = await seedObject()
				await ask(obj.id, { object_id: '99999999-9999-4999-8999-999999999999' })

				expect(await cardDraft(obj.id)).toBeUndefined()
			})
		})

		describe('a stack of drafts on one card', () => {
			async function askMany(entityId: string, drafts: Array<Record<string, unknown>>) {
				const res = await appAs(bId).request(
					jsonRequest(
						'POST',
						'/api/events',
						{
							entity_id: entityId,
							content: 'Send these first DMs?',
							mentions: [aId],
							decision: { ...decision, drafts },
						},
						{ 'x-workspace-id': workspaceId },
					),
				)
				return res
			}

			async function cardDrafts(entityId: string) {
				const res = await appAs(aId).request(
					jsonGet('/api/subscriptions/unread', { 'x-workspace-id': workspaceId }),
				)
				const body = (await res.json()) as {
					items: Array<{
						entity_id: string
						latest_mention?: {
							decision: { drafts?: Array<Record<string, unknown>> } | null
						}
					}>
				}
				return body.items.find((i) => i.entity_id === entityId)?.latest_mention?.decision?.drafts
			}

			it('sends every message with its id, label, recipient and text, in order', async () => {
				const obj = await seedObject()
				const res = await askMany(obj.id, [
					{
						id: 'kenneth',
						label: 'LinkedIn DM',
						to: 'Kenneth Krog Madsen',
						body: 'Hej Kenneth, tak for sidst.',
					},
					{ id: 'dan', label: 'Connection note', to: 'Dan Højgaard Jensen', body: 'Hej Dan.' },
				])
				expect(res.status).toBe(201)

				expect(await cardDrafts(obj.id)).toEqual([
					expect.objectContaining({
						id: 'kenneth',
						to: 'Kenneth Krog Madsen',
						body: 'Hej Kenneth, tak for sidst.',
					}),
					expect.objectContaining({ id: 'dan', label: 'Connection note', body: 'Hej Dan.' }),
				])
			})

			it('reads each message live from its own object and leaves the others as stored', async () => {
				const obj = await seedObject()
				const [task] = await db
					.insert(objects)
					.values({
						workspaceId,
						type: 'task',
						title: 'DM to Kenneth',
						content: 'Live text for Kenneth',
						status: 'in_review',
						createdBy: aId,
					})
					.returning()
				if (!task) throw new Error('failed to seed task')
				await askMany(obj.id, [
					{ id: 'kenneth', object_id: task.id, body: 'stale copy' },
					{ id: 'dan', body: 'Hej Dan.' },
				])

				const drafts = await cardDrafts(obj.id)
				expect(drafts?.map((d) => d.body)).toEqual(['Live text for Kenneth', 'Hej Dan.'])
			})

			it('never reads an object from another workspace; it falls back to the stored text', async () => {
				const obj = await seedObject()
				const foreignWorkspace = await insertWorkspace(db, aId)
				const [foreign] = await db
					.insert(objects)
					.values({
						workspaceId: foreignWorkspace.id,
						type: 'task',
						title: 'Foreign',
						content: 'secret text',
						status: 'backlog',
						createdBy: aId,
					})
					.returning()
				if (!foreign) throw new Error('failed to seed foreign object')
				await askMany(obj.id, [{ id: 'x', object_id: foreign.id, body: 'safe fallback' }])

				const drafts = await cardDrafts(obj.id)
				expect(drafts?.[0]?.body).toBe('safe fallback')
				expect(JSON.stringify(drafts)).not.toContain('secret text')
			})

			it('leaves out a message with nothing to show and keeps the rest', async () => {
				const obj = await seedObject()
				await askMany(obj.id, [
					{ id: 'gone', object_id: '99999999-9999-4999-8999-999999999999' },
					{ id: 'dan', body: 'Hej Dan.' },
				])

				expect((await cardDrafts(obj.id))?.map((d) => d.id)).toEqual(['dan'])
			})

			describe('once the messages have gone', () => {
				async function draftTask(status: string) {
					return insertObject(db, workspaceId, aId, { type: 'task', status, content: 'Hej' })
				}

				async function inFeed(entityId: string) {
					const res = await appAs(aId).request(
						jsonGet('/api/subscriptions/unread', { 'x-workspace-id': workspaceId }),
					)
					const body = (await res.json()) as { items: Array<{ entity_id: string }> }
					return body.items.some((i) => i.entity_id === entityId)
				}

				it('leaves the feed when every message points at a finished task', async () => {
					const obj = await seedObject()
					const sent = await draftTask('done')
					const skipped = await draftTask('discarded')
					await askMany(obj.id, [
						{ id: 'a', object_id: sent.id },
						{ id: 'b', object_id: skipped.id },
					])

					expect(await inFeed(obj.id)).toBe(false)
				})

				it('stays while one message still has an open task', async () => {
					const obj = await seedObject()
					const sent = await draftTask('done')
					const waiting = await draftTask('in_review')
					await askMany(obj.id, [
						{ id: 'a', object_id: sent.id },
						{ id: 'b', object_id: waiting.id },
					])

					expect(await inFeed(obj.id)).toBe(true)
				})
			})

			it('rejects more messages than the card can hold', async () => {
				const obj = await seedObject()
				const res = await askMany(
					obj.id,
					Array.from({ length: 11 }, (_, i) => ({ id: `m${i}`, body: 'Hej.' })),
				)
				expect(res.status).toBe(400)
			})
		})

		it('still rejects a card whose own prose breaks the rules when a draft is attached', async () => {
			const appB = appAs(bId)
			const headers = { 'x-workspace-id': workspaceId }
			const obj = await seedObject()

			const res = await appB.request(
				jsonRequest(
					'POST',
					'/api/events',
					{
						entity_id: obj.id,
						content: 'Approve.',
						mentions: [aId],
						decision: {
							...decision,
							ask: 'Should we send it?',
							draft: { label: 'Email', body: 'Hi.' },
						},
					},
					headers,
				),
			)

			expect(res.status).toBe(400)
			expect(JSON.stringify(await res.json())).toContain('decision.ask')
		})

		it('returns a null decision for a plain mention', async () => {
			const appA = appAs(aId)
			const appB = appAs(bId)
			const headers = { 'x-workspace-id': workspaceId }
			const obj = await seedObject()

			await appB.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: obj.id, content: 'just a question', mentions: [aId] },
					headers,
				),
			)

			const res = await appA.request(jsonGet('/api/subscriptions/unread', headers))
			const body = (await res.json()) as {
				items: Array<{ entity_id: string; latest_mention?: Record<string, unknown> }>
			}
			const item = body.items.find((i) => i.entity_id === obj.id)
			expect(item?.latest_mention?.decision).toBeNull()
			expect(item?.latest_mention?.attention).toBeNull()
		})

		// The hard-reject gate: a decision that breaks the house style must not
		// reach the feed as a broken set of buttons, and the agent must be able
		// to fix every rule in one retry.
		it('rejects a malformed decision, listing every violated rule at once', async () => {
			const appB = appAs(bId)
			const headers = { 'x-workspace-id': workspaceId }
			const obj = await seedObject()

			const res = await appB.request(
				jsonRequest(
					'POST',
					'/api/events',
					{
						entity_id: obj.id,
						content: 'ask',
						mentions: [aId],
						decision: {
							...decision,
							title: 'Reviewing',
							summary: 'It is quite bad.',
							ask: 'Approval is needed.',
						},
					},
					headers,
				),
			)

			expect(res.status).toBe(400)
			const body = (await res.json()) as { error?: { details?: Array<{ field: string }> } }
			const fields = new Set((body.error?.details ?? []).map((d) => d.field))
			expect(fields).toContain('decision.title')
			expect(fields).toContain('decision.summary')
			expect(fields).toContain('decision.ask')
		})

		// The card is where the reader answers, so it carries the whole comment.
		// The body used to be cut at 600 characters with a link to the object.
		it('carries a long mention body in full', async () => {
			const appA = appAs(aId)
			const appB = appAs(bId)
			const headers = { 'x-workspace-id': workspaceId }
			const obj = await seedObject()

			await appB.request(
				jsonRequest(
					'POST',
					'/api/events',
					{ entity_id: obj.id, content: 'x'.repeat(1200), mentions: [aId] },
					headers,
				),
			)

			const res = await appA.request(jsonGet('/api/subscriptions/unread', headers))
			const body = (await res.json()) as {
				items: Array<{ entity_id: string; latest_mention?: { content: string } }>
			}
			const mention = body.items.find((i) => i.entity_id === obj.id)?.latest_mention
			expect(mention?.content).toHaveLength(1200)
		})
	})
})

// Silence "unused import" complaints for helpers we kept around for future tests.
void jsonDelete
