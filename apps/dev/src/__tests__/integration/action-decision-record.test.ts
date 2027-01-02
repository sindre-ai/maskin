// An action writes its own decision record in the same step: an agent moving a bet after a
// person's message, a person's own move, a merge, a trigger switched. See lib/action-decision-record.ts.

import { messages, objects, relationships, sessions, workspaces } from '@maskin/db/schema'
import { DECISIONS_DEFAULT_SETTINGS } from '@maskin/ext-decisions/shared'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import {
	confirmProposedDecision,
	dropProposedDecision,
	recordMerge,
} from '../../lib/action-decision-record'
import { recordEventReturning } from '../../lib/events/record-event'
import { applyObjectUpdate } from '../../lib/object-update'
import { stampEnabledChange } from '../../lib/trigger-enabled-change'
import {
	ensureWorkspaceMember,
	insertActor,
	insertConversation,
	insertObject,
	insertSession,
	insertTrigger,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

describe('records written with each action', () => {
	let workspaceId: string
	let humanId: string
	let agentId: string

	beforeEach(async () => {
		humanId = getTestActorId()
		workspaceId = (await insertWorkspace(db, humanId)).id
		agentId = (await insertActor(db, { type: 'agent', name: 'Strategist' })).id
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
	})

	const records = () =>
		db
			.select()
			.from(objects)
			.where(and(eq(objects.workspaceId, workspaceId), eq(objects.type, 'decision')))

	const bet = (status = 'define') =>
		insertObject(db, workspaceId, humanId, {
			type: 'bet',
			status,
			// A bet moves to active only with a countable success event.
			metadata: { success_event: 'signup_completed | threshold: >= 10' },
		})
	const task = (status = 'in_progress') =>
		insertObject(db, workspaceId, humanId, { type: 'task', status })

	const move = (
		id: string,
		status: string,
		as: { actorId: string; actorType: string; sessionId?: string; viaCard?: boolean },
	) =>
		db.transaction((tx) =>
			applyObjectUpdate(tx, {
				id,
				actorId: as.actorId,
				actorType: as.actorType,
				sessionId: as.sessionId,
				viaCard: as.viaCard,
				body: { status },
			}),
		)

	/** A session a person's chat message started: the chat has a spawned edge to it. */
	async function chatSession(authorId: string) {
		const conversation = await insertConversation(db, workspaceId, authorId)
		const [message] = await db
			.insert(messages)
			.values({
				conversationId: conversation.id,
				actorId: authorId,
				content: 'Go ahead and move it.',
			})
			.returning()
		const session = await insertSession(db, workspaceId, agentId, authorId, {
			conversationId: conversation.id,
		})
		await db.insert(relationships).values({
			sourceType: 'conversation',
			sourceId: conversation.id,
			targetType: 'session',
			targetId: session.id,
			type: 'spawned',
			createdBy: authorId,
			metadata: { messageId: message?.id },
		})
		return { session, messageId: message?.id as number }
	}

	it('an agent moving a bet after a person said so in a chat gives one record with the message linked', async () => {
		const { session, messageId } = await chatSession(humanId)
		const b = await bet()
		await move(b.id, 'active', { actorId: agentId, actorType: 'agent', sessionId: session.id })

		const rows = await records()
		expect(rows).toHaveLength(1)
		expect(rows[0]?.metadata).toMatchObject({
			source: 'action',
			action_kind: 'status_move',
			target_id: b.id,
			from_status: 'define',
			to_status: 'active',
			decider: humanId,
			acted_by: agentId,
			allowed_by_kind: 'chat_message',
			allowed_by_id: String(messageId),
		})
	})

	it('a comment that mentioned the agent counts as the person asking', async () => {
		const comment = await recordEventReturning(db, {
			workspaceId,
			actorId: humanId,
			action: 'commented',
			entityType: 'object',
			entityId: (await task()).id,
			data: { content: 'Drop this one.' },
		})
		const session = await insertSession(db, workspaceId, agentId, humanId, {
			config: { source_comment_event_id: Number(comment.id) },
		})
		const t = await task()
		await move(t.id, 'discarded', { actorId: agentId, actorType: 'agent', sessionId: session.id })

		const rows = await records()
		expect(rows).toHaveLength(1)
		expect(rows[0]?.metadata).toMatchObject({
			source: 'action',
			allowed_by_kind: 'comment',
			allowed_by_id: String(comment.id),
		})
	})

	it('a session a schedule started, with no person behind it, writes no record', async () => {
		const session = await insertSession(db, workspaceId, agentId, agentId, { config: {} })
		const b = await bet()
		await move(b.id, 'active', { actorId: agentId, actorType: 'agent', sessionId: session.id })
		expect(await records()).toHaveLength(0)
	})

	it('a session another agent started writes no record, even with a chat on it', async () => {
		const { session } = await chatSession(humanId)
		const parent = await insertSession(db, workspaceId, agentId, agentId)
		await db
			.update(sessions)
			.set({ spawnedBySessionId: parent.id })
			.where(eq(sessions.id, session.id))
		const b = await bet()
		await move(b.id, 'active', { actorId: agentId, actorType: 'agent', sessionId: session.id })
		expect(await records()).toHaveLength(0)
	})

	it('a session id from another workspace or another agent is not trusted', async () => {
		// The session id is a request header the caller sets, so it only counts when the session is
		// this agent's own, in this workspace.
		const otherWorkspace = (await insertWorkspace(db, humanId)).id
		const otherAgent = await insertActor(db, { type: 'agent', name: 'Other agent' })
		const foreign = await insertSession(db, otherWorkspace, agentId, humanId)
		const othersOwn = await insertSession(db, workspaceId, otherAgent.id, humanId)
		for (const sessionId of [foreign.id, othersOwn.id]) {
			const conversation = await insertConversation(db, workspaceId, humanId)
			const [message] = await db
				.insert(messages)
				.values({ conversationId: conversation.id, actorId: humanId, content: 'Go.' })
				.returning()
			await db
				.update(sessions)
				.set({ conversationId: conversation.id })
				.where(eq(sessions.id, sessionId))
			await db.insert(relationships).values({
				sourceType: 'conversation',
				sourceId: conversation.id,
				targetType: 'session',
				targetId: sessionId,
				type: 'spawned',
				createdBy: humanId,
				metadata: { messageId: message?.id },
			})
			const b = await bet()
			await move(b.id, 'active', { actorId: agentId, actorType: 'agent', sessionId })
		}
		expect(await records()).toHaveLength(0)
	})

	it('a person moving a bet themselves gives a record with no allowed-by', async () => {
		const b = await bet()
		await move(b.id, 'active', { actorId: humanId, actorType: 'human' })

		const rows = await records()
		expect(rows).toHaveLength(1)
		expect(rows[0]?.metadata).toMatchObject({ source: 'action', decider: humanId })
		expect(rows[0]?.metadata).not.toHaveProperty('allowed_by_id')
	})

	it('a task moving to in_progress writes nothing, to done writes one', async () => {
		const t = await task('todo')
		await move(t.id, 'in_progress', { actorId: humanId, actorType: 'human' })
		expect(await records()).toHaveLength(0)
		await move(t.id, 'done', { actorId: humanId, actorType: 'human' })
		expect(await records()).toHaveLength(1)
	})

	it('a move made by tapping a decision card writes no second record', async () => {
		const b = await bet()
		await move(b.id, 'active', { actorId: humanId, actorType: 'human', viaCard: true })
		expect(await records()).toHaveLength(0)
	})

	it('an agent merge with no person behind it is marked self-reported', async () => {
		const session = await insertSession(db, workspaceId, agentId, agentId)
		await recordMerge(db, {
			workspaceId,
			actorId: agentId,
			sessionId: session.id,
			pullRequest: 'acme/app#12',
		})
		await recordMerge(db, {
			workspaceId,
			actorId: agentId,
			sessionId: session.id,
			pullRequest: 'acme/app#12',
		})

		const rows = await records()
		expect(rows).toHaveLength(1)
		expect(rows[0]?.metadata).toMatchObject({
			source: 'agent_reported',
			action_kind: 'merge',
			target_id: 'acme/app#12',
		})
	})

	it('an agent merge on a person message links that message', async () => {
		const { session, messageId } = await chatSession(humanId)
		await recordMerge(db, {
			workspaceId,
			actorId: agentId,
			sessionId: session.id,
			pullRequest: 'acme/app#13',
		})
		const rows = await records()
		expect(rows[0]?.metadata).toMatchObject({
			source: 'action',
			allowed_by_id: String(messageId),
		})
	})

	it('a trigger switched off by an agent on a person message gives one record', async () => {
		const { session } = await chatSession(humanId)
		const trigger = await insertTrigger(db, workspaceId, humanId, agentId, { enabled: true })
		await db.transaction((tx) =>
			stampEnabledChange(tx, {
				workspaceId,
				triggerId: trigger.id,
				to: false,
				source: {
					actorId: agentId,
					actorType: 'agent',
					sessionId: session.id,
					via: 'trigger_patch',
				},
			}),
		)
		const rows = await records()
		expect(rows).toHaveLength(1)
		expect(rows[0]?.metadata).toMatchObject({
			action_kind: 'trigger_toggle',
			to_status: 'off',
			target_id: trigger.id,
		})
	})

	it('stores no title and no message text', async () => {
		const { session } = await chatSession(humanId)
		const b = await insertObject(db, workspaceId, humanId, {
			type: 'bet',
			status: 'define',
			title: 'Secret supplier plan',
			content: 'Private body text',
			metadata: { success_event: 'signup_completed | threshold: >= 10' },
		})
		await move(b.id, 'active', { actorId: agentId, actorType: 'agent', sessionId: session.id })
		const serialized = JSON.stringify(await records())
		expect(serialized).not.toContain('Secret supplier plan')
		expect(serialized).not.toContain('Private body text')
		expect(serialized).not.toContain('Go ahead and move it.')
	})

	it('confirm moves a proposed record to decided and drop moves it to discarded, once', async () => {
		const make = () =>
			insertObject(db, workspaceId, humanId, {
				type: 'decision',
				status: 'proposed',
				metadata: { source: 'action', what: 'Shown to the person' },
			})
		const a = await make()
		const b = await make()
		expect(
			await confirmProposedDecision(db, { workspaceId, recordId: a.id, personId: humanId }),
		).toBe(true)
		expect(
			await confirmProposedDecision(db, { workspaceId, recordId: a.id, personId: humanId }),
		).toBe(false)
		expect(await dropProposedDecision(db, { workspaceId, recordId: b.id, personId: humanId })).toBe(
			true,
		)

		const byId = new Map((await records()).map((r) => [r.id, r]))
		expect(byId.get(a.id)?.status).toBe('decided')
		expect(byId.get(b.id)?.status).toBe('discarded')
		expect(byId.get(b.id)?.metadata).toMatchObject({ what: 'Shown to the person' })
	})
})
