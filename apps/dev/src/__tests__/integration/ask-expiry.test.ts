// Every ask an agent posts to a person runs out. A card with no deadline gets one, and a card that
// could not send, spend, delete or move a status names its recommended option as the default. A
// card that runs out with no default and no answer is escalated once and its agent woken. Off
// unless the workspace has the ask-expiry flag.

import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { events, forYouWithdrawals } from '@maskin/db/schema'
import { and, desc, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recordEventReturning } from '../../lib/events/record-event'
import { _resetFeatureFlagConfig } from '../../lib/feature-flags'
import { AskEscalation } from '../../services/ask-escalation'
import { SessionNotAdmittedError } from '../../services/self-start-limits'
import { ensureWorkspaceMember, insertActor, insertObject, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

const { startSessionMock } = vi.hoisted(() => ({
	startSessionMock: vi.fn(
		async (_input: {
			actionPrompt?: string
			actorId?: string
			config?: Record<string, unknown>
			initiatedFromObjectId: string | null
		}) => ({ sessionId: 'session-1', state: 'queued', createdAt: new Date() }),
	),
}))

vi.mock('../../services/session-lifecycle', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/session-lifecycle')>()),
	startSession: startSessionMock,
}))

const { default: eventsRoutes } = await import('../../routes/events')

const MINUTE = 60_000
const HOUR = 60 * MINUTE

describe('every ask to a person expires', () => {
	let workspaceId: string
	let humanId: string
	let agentId: string
	let chiefId: string
	let previousFeatures: string | undefined

	function setFlags(flags: string[]) {
		process.env.FF_WORKSPACE_FEATURES = flags.map((flag) => `${workspaceId}:${flag}`).join(',')
		_resetFeatureFlagConfig()
	}

	beforeEach(async () => {
		startSessionMock.mockReset()
		startSessionMock.mockResolvedValue({
			sessionId: 'session-1',
			state: 'queued',
			createdAt: new Date(),
		})
		previousFeatures = process.env.FF_WORKSPACE_FEATURES
		humanId = getTestActorId()
		workspaceId = (await insertWorkspace(db, humanId)).id
		agentId = (await insertActor(db, { type: 'agent', name: 'Events Lead' })).id
		chiefId = (await insertActor(db, { type: 'agent', name: 'Chief of Staff' })).id
		await ensureWorkspaceMember(db, workspaceId, agentId)
		await ensureWorkspaceMember(db, workspaceId, chiefId)
		setFlags(['ask-expiry'])
	})

	afterEach(() => {
		if (previousFeatures === undefined) Reflect.deleteProperty(process.env, 'FF_WORKSPACE_FEATURES')
		else process.env.FF_WORKSPACE_FEATURES = previousFeatures
		_resetFeatureFlagConfig()
	})

	const plainOptions = () => [
		{
			label: 'Use the short title',
			recommended: true,
			consequences: ['Page goes live', 'Title can change'],
		},
		{ label: 'Hold', consequences: ['Nothing changes', 'Registration waits'] },
	]

	const baseCard = (overrides: Record<string, unknown> = {}) => ({
		title: 'Which webinar title should we use?',
		summary: 'The page is built and waits on a title. Two titles are drafted.',
		options: plainOptions(),
		...overrides,
	})

	function appAs(actorId: string, actorType: string) {
		const app = new OpenAPIHono<{
			Variables: { db: Database; actorId: string; actorType: string }
		}>()
		app.use('*', async (c, next) => {
			c.set('db', db)
			c.set('actorId', actorId)
			c.set('actorType', actorType)
			c.set('notifyBridge' as never, {} as never)
			c.set('sessionManager' as never, { createSession: async () => undefined } as never)
			await next()
		})
		app.route('/api/events', eventsRoutes)
		return app
	}

	const postCard = (objectId: string, decision: Record<string, unknown>, asAgent = agentId) =>
		appAs(asAgent, 'agent').request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: objectId, content: 'Need a call.', mentions: [humanId], decision },
				{ 'X-Workspace-Id': workspaceId },
			),
		)

	const storedDecision = async (objectId: string) => {
		const [row] = await db
			.select({ data: events.data })
			.from(events)
			.where(
				and(
					eq(events.entityId, objectId),
					eq(events.action, 'commented'),
					eq(events.actorId, agentId),
				),
			)
			.orderBy(desc(events.id))
			.limit(1)
		return (row?.data as { decision: Record<string, unknown> }).decision as {
			expires_at?: string
			options: Array<{ default_on_silence?: boolean; label: string }>
		}
	}

	const task = (overrides: Record<string, unknown> = {}) =>
		insertObject(db, workspaceId, humanId, { type: 'task', status: 'in_progress', ...overrides })

	describe('posting a card', () => {
		it('gives a card with no deadline one 48 hours out, and a default on its recommended option', async () => {
			const obj = await task()
			const before = Date.now()
			const res = await postCard(obj.id, baseCard())
			expect(res.status).toBe(201)

			const stored = await storedDecision(obj.id)
			const expires = new Date(stored.expires_at ?? '').getTime()
			expect(expires).toBeGreaterThanOrEqual(before + 48 * HOUR)
			expect(expires).toBeLessThan(Date.now() + 48 * HOUR + MINUTE)
			expect(stored.options.find((option) => option.default_on_silence)?.label).toBe(
				'Use the short title',
			)
		})

		it('keeps a deadline the agent set, and a default it named', async () => {
			const obj = await task()
			const expiresAt = new Date(Date.now() + 5 * HOUR).toISOString()
			await postCard(
				obj.id,
				baseCard({
					expires_at: expiresAt,
					options: [
						{ ...plainOptions()[0], recommended: true },
						{ ...plainOptions()[1], default_on_silence: true },
					],
				}),
			)
			const stored = await storedDecision(obj.id)
			expect(stored.expires_at).toBe(expiresAt)
			expect(stored.options.find((option) => option.default_on_silence)?.label).toBe('Hold')
		})

		it('gives a deadline but no default to a card that could send', async () => {
			const obj = await task()
			await postCard(
				obj.id,
				baseCard({
					no_draft_needed: true,
					options: [
						{
							label: 'Hold',
							recommended: true,
							consequences: ['Nothing is sent', 'The list waits'],
						},
						{
							label: 'Send to all',
							destructive: true,
							consequences: ['400 people get it', 'It cannot be recalled'],
						},
					],
				}),
			)
			const stored = await storedDecision(obj.id)
			expect(stored.expires_at).toBeTruthy()
			expect(stored.options.some((option) => option.default_on_silence)).toBe(false)
		})

		it('gives no default to a card whose recommended option moves a status', async () => {
			const obj = await task()
			await postCard(
				obj.id,
				baseCard({
					options: [
						{
							label: 'Go',
							recommended: true,
							set_status: { status: 'done' },
							consequences: ['Task closes', 'Can reopen'],
						},
						{ label: 'Hold', consequences: ['Nothing changes', 'Task waits'] },
					],
				}),
			)
			const stored = await storedDecision(obj.id)
			expect(stored.expires_at).toBeTruthy()
			expect(stored.options.some((option) => option.default_on_silence)).toBe(false)
		})

		it('changes nothing when the workspace does not have the flag', async () => {
			setFlags([])
			const obj = await task()
			await postCard(obj.id, baseCard())
			const stored = await storedDecision(obj.id)
			expect(stored.expires_at).toBeUndefined()
			expect(stored.options.some((option) => option.default_on_silence)).toBe(false)
		})
	})

	describe('at the deadline', () => {
		// A card as it sits in the table, with a deadline that can already be in the past.
		const storedCard = (
			objectId: string,
			expiresAt: Date,
			overrides: Record<string, unknown> = {},
			actorId = agentId,
		) =>
			recordEventReturning(db, {
				workspaceId,
				actorId,
				action: 'commented',
				entityType: 'object',
				entityId: objectId,
				data: {
					content: 'Need a call.',
					mentions: [humanId],
					decision: baseCard({ expires_at: expiresAt.toISOString(), ...overrides }),
				},
			})

		const escalateAt = (minutesAfterNow: number) =>
			new AskEscalation(db, { now: () => new Date(Date.now() + minutesAfterNow * MINUTE) })

		const commentsOn = (objectId: string) =>
			db
				.select({ data: events.data, actorId: events.actorId })
				.from(events)
				.where(and(eq(events.entityId, objectId), eq(events.action, 'commented')))
				.orderBy(events.id)

		it('escalates once to the Chief of Staff and wakes the asking agent', async () => {
			const obj = await task()
			const card = await storedCard(obj.id, new Date(Date.now() + 10 * MINUTE))

			const scan = escalateAt(15)
			await scan.tick()
			await scan.tick()

			const escalation = (await commentsOn(obj.id)).filter((row) => row.actorId === agentId)[1]
			expect(escalation?.data).toMatchObject({
				mentions: [chiefId],
				parentEventId: Number(card.id),
			})
			expect(startSessionMock).toHaveBeenCalledTimes(1)
			const input = startSessionMock.mock.calls[0]?.[0]
			expect(input?.actorId).toBe(agentId)
			expect(input?.initiatedFromObjectId).toBe(obj.id)
			expect(input?.actionPrompt).toContain('escalated once to Chief of Staff')
			expect(input?.config).toMatchObject({
				start_reason: 'driver_wake',
				ask_escalation: { card_id: Number(card.id) },
			})
		})

		it('also mentions the driver when it is another agent', async () => {
			const driverId = (await insertActor(db, { type: 'agent', name: 'Developer' })).id
			const obj = await task({ driver: driverId })
			await storedCard(obj.id, new Date(Date.now() + 10 * MINUTE))

			await escalateAt(15).tick()

			const escalation = (await commentsOn(obj.id)).filter((row) => row.actorId === agentId)[1]
			expect((escalation?.data as { mentions: string[] }).mentions).toEqual([chiefId, driverId])
		})

		it('escalates to a second person when the Chief of Staff asked', async () => {
			const second = await insertActor(db, { type: 'human', name: 'Second Person' })
			await ensureWorkspaceMember(db, workspaceId, second.id)
			const obj = await task()
			await storedCard(obj.id, new Date(Date.now() + 10 * MINUTE), {}, chiefId)

			await escalateAt(15).tick()

			const escalation = (await commentsOn(obj.id)).filter((row) => row.actorId === chiefId)[1]
			expect((escalation?.data as { mentions: string[] }).mentions).toEqual([second.id])
			expect(startSessionMock.mock.calls[0]?.[0].actorId).toBe(chiefId)
		})

		it('does nothing before the deadline', async () => {
			await storedCard((await task()).id, new Date(Date.now() + 90 * MINUTE))
			await escalateAt(15).tick()
			expect(startSessionMock).not.toHaveBeenCalled()
		})

		it('does not escalate a card that ran out more than 7 days ago', async () => {
			await storedCard((await task()).id, new Date(Date.now() + 10 * MINUTE))
			await escalateAt(8 * 24 * 60).tick()
			expect(startSessionMock).not.toHaveBeenCalled()
		})

		it('does not escalate when a person commented', async () => {
			const obj = await task()
			const card = await storedCard(obj.id, new Date(Date.now() + 10 * MINUTE))
			await recordEventReturning(db, {
				workspaceId,
				actorId: humanId,
				action: 'commented',
				entityType: 'object',
				entityId: obj.id,
				data: { content: 'Hold', parentEventId: Number(card.id) },
			})
			await escalateAt(15).tick()
			expect(startSessionMock).not.toHaveBeenCalled()
		})

		it('does not escalate when the object has closed', async () => {
			const obj = await task({ status: 'done' })
			await storedCard(obj.id, new Date(Date.now() + 10 * MINUTE))
			await escalateAt(15).tick()
			expect(startSessionMock).not.toHaveBeenCalled()
		})

		it('leaves a card with a default to the default on silence', async () => {
			await storedCard((await task()).id, new Date(Date.now() + 10 * MINUTE), {
				options: [{ ...plainOptions()[0], default_on_silence: true }, plainOptions()[1]],
			})
			await escalateAt(15).tick()
			expect(startSessionMock).not.toHaveBeenCalled()
		})

		it('does nothing when the workspace does not have the flag', async () => {
			await storedCard((await task()).id, new Date(Date.now() + 10 * MINUTE))
			setFlags([])
			await escalateAt(15).tick()
			expect(startSessionMock).not.toHaveBeenCalled()
		})

		it('still escalates once when the wake is refused, and does not try again', async () => {
			const obj = await task()
			const card = await storedCard(obj.id, new Date(Date.now() + 10 * MINUTE))
			startSessionMock.mockRejectedValueOnce(
				new SessionNotAdmittedError(
					'agent_daily_budget',
					'blocked',
					'driver_wake',
					null,
					'over budget',
				),
			)

			const scan = escalateAt(15)
			await scan.tick()
			await scan.tick()

			expect((await commentsOn(obj.id)).filter((row) => row.actorId === agentId)).toHaveLength(2)
			expect(startSessionMock).toHaveBeenCalledTimes(1)
			expect(
				await db
					.select()
					.from(forYouWithdrawals)
					.where(eq(forYouWithdrawals.sourceCommentId, Number(card.id))),
			).toHaveLength(1)
		})
	})
})
