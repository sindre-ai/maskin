import { randomUUID } from 'node:crypto'
import { objects, relationships } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { isBareQuestion } from '../../lib/analytics/agent-onboarding-events'
import {
	AGENT_CHECKLIST_ITEMS,
	provisionAgentChecklist,
	startAgentChecklistSession,
} from '../../services/agent-onboarding-checklist'
import { insertActor, insertConversation, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

describe('provisionAgentChecklist', () => {
	it('creates one parent and six children for the agent, and not twice', async () => {
		const humanId = getTestActorId()
		const ws = await insertWorkspace(db, humanId)
		const agent = await insertActor(db, { type: 'agent' })
		const chat = await insertConversation(db, ws.id, humanId)
		const args = {
			db,
			workspaceId: ws.id,
			createdBy: humanId,
			agentId: agent.id,
			conversationId: chat.id,
		}

		const first = await provisionAgentChecklist(args)
		expect(first.created).toBe(1 + AGENT_CHECKLIST_ITEMS.length)
		expect(AGENT_CHECKLIST_ITEMS).toHaveLength(6)

		const tasks = await db
			.select()
			.from(objects)
			.where(and(eq(objects.workspaceId, ws.id), eq(objects.type, 'task')))
		expect(tasks).toHaveLength(7)
		for (const t of tasks) {
			expect(t.driver).toBe(agent.id)
			expect(t.status).toBe('todo')
			expect((t.metadata as { source?: string }).source).toBe('other')
		}
		const edges = await db
			.select()
			.from(relationships)
			.where(
				and(
					eq(relationships.sourceId, first.parentTaskId as string),
					eq(relationships.type, 'breaks_into'),
				),
			)
		expect(edges).toHaveLength(6)

		const second = await provisionAgentChecklist(args)
		expect(second).toEqual({ created: 0, parentTaskId: null })
		const after = await db
			.select({ id: objects.id })
			.from(objects)
			.where(and(eq(objects.workspaceId, ws.id), eq(objects.type, 'task')))
		expect(after).toHaveLength(7)
	})
})

describe('startAgentChecklistSession', () => {
	const input = {
		workspaceId: randomUUID(),
		humanId: randomUUID(),
		agentId: randomUUID(),
		parentTaskId: randomUUID(),
	}

	it('starts the agent once, keyed by the agent id', async () => {
		const start = vi.fn(async () => ({ sessionId: 's1' }))
		await expect(startAgentChecklistSession(input, { start: start as never })).resolves.toBe(true)
		expect(start).toHaveBeenCalledWith(
			expect.objectContaining({
				actorId: input.agentId,
				config: { idempotencyKey: `agent-checklist-start:${input.agentId}` },
				initiatedFromObjectId: input.parentTaskId,
			}),
		)
	})

	it('returns false and does not throw when the start fails', async () => {
		const start = vi.fn(async () => {
			throw new Error('no model')
		})
		await expect(startAgentChecklistSession(input, { start: start as never })).resolves.toBe(false)
	})
})

describe('isBareQuestion', () => {
	it('flags a lone question', () => {
		expect(isBareQuestion('How can I help?')).toBe(true)
		expect(isBareQuestion('  What would you like me to do today? ')).toBe(true)
	})

	it('does not flag a proposed task, with or without a question after it', () => {
		expect(isBareQuestion('I will draft the weekly report. Want it on Mondays?')).toBe(false)
		expect(isBareQuestion('Here are three tasks:\n1. A\n2. B\nWhich first?')).toBe(false)
		expect(isBareQuestion('I filed three pages.')).toBe(false)
	})
})
