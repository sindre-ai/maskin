import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { events, forYouWithdrawals, nextSteps } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { createApiError, formatZodError } from '../../lib/errors'
import { recordEventReturning } from '../../lib/events/record-event'
import { findObjectsNeedingNextStep } from '../../lib/next-steps'
import { ensureWorkspaceMember, insertActor, insertObject, insertWorkspace } from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

const { default: nextStepRoutes } = await import('../../routes/object-next-step')
const { default: objectRoutes } = await import('../../routes/objects')

/**
 * The next step on a driven object, against real Postgres: one open or blocked step per
 * object, a blocked step names exactly one thing it waits on, every write leaves an audit
 * event, and one query finds the driven objects that are late or have no step.
 */

type Env = { Variables: { db: Database; actorId: string; actorType: string } }

function appAs(actorId: string, actorType = 'human') {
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
		c.set('actorType', actorType)
		await next()
	})
	app.route('/api/objects', nextStepRoutes as never)
	app.route('/api/objects', objectRoutes as never)
	return app
}

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString()

async function setup() {
	const human = getTestActorId()
	const workspace = await insertWorkspace(db, human)
	const agent = await insertActor(db, { type: 'agent', name: 'Owner agent' })
	await ensureWorkspaceMember(db, workspace.id, agent.id)
	const bet = await insertObject(db, workspace.id, human, {
		type: 'bet',
		status: 'active',
		driver: agent.id,
	})
	return { human, workspace, agent, bet }
}

async function post(actorId: string, objectId: string, body: unknown) {
	return appAs(actorId, 'agent').request(
		jsonRequest('POST', `/api/objects/${objectId}/next-step`, body),
	)
}

async function patch(actorId: string, objectId: string, body: unknown) {
	return appAs(actorId, 'agent').request(
		jsonRequest('PATCH', `/api/objects/${objectId}/next-step`, body),
	)
}

describe('setting the next step', () => {
	it('stores the step with the caller as owner and records an audit event', async () => {
		const { agent, bet, workspace } = await setup()
		const due = inDays(1)
		const res = await post(agent.id, bet.id, { action: 'Read the sign-up numbers', due_at: due })
		expect(res.status).toBe(201)
		const step = (await res.json()) as Record<string, unknown>
		expect(step).toMatchObject({
			object_id: bet.id,
			action: 'Read the sign-up numbers',
			owner_id: agent.id,
			status: 'open',
			created_by: agent.id,
		})

		const [event] = await db
			.select()
			.from(events)
			.where(
				and(
					eq(events.entityId, bet.id),
					eq(events.action, 'next_step_set'),
					eq(events.workspaceId, workspace.id),
				),
			)
		expect(event?.actorId).toBe(agent.id)
	})

	it('refuses a second open step on the same object, and replaces on request', async () => {
		const { agent, bet } = await setup()
		const first = await post(agent.id, bet.id, { action: 'First', due_at: inDays(1) })
		expect(first.status).toBe(201)

		const second = await post(agent.id, bet.id, { action: 'Second', due_at: inDays(2) })
		expect(second.status).toBe(409)

		const replaced = await post(agent.id, bet.id, {
			action: 'Second',
			due_at: inDays(2),
			replace: true,
		})
		expect(replaced.status).toBe(201)

		const rows = await db.select().from(nextSteps).where(eq(nextSteps.objectId, bet.id))
		expect(rows.filter((r) => r.status === 'open').map((r) => r.action)).toEqual(['Second'])
		const old = rows.find((r) => r.action === 'First')
		expect(old?.status).toBe('skipped')
		expect(old?.closedAt).not.toBeNull()
	})

	it('also holds in the database: a second live row for one object is rejected', async () => {
		const { agent, bet, workspace } = await setup()
		const values = {
			workspaceId: workspace.id,
			objectId: bet.id,
			action: 'A',
			ownerActorId: agent.id,
			dueAt: new Date(),
		}
		await db.insert(nextSteps).values(values)
		await expect(db.insert(nextSteps).values({ ...values, action: 'B' })).rejects.toThrow()
	})

	it('refuses an owner who is not in the workspace', async () => {
		const { agent, bet } = await setup()
		const stranger = await insertActor(db, { type: 'agent', name: 'Stranger' })
		const res = await post(agent.id, bet.id, {
			action: 'Do it',
			due_at: inDays(1),
			owner_id: stranger.id,
		})
		expect(res.status).toBe(400)
	})
})

describe('a blocked step names exactly one thing it waits on', () => {
	it('refuses blocked on two things, and blocked on an actor with no question', async () => {
		const { agent, bet, human } = await setup()
		const other = await insertObject(db, bet.workspaceId, human, { type: 'task', status: 'todo' })
		const two = await post(agent.id, bet.id, {
			action: 'Wait',
			due_at: inDays(1),
			blocked_on_object_id: other.id,
			blocked_on_actor_id: human,
			blocked_reason: 'both',
		})
		expect(two.status).toBe(400)
		const noQuestion = await post(agent.id, bet.id, {
			action: 'Wait',
			due_at: inDays(1),
			blocked_on_actor_id: human,
		})
		expect(noQuestion.status).toBe(400)
	})

	it('refuses to block an open step with prose alone', async () => {
		const { agent, bet } = await setup()
		await post(agent.id, bet.id, { action: 'Go', due_at: inDays(1) })
		const res = await patch(agent.id, bet.id, {
			status: 'blocked',
			blocked_reason: 'waiting for something',
		})
		expect(res.status).toBe(400)
	})

	it('blocks on an object, then back to open clears what it waited on', async () => {
		const { agent, bet, human } = await setup()
		const blocker = await insertObject(db, bet.workspaceId, human, { type: 'task', status: 'todo' })
		await post(agent.id, bet.id, { action: 'Go', due_at: inDays(1) })

		const blocked = await patch(agent.id, bet.id, {
			status: 'blocked',
			blocked_on_object_id: blocker.id,
		})
		expect(blocked.status).toBe(200)
		expect(await blocked.json()).toMatchObject({
			status: 'blocked',
			blocked_on_object_id: blocker.id,
		})

		const reopened = await patch(agent.id, bet.id, { status: 'open' })
		expect(reopened.status).toBe(200)
		expect(await reopened.json()).toMatchObject({ status: 'open', blocked_on_object_id: null })
	})

	it('an object cannot be blocked on itself', async () => {
		const { agent, bet } = await setup()
		const res = await post(agent.id, bet.id, {
			action: 'Go',
			due_at: inDays(1),
			blocked_on_object_id: bet.id,
		})
		expect(res.status).toBe(400)
	})
})

describe('closing and changing the step', () => {
	it('closes as done with evidence, then the object may take a new step', async () => {
		const { agent, bet } = await setup()
		await post(agent.id, bet.id, { action: 'Ship it', due_at: inDays(1) })

		const noEvidence = await patch(agent.id, bet.id, { status: 'done' })
		expect(noEvidence.status).toBe(400)

		const done = await patch(agent.id, bet.id, { status: 'done', evidence: 'PR merged' })
		expect(done.status).toBe(200)
		expect(await done.json()).toMatchObject({ status: 'done', evidence: 'PR merged' })

		const next = await post(agent.id, bet.id, { action: 'Measure it', due_at: inDays(3) })
		expect(next.status).toBe(201)

		const closedEvents = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, bet.id), eq(events.action, 'next_step_closed')))
		expect(closedEvents).toHaveLength(1)
	})

	it('moves the due time and owner of the open step', async () => {
		const { agent, bet, human } = await setup()
		await post(agent.id, bet.id, { action: 'Go', due_at: inDays(1) })
		const due = inDays(5)
		const res = await patch(agent.id, bet.id, { due_at: due, owner_id: human })
		expect(res.status).toBe(200)
		const step = (await res.json()) as { due_at: string; owner_id: string }
		expect(step.owner_id).toBe(human)
		expect(new Date(step.due_at).toISOString()).toBe(due)
	})

	it('answers 404 when there is no open step to change', async () => {
		const { agent, bet } = await setup()
		const res = await patch(agent.id, bet.id, { action: 'Nothing here' })
		expect(res.status).toBe(404)
	})
})

describe('reading it back', () => {
	it('the single-object read carries next_step, null when there is none', async () => {
		const { agent, bet } = await setup()
		const before = await appAs(agent.id, 'agent').request(jsonGet(`/api/objects/${bet.id}`))
		expect(before.status).toBe(200)
		expect(((await before.json()) as { next_step: unknown }).next_step).toBeNull()

		await post(agent.id, bet.id, { action: 'Go', due_at: inDays(1) })
		const after = await appAs(agent.id, 'agent').request(jsonGet(`/api/objects/${bet.id}`))
		expect(((await after.json()) as { next_step: { action: string } }).next_step.action).toBe('Go')
	})
})

describe('one query for driven objects that are late or have no step', () => {
	it('lists an overdue step and a missing step, and skips on-time, blocked and uncovered ones', async () => {
		const { agent, human, workspace } = await setup()
		const make = (over: Record<string, unknown>) =>
			insertObject(db, workspace.id, human, { driver: agent.id, ...over })

		const overdue = await make({ type: 'bet', status: 'active', title: 'overdue' })
		const missing = await make({ type: 'loop', status: 'live', title: 'missing' })
		const onTime = await make({ type: 'bet', status: 'active', title: 'on time' })
		const blocked = await make({ type: 'event', status: 'planned', title: 'blocked' })
		const task = await make({ type: 'task', status: 'in_progress', title: 'task' })
		const draftLoop = await make({ type: 'loop', status: 'draft', title: 'draft loop' })
		const learningLoop = await make({ type: 'loop', status: 'learning', title: 'learning loop' })
		const contactLate = await make({ type: 'contact', status: 'messaged', title: 'late contact' })
		const contactNoStep = await make({ type: 'contact', status: 'messaged', title: 'no step' })
		const contactClosed = await make({ type: 'contact', status: 'converted', title: 'closed' })
		const humanDriven = await insertObject(db, workspace.id, human, {
			type: 'bet',
			status: 'active',
			driver: human,
		})

		const hourAgo = new Date(Date.now() - 3_600_000)
		const steps = [
			{ objectId: overdue.id, dueAt: hourAgo, status: 'open' },
			{ objectId: contactLate.id, dueAt: hourAgo, status: 'open' },
			{ objectId: contactClosed.id, dueAt: hourAgo, status: 'open' },
			{ objectId: onTime.id, dueAt: new Date(Date.now() + 3_600_000), status: 'open' },
			{
				objectId: blocked.id,
				dueAt: hourAgo,
				status: 'blocked',
				blockedOnObjectId: task.id,
			},
		]
		await db.insert(nextSteps).values(
			steps.map((s) => ({
				workspaceId: workspace.id,
				action: 'x',
				ownerActorId: agent.id,
				...s,
			})),
		)

		const found = await findObjectsNeedingNextStep(db, { workspaceId: workspace.id })
		const byId = new Map(found.map((f) => [f.objectId, f.reason]))
		expect(byId.get(overdue.id)).toBe('overdue')
		expect(byId.get(missing.id)).toBe('missing')
		expect(byId.get(learningLoop.id)).toBe('missing')
		expect(byId.get(contactLate.id)).toBe('overdue')
		for (const skipped of [
			onTime,
			blocked,
			task,
			draftLoop,
			humanDriven,
			contactNoStep,
			contactClosed,
		]) {
			expect(byId.has(skipped.id)).toBe(false)
		}
	})
})

describe('a step dated after the object deadline', () => {
	const day = (iso: string) => iso.slice(0, 10)

	async function notesOn(objectId: string) {
		const rows = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, objectId), eq(events.action, 'commented')))
		return rows.map((r) => (r.data as { content: string }).content)
	}

	async function taskWithDeadline(deadline: string | null) {
		const { human, workspace, agent } = await setup()
		const task = await insertObject(db, workspace.id, human, {
			type: 'task',
			status: 'in_progress',
			driver: agent.id,
			metadata: deadline ? { deadline } : {},
		})
		return { agent, task }
	}

	it('leaves one note naming both dates and the owner, and still saves the step', async () => {
		const { agent, task } = await taskWithDeadline(day(inDays(1)))
		const due = inDays(3)
		const res = await post(agent.id, task.id, { action: 'Check the numbers', due_at: due })
		expect(res.status).toBe(201)
		const notes = await notesOn(task.id)
		expect(notes).toHaveLength(1)
		expect(notes[0]).toContain(day(due))
		expect(notes[0]).toContain(day(inDays(1)))
		expect(notes[0]).toContain('Owner agent')
	})

	it('leaves no note when the step is due on or before the deadline day', async () => {
		const { agent, task } = await taskWithDeadline(day(inDays(2)))
		const res = await post(agent.id, task.id, { action: 'Check', due_at: inDays(2) })
		expect(res.status).toBe(201)
		expect(await notesOn(task.id)).toHaveLength(0)
	})

	it('never flags an object with no deadline', async () => {
		const { agent, task } = await taskWithDeadline(null)
		const res = await post(agent.id, task.id, { action: 'Check', due_at: inDays(30) })
		expect(res.status).toBe(201)
		expect(await notesOn(task.id)).toHaveLength(0)
	})

	it('flags a step moved past the deadline with an update', async () => {
		const { agent, task } = await taskWithDeadline(day(inDays(2)))
		await post(agent.id, task.id, { action: 'Check', due_at: inDays(1) })
		expect(await notesOn(task.id)).toHaveLength(0)
		const res = await patch(agent.id, task.id, { due_at: inDays(5) })
		expect(res.status).toBe(200)
		expect(await notesOn(task.id)).toHaveLength(1)
	})
})

describe('an agent that blocks on a person needs a live decision card', () => {
	const goodDecision = (expiresAt?: Date) => ({
		title: 'Which way should we go?',
		summary: 'Two ways forward are open.',
		options: [
			{ label: 'A', recommended: true, consequences: ['Ships today', 'Costs a day'] },
			{ label: 'B', consequences: ['Ships Friday', 'Costs nothing'] },
		],
		...(expiresAt ? { expires_at: expiresAt.toISOString() } : {}),
	})

	async function card(
		f: { workspace: { id: string }; human: string },
		objectId: string,
		authorId: string,
		over: {
			attention?: number
			mentions?: string[]
			decision?: Record<string, unknown> | null
		} = {},
	) {
		const row = await recordEventReturning(db, {
			workspaceId: f.workspace.id,
			actorId: authorId,
			action: 'commented',
			entityType: 'object',
			entityId: objectId,
			data: {
				content: 'Which way?',
				mentions: over.mentions ?? [f.human],
				attention: over.attention ?? 4,
				...(over.decision === null ? {} : { decision: over.decision ?? goodDecision() }),
			},
		})
		return Number(row.id)
	}

	const blockOnCard = (agentId: string, objectId: string, cardId: number) =>
		post(agentId, objectId, {
			action: 'Wait for the answer',
			due_at: inDays(1),
			blocked_on_decision_comment_id: cardId,
		})

	it('refuses a block on a person with no card, on set and on update', async () => {
		const f = await setup()
		const set = await post(f.agent.id, f.bet.id, {
			action: 'Wait',
			due_at: inDays(1),
			blocked_on_actor_id: f.human,
			blocked_reason: 'Which lease applies?',
		})
		expect(set.status).toBe(400)
		const body = (await set.json()) as { error: { message: string } }
		expect(body.error.message).toContain('decision block')
		expect(body.error.message).toContain('blocked_on_decision_comment_id')

		await post(f.agent.id, f.bet.id, { action: 'Go', due_at: inDays(1) })
		const update = await patch(f.agent.id, f.bet.id, {
			status: 'blocked',
			blocked_on_actor_id: f.human,
			blocked_reason: 'Which lease applies?',
		})
		expect(update.status).toBe(400)
		const [row] = await db.select().from(nextSteps).where(eq(nextSteps.objectId, f.bet.id))
		expect(row?.status).toBe('open')
	})

	it('accepts a live card of its own, on set and on update', async () => {
		const f = await setup()
		const cardId = await card(f, f.bet.id, f.agent.id)
		const res = await blockOnCard(f.agent.id, f.bet.id, cardId)
		expect(res.status).toBe(201)
		expect(await res.json()).toMatchObject({
			status: 'blocked',
			blocked_on_decision_comment_id: cardId,
		})

		const g = await setup()
		await post(g.agent.id, g.bet.id, { action: 'Go', due_at: inDays(1) })
		const gCard = await card(g, g.bet.id, g.agent.id)
		const updated = await patch(g.agent.id, g.bet.id, {
			status: 'blocked',
			blocked_on_decision_comment_id: gCard,
		})
		expect(updated.status).toBe(200)
	})

	it('refuses a card from another agent', async () => {
		const f = await setup()
		const other = await insertActor(db, { type: 'agent', name: 'Other agent' })
		await ensureWorkspaceMember(db, f.workspace.id, other.id)
		const cardId = await card(f, f.bet.id, other.id)
		expect((await blockOnCard(f.agent.id, f.bet.id, cardId)).status).toBe(400)
	})

	it('refuses a card on another object', async () => {
		const f = await setup()
		const elsewhere = await insertObject(db, f.workspace.id, f.human, {
			type: 'bet',
			status: 'active',
			driver: f.agent.id,
		})
		const cardId = await card(f, elsewhere.id, f.agent.id)
		expect((await blockOnCard(f.agent.id, f.bet.id, cardId)).status).toBe(400)
	})

	it('refuses a card below attention 3, and one with no person mentioned', async () => {
		const f = await setup()
		const quiet = await card(f, f.bet.id, f.agent.id, { attention: 2 })
		expect((await blockOnCard(f.agent.id, f.bet.id, quiet)).status).toBe(400)

		const noOne = await card(f, f.bet.id, f.agent.id, { mentions: [] })
		expect((await blockOnCard(f.agent.id, f.bet.id, noOne)).status).toBe(400)

		const onlyAgent = await card(f, f.bet.id, f.agent.id, { mentions: [f.agent.id] })
		expect((await blockOnCard(f.agent.id, f.bet.id, onlyAgent)).status).toBe(400)
	})

	it('refuses a comment with no decision block', async () => {
		const f = await setup()
		const plain = await card(f, f.bet.id, f.agent.id, { decision: null })
		expect((await blockOnCard(f.agent.id, f.bet.id, plain)).status).toBe(400)
	})

	it('refuses an expired card', async () => {
		const f = await setup()
		const expired = await card(f, f.bet.id, f.agent.id, {
			decision: goodDecision(new Date(Date.now() - 60_000)),
		})
		expect((await blockOnCard(f.agent.id, f.bet.id, expired)).status).toBe(400)
	})

	it('refuses a withdrawn card', async () => {
		const f = await setup()
		const cardId = await card(f, f.bet.id, f.agent.id)
		await db.insert(forYouWithdrawals).values({
			sourceCommentId: cardId,
			workspaceId: f.workspace.id,
			withdrawnBy: f.agent.id,
			reason: 'test',
		})
		expect((await blockOnCard(f.agent.id, f.bet.id, cardId)).status).toBe(400)
	})

	it('refuses a card a person has already answered', async () => {
		const f = await setup()
		const cardId = await card(f, f.bet.id, f.agent.id)
		await recordEventReturning(db, {
			workspaceId: f.workspace.id,
			actorId: f.human,
			action: 'commented',
			entityType: 'object',
			entityId: f.bet.id,
			data: { content: 'B' },
		})
		expect((await blockOnCard(f.agent.id, f.bet.id, cardId)).status).toBe(400)
	})

	it('does not refuse a person writing the same block', async () => {
		const f = await setup()
		const second = await insertActor(db, { type: 'human', name: 'Second person' })
		await ensureWorkspaceMember(db, f.workspace.id, second.id)
		const res = await appAs(f.human, 'human').request(
			jsonRequest('POST', `/api/objects/${f.bet.id}/next-step`, {
				action: 'Wait',
				due_at: inDays(1),
				blocked_on_actor_id: second.id,
				blocked_reason: 'Which lease applies?',
			}),
		)
		expect(res.status).toBe(201)
	})

	it('leaves a block on another agent or on an object as it was', async () => {
		const f = await setup()
		const other = await insertActor(db, { type: 'agent', name: 'Other agent' })
		await ensureWorkspaceMember(db, f.workspace.id, other.id)
		const onAgent = await post(f.agent.id, f.bet.id, {
			action: 'Wait',
			due_at: inDays(1),
			blocked_on_actor_id: other.id,
			blocked_reason: 'Need the numbers',
		})
		expect(onAgent.status).toBe(201)

		const g = await setup()
		const blocker = await insertObject(db, g.workspace.id, g.human, {
			type: 'task',
			status: 'todo',
		})
		const onObject = await post(g.agent.id, g.bet.id, {
			action: 'Wait',
			due_at: inDays(1),
			blocked_on_object_id: blocker.id,
		})
		expect(onObject.status).toBe(201)
	})
})
