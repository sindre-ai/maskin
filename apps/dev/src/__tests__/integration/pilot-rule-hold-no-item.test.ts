import type { Database } from '@maskin/db'
import { events, forYouWithdrawals, objects, sessions } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { postComment } from '../../lib/comments'
import {
	FLOW_CALL_ANSWERED_ACTION,
	FLOW_GATE_REFUSED_ACTION,
	holdOutsideFlow,
	recordFlowCallAnswer,
	resolveFlowCallTap,
} from '../../lib/pilot-hold'
import { buildSession, insertActor, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

// A person chats with an agent: the session started from no item. A rule asks about the call.
async function chatSetup() {
	const ws = await insertWorkspace(db, getTestActorId())
	const agent = await insertActor(db, { type: 'agent' })
	const [session] = await db
		.insert(sessions)
		.values(
			buildSession({
				workspaceId: ws.id,
				actorId: agent.id,
				initiatedFromObjectId: null,
				createdBy: getTestActorId(),
			}),
		)
		.returning()
	return { ws, agent, session }
}

const call = (s: Awaited<ReturnType<typeof chatSetup>>, args: unknown = { voucher: 'v1' }) =>
	holdOutsideFlow(db as Database, {
		workspaceId: s.ws.id,
		agentId: s.agent.id,
		sessionId: s.session.id,
		tool: 'dinero__BookVoucher',
		args,
	})

const tasksOf = (workspaceId: string) =>
	db
		.select()
		.from(objects)
		.where(and(eq(objects.workspaceId, workspaceId), eq(objects.type, 'task')))

describe('a rule asks about a call in a chat with no item', () => {
	it('makes one anchor task, links the session to it and posts one card there', async () => {
		const s = await chatSetup()
		const first = await call(s)
		expect(first.held).toBe(true)
		expect(first.held && first.message).toContain('A card is waiting')

		const tasks = await tasksOf(s.ws.id)
		expect(tasks).toHaveLength(1)
		expect(tasks[0]).toMatchObject({
			title: 'Approve dinero__BookVoucher',
			status: 'backlog',
			driver: s.agent.id,
			metadata: { source: 'other' },
		})
		const [session] = await db.select().from(sessions).where(eq(sessions.id, s.session.id))
		expect(session?.initiatedFromObjectId).toBe(tasks[0]?.id)

		const cards = await db
			.select()
			.from(events)
			.where(and(eq(events.workspaceId, s.ws.id), eq(events.action, 'commented')))
		expect(cards).toHaveLength(1)
		expect(cards[0]?.entityId).toBe(tasks[0]?.id)
	})

	it('reuses the anchor for the same call and for another call in the session', async () => {
		const s = await chatSetup()
		await call(s)
		await call(s)
		await call(s, { voucher: 'v2' })
		expect(await tasksOf(s.ws.id)).toHaveLength(1)
		const cards = await db
			.select()
			.from(events)
			.where(and(eq(events.workspaceId, s.ws.id), eq(events.action, 'commented')))
		// One card per distinct call, both on the one anchor.
		expect(cards).toHaveLength(2)
	})

	it('lets the repeat through once after Approve', async () => {
		const s = await chatSetup()
		await call(s)
		const [refused] = await db
			.select()
			.from(events)
			.where(and(eq(events.workspaceId, s.ws.id), eq(events.action, FLOW_GATE_REFUSED_ACTION)))
		const data = refused?.data as { card_event_id: string }
		const tap = await resolveFlowCallTap(db as Database, {
			workspaceId: s.ws.id,
			entityId: refused?.entityId as string,
			parentEventId: Number(data.card_event_id),
			content: 'Approve',
		})
		expect(tap).not.toBeNull()
		await recordFlowCallAnswer(db, {
			workspaceId: s.ws.id,
			approverId: getTestActorId(),
			tap: tap as NonNullable<typeof tap>,
		})
		expect(
			await db
				.select()
				.from(events)
				.where(and(eq(events.workspaceId, s.ws.id), eq(events.action, FLOW_CALL_ANSWERED_ACTION))),
		).toHaveLength(1)

		expect((await call(s)).held).toBe(false)
		// The approval is spent: the same call asks again.
		expect((await call(s)).held).toBe(true)
		expect(await tasksOf(s.ws.id)).toHaveLength(1)
	})

	it('still holds a call with no session, and makes no task', async () => {
		const s = await chatSetup()
		const res = await holdOutsideFlow(db as Database, {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			sessionId: null,
			tool: 'dinero__BookVoucher',
			args: {},
		})
		expect(res.held).toBe(true)
		expect(await tasksOf(s.ws.id)).toHaveLength(0)
	})

	describe('several held calls at once', () => {
		const cardsOf = (workspaceId: string) =>
			db
				.select()
				.from(events)
				.where(and(eq(events.workspaceId, workspaceId), eq(events.action, 'commented')))
		const withdrawnOf = (workspaceId: string) =>
			db.select().from(forYouWithdrawals).where(eq(forYouWithdrawals.workspaceId, workspaceId))

		it('leaves one live card per call, and a tap lets only its call through, once', async () => {
			const s = await chatSetup()
			await call(s, { voucher: 'v1' })
			await call(s, { voucher: 'v2' })
			expect(await cardsOf(s.ws.id)).toHaveLength(2)
			expect(await withdrawnOf(s.ws.id)).toHaveLength(0)

			// The person taps the first card, not the newest one.
			const [first] = await db
				.select()
				.from(events)
				.where(and(eq(events.workspaceId, s.ws.id), eq(events.action, FLOW_GATE_REFUSED_ACTION)))
				.orderBy(events.id)
				.limit(1)
			const tap = await resolveFlowCallTap(db as Database, {
				workspaceId: s.ws.id,
				entityId: first?.entityId as string,
				parentEventId: Number((first?.data as { card_event_id: string }).card_event_id),
				content: 'Approve',
			})
			await recordFlowCallAnswer(db, {
				workspaceId: s.ws.id,
				approverId: getTestActorId(),
				tap: tap as NonNullable<typeof tap>,
			})

			expect((await call(s, { voucher: 'v2' })).held).toBe(true)
			expect((await call(s, { voucher: 'v1' })).held).toBe(false)
			expect((await call(s, { voucher: 'v1' })).held).toBe(true)
			// The second call still waits on its own card, which no one retired.
			expect(await withdrawnOf(s.ws.id)).toHaveLength(0)
			expect(await cardsOf(s.ws.id)).toHaveLength(3)
		})

		it('is not retired by an ordinary decision card from the same agent on the same object', async () => {
			const s = await chatSetup()
			await call(s)
			const [task] = await tasksOf(s.ws.id)
			await postComment(db, {
				workspaceId: s.ws.id,
				actorId: s.agent.id,
				entityId: task?.id as string,
				content: 'Plain question',
				decision: {
					title: 'Go ahead?',
					summary: 'A plain agent card.',
					options: [
						{ label: 'Yes', recommended: true, consequences: ['It runs', 'It cannot be undone'] },
						{ label: 'No', consequences: ['It stops', 'Nothing runs'] },
					],
				},
			})
			expect(await withdrawnOf(s.ws.id)).toHaveLength(0)
			// The call still waits on its card: no second card.
			expect((await call(s)).held).toBe(true)
			expect(await cardsOf(s.ws.id)).toHaveLength(2)
		})

		it('says where the card is when the same call is held again on another item', async () => {
			const s = await chatSetup()
			await call(s)
			// Another session of the same agent, with its own anchor task.
			const [other] = await db
				.insert(sessions)
				.values(
					buildSession({
						workspaceId: s.ws.id,
						actorId: s.agent.id,
						initiatedFromObjectId: null,
						createdBy: getTestActorId(),
					}),
				)
				.returning()
			const again = await holdOutsideFlow(db as Database, {
				workspaceId: s.ws.id,
				agentId: s.agent.id,
				sessionId: other?.id,
				tool: 'dinero__BookVoucher',
				args: { voucher: 'v1' },
			})
			expect(again.held && again.message).toContain('The card is on')
			expect(again.held && again.message).toContain('Approve dinero__BookVoucher')
			// No second card for the same call.
			expect(await cardsOf(s.ws.id)).toHaveLength(1)
		})
	})
})
