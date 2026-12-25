// Each answered decision card leaves exactly one decision record marked card_answer: a tap on an
// option, a typed reply, or a default carried out on silence. Agents write their own records,
// marked agent_reported. See lib/decision-record.ts.

import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { events, forYouDismissals, forYouWithdrawals, objects, workspaces } from '@maskin/db/schema'
import { DECISIONS_DEFAULT_SETTINGS } from '@maskin/ext-decisions/shared'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { postComment } from '../../lib/comments'
import { recordEventReturning } from '../../lib/events/record-event'
import { _resetFeatureFlagConfig } from '../../lib/feature-flags'
import { DecisionDefaultWake } from '../../services/decision-default-wake'
import { ensureWorkspaceMember, insertActor, insertObject, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

const { startSessionMock } = vi.hoisted(() => ({
	startSessionMock: vi.fn(async () => ({
		sessionId: 'session-1',
		state: 'queued',
		createdAt: new Date(),
	})),
}))

vi.mock('../../services/session-lifecycle', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/session-lifecycle')>()),
	startSession: startSessionMock,
}))

const { default: eventsRoutes } = await import('../../routes/events')
const { default: objectsRoutes } = await import('../../routes/objects')
const { default: forYouRoutes } = await import('../../routes/for-you')

const MINUTE = 60_000

describe('decision records', () => {
	let workspaceId: string
	let humanId: string
	let agentId: string
	let previousFeatures: string | undefined

	beforeEach(async () => {
		startSessionMock.mockClear()
		previousFeatures = process.env.FF_WORKSPACE_FEATURES
		humanId = getTestActorId()
		workspaceId = (await insertWorkspace(db, humanId)).id
		agentId = (await insertActor(db, { type: 'agent', name: 'Events Lead' })).id
		await ensureWorkspaceMember(db, workspaceId, agentId)
		await db
			.update(workspaces)
			.set({
				settings: {
					enabled_modules: ['work', 'decisions'],
					statuses: DECISIONS_DEFAULT_SETTINGS.statuses,
					field_definitions: DECISIONS_DEFAULT_SETTINGS.field_definitions,
					display_names: DECISIONS_DEFAULT_SETTINGS.display_names,
				},
			})
			.where(eq(workspaces.id, workspaceId))
		process.env.FF_WORKSPACE_FEATURES = `${workspaceId}:decision-default`
		_resetFeatureFlagConfig()
	})

	afterEach(() => {
		if (previousFeatures === undefined) Reflect.deleteProperty(process.env, 'FF_WORKSPACE_FEATURES')
		else process.env.FF_WORKSPACE_FEATURES = previousFeatures
		_resetFeatureFlagConfig()
	})

	function appAs(actorId: string, actorType: string, route: typeof eventsRoutes, base: string) {
		const app = new OpenAPIHono<{
			Variables: { db: Database; actorId: string; actorType: string }
		}>()
		app.use('*', async (c, next) => {
			c.set('db', db)
			c.set('actorId', actorId)
			c.set('actorType', actorType)
			c.set('workspaceRole' as never, 'owner' as never)
			c.set('notifyBridge' as never, {} as never)
			c.set('sessionManager' as never, { createSession: async () => undefined } as never)
			await next()
		})
		app.route(base, route)
		return app
	}

	const card = (overrides: Record<string, unknown> = {}) => ({
		title: 'Which webinar title should we use?',
		summary: 'The page is built and waits on a title. Two titles are drafted.',
		options: [
			{
				label: 'Use the short title',
				recommended: true,
				default_on_silence: true,
				consequences: ['Registration page goes live today', 'Title can still be changed'],
			},
			{ label: 'Hold', consequences: ['Nothing changes', 'Registration waits'] },
		],
		expires_at: new Date(Date.now() + 60 * MINUTE).toISOString(),
		...overrides,
	})

	const task = () => insertObject(db, workspaceId, humanId, { type: 'task', status: 'in_progress' })

	// A card as an agent left it, with a deadline that can already be near.
	const storedCard = (
		objectId: string,
		decision: Record<string, unknown> = card(),
		parentEventId?: number,
	) =>
		recordEventReturning(db, {
			workspaceId,
			actorId: agentId,
			action: 'commented',
			entityType: 'object',
			entityId: objectId,
			data: { content: 'Need a call.', mentions: [humanId], decision, parentEventId },
		})

	const reply = (objectId: string, parentEventId: number, content: string, as = humanId) =>
		appAs(as, as === humanId ? 'human' : 'agent', eventsRoutes, '/api/events').request(
			jsonRequest(
				'POST',
				'/api/events',
				{ entity_id: objectId, parent_event_id: parentEventId, content },
				{ 'X-Workspace-Id': workspaceId },
			),
		)

	const records = () =>
		db
			.select()
			.from(objects)
			.where(and(eq(objects.workspaceId, workspaceId), eq(objects.type, 'decision')))

	it('writes one card_answer record when a person taps an option', async () => {
		const obj = await task()
		const posted = await storedCard(obj.id)
		const res = await reply(obj.id, Number(posted.id), 'Hold')
		expect(res.status).toBe(201)

		const rows = await records()
		expect(rows).toHaveLength(1)
		expect(rows[0]?.status).toBe('decided')
		expect(rows[0]?.metadata).toMatchObject({
			source: 'card_answer',
			answered_via: 'tap',
			card_id: String(posted.id),
			decider: humanId,
		})
	})

	it('keeps who asked and what was offered on a tap, labels and ids only', async () => {
		const obj = await task()
		const posted = await storedCard(obj.id)
		await reply(obj.id, Number(posted.id), 'Hold')

		const [row] = await records()
		expect(row?.metadata).toMatchObject({
			asked_by: agentId,
			card_object_id: obj.id,
			options_offered: JSON.stringify(['Use the short title', 'Hold']),
			recommended_option: 'Use the short title',
			chosen_option: 'Hold',
			followed_recommendation: 'no',
		})
		// No summary, ask text or thread text beyond the labels and ids above.
		const stored = JSON.stringify(row?.metadata)
		expect(stored).not.toContain('The page is built')
		expect(stored).not.toContain('Registration waits')
	})

	it('marks a tap on the recommended option as followed', async () => {
		const obj = await task()
		const posted = await storedCard(obj.id)
		await reply(obj.id, Number(posted.id), 'Use the short title')

		const [row] = await records()
		expect(row?.metadata).toMatchObject({
			chosen_option: 'Use the short title',
			followed_recommendation: 'yes',
		})
	})

	it('writes one card_answer record when a person types a plain reply', async () => {
		const obj = await task()
		const posted = await storedCard(obj.id)
		await reply(obj.id, Number(posted.id), 'Neither, ask me on Monday')

		const rows = await records()
		expect(rows).toHaveLength(1)
		expect(rows[0]?.metadata).toMatchObject({ source: 'card_answer', answered_via: 'typed' })
	})

	it('keeps the asker and options on a typed reply, with no option chosen', async () => {
		const obj = await task()
		await reply(obj.id, Number((await storedCard(obj.id)).id), 'Neither, ask me on Monday')

		const [row] = await records()
		expect(row?.metadata).toMatchObject({
			asked_by: agentId,
			card_object_id: obj.id,
			options_offered: JSON.stringify(['Use the short title', 'Hold']),
			recommended_option: 'Use the short title',
			chosen_option: '',
			followed_recommendation: 'typed',
		})
	})

	it('writes nothing more for later replies in the same thread', async () => {
		const obj = await task()
		const posted = await storedCard(obj.id)
		await reply(obj.id, Number(posted.id), 'Hold')
		await reply(obj.id, Number(posted.id), 'Thanks, one more thing')
		await reply(obj.id, Number(posted.id), 'Hold')
		expect(await records()).toHaveLength(1)
	})

	it('writes a record per card when a thread holds two cards', async () => {
		const obj = await task()
		const first = await storedCard(obj.id)
		await reply(obj.id, Number(first.id), 'Hold')
		const second = await storedCard(obj.id, card({ title: 'Which date do we pick?' }))
		await reply(obj.id, Number(second.id), 'Hold')
		expect(await records()).toHaveLength(2)
	})

	it('writes nothing for a reply to a comment that is not a decision card', async () => {
		const obj = await task()
		const plain = await recordEventReturning(db, {
			workspaceId,
			actorId: agentId,
			action: 'commented',
			entityType: 'object',
			entityId: obj.id,
			data: { content: 'No ask.' },
		})
		await reply(obj.id, Number(plain.id), 'Thanks')
		expect(await records()).toHaveLength(0)
	})

	it('writes nothing for an exception card', async () => {
		const obj = await task()
		const posted = await storedCard(obj.id, card({ kind: 'exception' }))
		await reply(obj.id, Number(posted.id), 'Hold')
		expect(await records()).toHaveLength(0)
	})

	it('writes nothing when an agent replies to a card', async () => {
		const obj = await task()
		const posted = await storedCard(obj.id)
		await reply(obj.id, Number(posted.id), 'Hold', agentId)
		expect(await records()).toHaveLength(0)
	})

	describe('a card that only approves a prepared message', () => {
		const draft = { body: 'Hi Sarah, the invoice is attached.' }
		const send = {
			label: 'Send it',
			recommended: true,
			destructive: true,
			consequences: ['The message goes out now', 'It cannot be recalled'],
		}
		const skip = { label: 'Skip', consequences: ['Nothing is sent', 'The draft stays'] }
		const hold = { label: 'Hold', consequences: ['Nothing is sent', 'The draft waits'] }
		const sendCard = (overrides: Record<string, unknown> = {}) =>
			card({ draft, options: [send, skip], expires_at: undefined, ...overrides })

		it('writes no record when a person taps Send it', async () => {
			const obj = await task()
			const posted = await storedCard(obj.id, sendCard())
			expect((await reply(obj.id, Number(posted.id), 'Send it')).status).toBe(201)
			expect(await records()).toHaveLength(0)
		})

		it('writes no record when a person taps Skip or Hold', async () => {
			const obj = await task()
			const posted = await storedCard(obj.id, sendCard({ options: [send, skip, hold] }))
			await reply(obj.id, Number(posted.id), 'Skip')
			await reply(obj.id, Number(posted.id), 'Hold')
			expect(await records()).toHaveLength(0)
		})

		it('writes no record for a batch of drafts', async () => {
			const obj = await task()
			const posted = await storedCard(
				obj.id,
				sendCard({
					draft: undefined,
					drafts: [
						{ id: 'a', body: 'One' },
						{ id: 'b', body: 'Two' },
					],
				}),
			)
			await reply(obj.id, Number(posted.id), 'Send it')
			expect(await records()).toHaveLength(0)
		})

		it('writes no record for a typed reply, such as an edit request', async () => {
			const obj = await task()
			const posted = await storedCard(obj.id, sendCard())
			await reply(obj.id, Number(posted.id), 'Change the greeting first')
			expect(await records()).toHaveLength(0)
		})

		it('does not fall back to an older real choice in the same thread', async () => {
			const obj = await task()
			const first = await storedCard(obj.id)
			await storedCard(obj.id, sendCard(), Number(first.id))
			await reply(obj.id, Number(first.id), 'Send it')
			expect(await records()).toHaveLength(0)
		})

		it('still writes one record when a send sits next to a real option', async () => {
			const obj = await task()
			const later = { ...send, label: 'Send tomorrow instead', recommended: false }
			const posted = await storedCard(obj.id, sendCard({ options: [send, later] }))
			await reply(obj.id, Number(posted.id), 'Send tomorrow instead')
			expect(await records()).toHaveLength(1)
		})

		it('still writes one record when the send also moves a status', async () => {
			const obj = await task()
			const posted = await storedCard(
				obj.id,
				sendCard({ options: [{ ...send, set_status: { status: 'done' } }, skip] }),
			)
			await reply(obj.id, Number(posted.id), 'Send it')
			expect(await records()).toHaveLength(1)
		})
	})

	it('writes one record when the default is taken on silence, once', async () => {
		const obj = await task()
		const posted = await storedCard(
			obj.id,
			card({ expires_at: new Date(Date.now() + 10 * MINUTE).toISOString() }),
		)
		const wake = new DecisionDefaultWake(db, { now: () => new Date(Date.now() + 15 * MINUTE) })
		await wake.tick()
		await wake.tick()

		const rows = await records()
		expect(rows).toHaveLength(1)
		expect(rows[0]?.metadata).toMatchObject({
			source: 'card_answer',
			answered_via: 'default',
			card_id: String(posted.id),
			decider: agentId,
			asked_by: agentId,
			card_object_id: obj.id,
			options_offered: JSON.stringify(['Use the short title', 'Hold']),
			recommended_option: 'Use the short title',
			chosen_option: 'Use the short title',
			followed_recommendation: 'yes',
		})
	})

	describe('a card that ends with no offered option picked', () => {
		const noPick = {
			asked_by: undefined as string | undefined,
			chosen_option: '',
			recommended_option: 'Use the short title',
			options_offered: JSON.stringify(['Use the short title', 'Hold']),
		}

		const dismiss = (commentId: number) =>
			appAs(humanId, 'human', forYouRoutes, '/api/for-you').request(
				jsonRequest(
					'POST',
					'/api/for-you/dismissals',
					{ source_comment_id: commentId },
					{ 'X-Workspace-Id': workspaceId },
				),
			)

		it('writes one record with reason dismissed when a person dismisses the card', async () => {
			const obj = await task()
			const posted = await storedCard(obj.id)
			expect((await dismiss(Number(posted.id))).status).toBe(200)
			// Dismissing again, or after an undo, writes nothing more.
			await dismiss(Number(posted.id))

			const rows = await records()
			expect(rows).toHaveLength(1)
			expect(rows[0]?.metadata).toMatchObject({
				source: 'card_answer',
				reason: 'dismissed',
				card_id: String(posted.id),
				decider: humanId,
				asked_by: agentId,
				card_object_id: obj.id,
				options_offered: noPick.options_offered,
				recommended_option: noPick.recommended_option,
				chosen_option: '',
			})
			const metadata = rows[0]?.metadata as Record<string, unknown>
			expect(metadata.answered_via).toBeUndefined()
			expect(metadata.followed_recommendation).toBeUndefined()
			expect(typeof metadata.asked_at).toBe('string')
			expect(JSON.stringify(metadata)).not.toContain('The page is built')
		})

		it('writes nothing when a person dismisses a card that only approves a send', async () => {
			const obj = await task()
			const posted = await storedCard(
				obj.id,
				card({
					draft: { body: 'Hi Sarah, the invoice is attached.' },
					options: [
						{
							label: 'Send it',
							recommended: true,
							destructive: true,
							consequences: ['The message goes out now', 'It cannot be recalled'],
						},
						{ label: 'Skip', consequences: ['Nothing is sent', 'The draft stays'] },
					],
					expires_at: undefined,
				}),
			)
			await dismiss(Number(posted.id))
			expect(await records()).toHaveLength(0)
		})

		it('still records the answer when a card was dismissed first', async () => {
			const obj = await task()
			const posted = await storedCard(obj.id)
			await dismiss(Number(posted.id))
			await reply(obj.id, Number(posted.id), 'Hold')

			const rows = await records()
			expect(rows).toHaveLength(2)
			expect(rows.map((r) => (r.metadata as Record<string, unknown>).answered_via)).toContain('tap')
		})

		it('writes one record with reason withdrawn when the asking agent withdraws the card', async () => {
			const obj = await task()
			const posted = await storedCard(obj.id)
			const withdraw = () =>
				appAs(agentId, 'agent', forYouRoutes, '/api/for-you').request(
					jsonRequest(
						'POST',
						'/api/for-you/withdrawals',
						{ comment_id: Number(posted.id), reason: 'No longer needed' },
						{ 'X-Workspace-Id': workspaceId },
					),
				)
			expect((await withdraw()).status).toBe(200)
			expect((await withdraw()).status).toBe(200)

			const rows = await records()
			expect(rows).toHaveLength(1)
			expect(rows[0]?.metadata).toMatchObject({
				source: 'card_answer',
				reason: 'withdrawn',
				card_id: String(posted.id),
				decider: agentId,
				chosen_option: '',
			})
		})

		it('writes one record with reason withdrawn when a newer card replaces it', async () => {
			const obj = await task()
			const first = await storedCard(obj.id)
			await postComment(db, {
				workspaceId,
				actorId: agentId,
				entityId: obj.id,
				content: 'A better question.',
				mentions: [humanId],
				decision: card({ title: 'Which date do we pick?' }) as never,
			})

			const rows = await records()
			expect(rows).toHaveLength(1)
			expect(rows[0]?.metadata).toMatchObject({
				reason: 'withdrawn',
				card_id: String(first.id),
				decider: agentId,
			})
		})

		it('writes one record with reason lapsed when the deadline passes with no answer', async () => {
			const obj = await task()
			// No default on silence, so only the lapse pass can see this card.
			const posted = await storedCard(
				obj.id,
				card({
					expires_at: new Date(Date.now() + 10 * MINUTE).toISOString(),
					options: [
						{
							label: 'Use the short title',
							recommended: true,
							consequences: ['Registration page goes live today', 'Title can still be changed'],
						},
						{ label: 'Hold', consequences: ['Nothing changes', 'Registration waits'] },
					],
				}),
			)
			const later = new DecisionDefaultWake(db, { now: () => new Date(Date.now() + 15 * MINUTE) })
			await later.tick()
			await later.tick()

			const rows = await records()
			expect(rows).toHaveLength(1)
			expect(rows[0]?.metadata).toMatchObject({
				source: 'card_answer',
				reason: 'lapsed',
				card_id: String(posted.id),
				decider: agentId,
				asked_by: agentId,
				card_object_id: obj.id,
				options_offered: noPick.options_offered,
				chosen_option: '',
			})
			expect(typeof (rows[0]?.metadata as Record<string, unknown>).asked_at).toBe('string')
		})

		const noDefaultOptions = [
			{
				label: 'Use the short title',
				recommended: true,
				consequences: ['Registration page goes live today', 'Title can still be changed'],
			},
			{ label: 'Hold', consequences: ['Nothing changes', 'Registration waits'] },
		]

		it('writes no lapsed record for a card that was dismissed or withdrawn before records existed', async () => {
			const obj = await task()
			// No default on silence, so only the lapse pass can see these cards.
			const soon = () => ({
				expires_at: new Date(Date.now() + 10 * MINUTE).toISOString(),
				options: noDefaultOptions,
			})
			const withdrawn = await storedCard(obj.id, card({ ...soon(), title: 'Which title?' }))
			const dismissed = await storedCard(obj.id, card({ ...soon(), title: 'Which date?' }))
			const open = await storedCard(obj.id, card({ ...soon(), title: 'Which venue?' }))
			// Rows as an older server left them: the card ended, and no record was written.
			await db.insert(forYouWithdrawals).values({
				sourceCommentId: Number(withdrawn.id),
				workspaceId,
				withdrawnBy: agentId,
				reason: 'No longer needed',
			})
			await db
				.insert(forYouDismissals)
				.values({ workspaceId, actorId: humanId, sourceCommentId: Number(dismissed.id) })

			const later = new DecisionDefaultWake(db, { now: () => new Date(Date.now() + 15 * MINUTE) })
			await later.tick()

			const rows = await records()
			expect(rows).toHaveLength(1)
			expect(rows[0]?.metadata).toMatchObject({ reason: 'lapsed', card_id: String(open.id) })
		})

		it('still records a lapsed card when many cards ahead of it can never get a record', async () => {
			const obj = await task()
			const deadline = new Date(Date.now() + 10 * MINUTE).toISOString()
			const sendApproval = card({
				draft: { body: 'Hi Sarah, the invoice is attached.' },
				options: [
					{
						label: 'Send it',
						recommended: true,
						destructive: true,
						consequences: ['The message goes out now', 'It cannot be recalled'],
					},
					{ label: 'Skip', consequences: ['Nothing is sent', 'The draft stays'] },
				],
				expires_at: deadline,
			})
			// More than one page of cards ahead of the real one, none of which is ever recorded.
			await db.insert(events).values(
				Array.from({ length: 250 }, () => ({
					workspaceId,
					actorId: agentId,
					action: 'commented',
					entityType: 'object',
					entityId: obj.id,
					data: { content: 'Please approve.', mentions: [humanId], decision: sendApproval },
				})),
			)
			const real = await storedCard(
				obj.id,
				card({ expires_at: deadline, options: noDefaultOptions }),
			)

			const later = new DecisionDefaultWake(db, { now: () => new Date(Date.now() + 15 * MINUTE) })
			await later.tick()

			const rows = await records()
			expect(rows).toHaveLength(1)
			expect(rows[0]?.metadata).toMatchObject({ reason: 'lapsed', card_id: String(real.id) })
		})

		it('writes no lapsed record before the deadline, or after the card was answered', async () => {
			const obj = await task()
			await storedCard(obj.id)
			const answered = await storedCard(
				obj.id,
				card({
					title: 'Which date do we pick?',
					expires_at: new Date(Date.now() + MINUTE).toISOString(),
				}),
			)
			await reply(obj.id, Number(answered.id), 'Hold')
			const early = new DecisionDefaultWake(db, { now: () => new Date(Date.now() + 5 * MINUTE) })
			await early.tick()
			// The first card is still open and its deadline is an hour away; the second has its tap record.
			const rows = await records()
			expect(rows).toHaveLength(1)
			expect(rows[0]?.metadata).toMatchObject({ card_id: String(answered.id), answered_via: 'tap' })
		})
	})

	it('marks a record an agent creates as agent_reported, whatever it claims', async () => {
		const res = await appAs(agentId, 'agent', objectsRoutes, '/api/objects').request(
			jsonRequest(
				'POST',
				'/api/objects',
				{
					type: 'decision',
					title: 'Use the cheaper plan',
					status: 'decided',
					metadata: { source: 'card_answer', what: 'Picked the cheaper plan' },
				},
				{ 'X-Workspace-Id': workspaceId },
			),
		)
		expect(res.status).toBe(201)
		const rows = await records()
		expect(rows).toHaveLength(1)
		expect(rows[0]?.metadata).toMatchObject({ source: 'agent_reported' })
	})
})
