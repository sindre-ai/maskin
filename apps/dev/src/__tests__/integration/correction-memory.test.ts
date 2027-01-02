import {
	events,
	agentSkills,
	capabilityGrants,
	objects,
	relationships,
	workspaceSkills,
} from '@maskin/db/schema'
import {
	CORRECTION_SESSION_LINES_MAX,
	GATE_FOLLOW_UP_ACTION,
	LESSON_APPLIED_ACTION,
	LESSON_PROPOSAL_ACTION,
} from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import { vi } from 'vitest'
import { loadCorrectionsBlock, recordOverride } from '../../lib/mandates/corrections'
import { LESSON_OPTION_LABELS } from '../../lib/mandates/corrections'
import { decideAction } from '../../lib/mandates/decide'
import { applyLessonTap, resolveLessonTap } from '../../lib/mandates/lessons'
import { recordGateDecision } from '../../lib/mandates/record'
import type { ActionDescription } from '../../lib/mandates/types'
import { ensureWorkspaceMember, insertActor, insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

async function setup() {
	const personId = getTestActorId()
	const ws = await insertWorkspace(db, personId)
	const agent = await insertActor(db, { type: 'agent' })
	await ensureWorkspaceMember(db, ws.id, agent.id)
	return { personId, ws, agent }
}

function pick<T>(list: readonly T[], i: number): T {
	const item = list[i]
	if (item === undefined) throw new Error(`no item ${i}`)
	return item
}

function describeSend(agentId: string): ActionDescription {
	return {
		agentId,
		kind: 'email',
		write: true,
		audience: 'existing_thread',
		initiator: 'person',
		ownWork: false,
		floor: null,
		viaDraft: true,
		approvalPath: true,
	}
}

/** One draft with a decision record, as a held send leaves it. */
async function decidedDraft(ws: { id: string }, personId: string, agentId: string) {
	const draft = await insertObject(db, ws.id, personId)
	if (!draft) throw new Error('no draft')
	const description = describeSend(agentId)
	const recorded = await recordGateDecision(db, {
		workspaceId: ws.id,
		agentId,
		sessionId: null,
		description,
		decision: decideAction(description, [], 'full'),
		objectId: draft.id,
	})
	return { draft, decisionEventId: recorded.eventId }
}

function override(
	ws: { id: string },
	personId: string,
	agentId: string,
	draft: { id: string; type: string },
	how: 'cancelled' | 'undone' | 'edited' | 'put_back' = 'cancelled',
) {
	return recordOverride(db, {
		workspaceId: ws.id,
		personId,
		agentId,
		objectId: draft.id,
		objectType: draft.type,
		capability: 'email',
		how,
		reason: how === 'edited' ? null : 'wrong',
	})
}

describe('recordOverride', () => {
	it('stores one overridden follow-up with the reason on the existing decision record', async () => {
		const { personId, ws, agent } = await setup()
		const { draft, decisionEventId } = await decidedDraft(ws, personId, agent.id)

		const stored = await override(ws, personId, agent.id, draft)
		expect(stored).not.toBeNull()
		expect(await override(ws, personId, agent.id, draft)).toBeNull()

		const rows = await db
			.select()
			.from(events)
			.where(and(eq(events.workspaceId, ws.id), eq(events.action, GATE_FOLLOW_UP_ACTION)))
		expect(rows).toHaveLength(1)
		expect(rows[0]?.data).toMatchObject({
			kind: 'overridden',
			causeEventId: decisionEventId,
			payload: { outcome: 'overridden', how: 'cancelled', reason: 'wrong', capability: 'email' },
		})
	})

	it('stores nothing when the action left no decision record', async () => {
		const { personId, ws, agent } = await setup()
		const draft = await insertObject(db, ws.id, personId)
		if (!draft) throw new Error('no draft')
		expect(await override(ws, personId, agent.id, draft)).toBeNull()
	})
})

describe('lesson proposal', () => {
	it('makes one card on the third correction, none on the second or fourth, and ignores a put back', async () => {
		const { personId, ws, agent } = await setup()
		const drafts = [] as Awaited<ReturnType<typeof decidedDraft>>[]
		for (let i = 0; i < 4; i++) drafts.push(await decidedDraft(ws, personId, agent.id))

		await override(ws, personId, agent.id, pick(drafts, 0).draft)
		await override(ws, personId, agent.id, pick(drafts, 1).draft)
		// A put back is not a correction of the agent.
		await override(ws, personId, agent.id, pick(drafts, 1).draft, 'put_back')
		const proposals = () =>
			db
				.select()
				.from(events)
				.where(and(eq(events.workspaceId, ws.id), eq(events.action, LESSON_PROPOSAL_ACTION)))
		expect(await proposals()).toHaveLength(0)

		await override(ws, personId, agent.id, pick(drafts, 2).draft, 'undone')
		const [proposal] = await proposals()
		expect(proposal?.data).toMatchObject({
			agentId: agent.id,
			capability: 'email',
			decisionEventIds: expect.arrayContaining([pick(drafts, 0).decisionEventId]),
		})
		const [card] = await db
			.select()
			.from(events)
			.where(and(eq(events.id, (proposal?.data as { cardEventId: number }).cardEventId)))
		expect(card?.data).toMatchObject({ mentions: [personId] })
		expect((card?.data as { decision: { options: unknown[] } }).decision.options).toHaveLength(3)

		await override(ws, personId, agent.id, pick(drafts, 3).draft)
		expect(await proposals()).toHaveLength(1)
	})
})

describe('corrections at session start', () => {
	it('lists at most five lines, only for this agent, with no free text', async () => {
		const { personId, ws, agent } = await setup()
		const other = await insertActor(db, { type: 'agent' })
		await ensureWorkspaceMember(db, ws.id, other.id)
		const mine = await decidedDraft(ws, personId, agent.id)
		await override(ws, personId, agent.id, mine.draft)
		const theirs = await decidedDraft(ws, personId, other.id)
		await override(ws, personId, other.id, theirs.draft)

		const block = await loadCorrectionsBlock(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			grantedCapabilities: new Set(),
		})
		expect(block).toContain('## Recent corrections by a person')
		expect(block.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(1)
		expect(block).toContain('email on')
		expect(CORRECTION_SESSION_LINES_MAX).toBe(5)
	})
})

describe('applyLessonTap', () => {
	async function proposed() {
		const { personId, ws, agent } = await setup()
		const drafts = [] as Awaited<ReturnType<typeof decidedDraft>>[]
		for (let i = 0; i < 3; i++) {
			drafts.push(await decidedDraft(ws, personId, agent.id))
			await override(ws, personId, agent.id, pick(drafts, i).draft)
		}
		const [proposal] = await db
			.select()
			.from(events)
			.where(and(eq(events.workspaceId, ws.id), eq(events.action, LESSON_PROPOSAL_ACTION)))
		const cardEventId = (proposal?.data as { cardEventId: number }).cardEventId
		const tapFor = async (label: string) => {
			const tap = await resolveLessonTap(db, {
				workspaceId: ws.id,
				entityId: proposal?.entityId ?? '',
				parentEventId: cardEventId,
				content: label,
			})
			if (!tap) throw new Error('not a lesson tap')
			return tap
		}
		return { personId, ws, agent, drafts, tapFor }
	}
	const storage = { putWorkspaceSkill: vi.fn(async () => undefined) }

	it('does not read an ordinary reply as a tap', async () => {
		const { ws, tapFor } = await proposed()
		await expect(tapFor('thanks')).rejects.toThrow('not a lesson tap')
		expect(ws.id).toBeTruthy()
	})

	it('adds a line to the lessons skill of the agent, once, with the record ids as cause', async () => {
		const { personId, ws, agent, tapFor } = await proposed()
		const tap = await tapFor(LESSON_OPTION_LABELS.skill)
		const first = await db.transaction((tx) =>
			applyLessonTap(tx, { tap, workspaceId: ws.id, personId, storage }),
		)
		expect(first.applied).toBe(true)
		const second = await db.transaction((tx) =>
			applyLessonTap(tx, { tap, workspaceId: ws.id, personId, storage }),
		)
		expect(second).toEqual({ applied: false, reason: 'already_applied' })

		const [skill] = await db
			.select()
			.from(workspaceSkills)
			.where(eq(workspaceSkills.workspaceId, ws.id))
		expect(skill?.name).toBe(`lessons-${agent.id.slice(0, 8)}`)
		expect(skill?.content).toContain('lesson from records')
		const attached = await db.select().from(agentSkills).where(eq(agentSkills.actorId, agent.id))
		expect(attached).toHaveLength(1)
		expect(storage.putWorkspaceSkill).toHaveBeenCalledTimes(1)
		const applied = await db
			.select()
			.from(events)
			.where(and(eq(events.workspaceId, ws.id), eq(events.action, LESSON_APPLIED_ACTION)))
		expect(applied).toHaveLength(1)
	})

	it('puts a grant for the capability at Ask, with the record ids as its cause', async () => {
		const { personId, ws, agent, tapFor } = await proposed()
		const tap = await tapFor(LESSON_OPTION_LABELS.grant)
		await db.transaction((tx) => applyLessonTap(tx, { tap, workspaceId: ws.id, personId, storage }))
		const [grant] = await db
			.select()
			.from(capabilityGrants)
			.where(and(eq(capabilityGrants.workspaceId, ws.id), eq(capabilityGrants.agentId, agent.id)))
		expect(grant).toMatchObject({ capability: 'email', rung: 'ask', source: 'person' })
		expect(grant?.cause).toContain('lesson from records')
	})

	it('files a draft knowledge page that relates to the corrected object', async () => {
		const { personId, ws, tapFor } = await proposed()
		const tap = await tapFor(LESSON_OPTION_LABELS.knowledge)
		const result = await db.transaction((tx) =>
			applyLessonTap(tx, { tap, workspaceId: ws.id, personId, storage }),
		)
		if (!result.applied) throw new Error('not applied')
		const [page] = await db.select().from(objects).where(eq(objects.id, result.resultId))
		expect(page).toMatchObject({ type: 'knowledge', status: 'draft' })
		const [edge] = await db
			.select()
			.from(relationships)
			.where(eq(relationships.sourceId, result.resultId))
		expect(edge).toMatchObject({ type: 'relates_to', targetId: tap.cause.objectId })
	})
})
