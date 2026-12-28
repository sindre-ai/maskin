import { loadStepUpEvidence, stepUpOffer } from '@mandat/api'
import { capabilityGrants, checkEvalCases } from '@maskin/db/schema'
import { GRANT_MARKED_WRONG_ACTION } from '@maskin/shared'
import { describe, expect, it } from 'vitest'
import { recordEvent } from '../../lib/events/record-event'
import { decideAction } from '../../lib/mandates/decide'
import { recordGateDecision, recordGateFollowUp } from '../../lib/mandates/record'
import type { ActionDescription } from '../../lib/mandates/types'
import {
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertSession,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

async function setup() {
	const ownerId = getTestActorId()
	const ws = await insertWorkspace(db, ownerId)
	const agent = await insertActor(db, { type: 'agent' })
	await ensureWorkspaceMember(db, ws.id, agent.id)
	return { ownerId, ws, agent }
}

const describeSend = (agentId: string): ActionDescription => ({
	agentId,
	kind: 'email',
	write: true,
	audience: 'existing_thread',
	initiator: 'person',
	ownWork: false,
	floor: null,
	viaDraft: true,
	approvalPath: true,
})

/** One gated action on a fresh draft, as the gate records it. */
async function decideOnDraft(
	ws: { id: string },
	agentId: string,
	ownerId: string,
	modelName = 'model-a',
) {
	const draft = await insertObject(db, ws.id, ownerId)
	const session = await insertSession(db, ws.id, agentId, ownerId, { modelName })
	const description = describeSend(agentId)
	const recorded = await recordGateDecision(db, {
		workspaceId: ws.id,
		agentId,
		sessionId: session.id,
		description,
		decision: decideAction(description, [], 'draft'),
		kindLabel: 'email',
		objectId: draft.id,
	})
	return { draft, eventId: recorded.eventId }
}

const load = (
	ws: { id: string },
	agentId: string,
	objectType: string | null = 'task',
	extra: { toolTagsAddedAt?: Date | null } = {},
) =>
	loadStepUpEvidence(db, {
		workspaceId: ws.id,
		agentId,
		capability: 'email',
		objectType,
		...extra,
	})

describe('loadStepUpEvidence', () => {
	it('returns nothing for a workspace with no decisions, and offers no step up', async () => {
		const { ws, agent } = await setup()
		const { evidence, currentEpoch } = await load(ws, agent.id)
		expect(evidence).toEqual([])
		expect(stepUpOffer({ rung: 'ask', evidence, currentEpoch })).toBeNull()
	})

	it('does not count an Ask nobody answered as seen', async () => {
		const { ownerId, ws, agent } = await setup()
		await decideOnDraft(ws, agent.id, ownerId)
		const { evidence } = await load(ws, agent.id)
		expect(evidence).toHaveLength(1)
		expect(evidence[0]?.seenBy).toBeNull()
	})

	it('counts a card the person answered, with the checker agreeing and the job done', async () => {
		const { ownerId, ws, agent } = await setup()
		const { draft, eventId } = await decideOnDraft(ws, agent.id, ownerId)
		await db.insert(checkEvalCases).values({
			workspaceId: ws.id,
			kind: 'email',
			objectId: draft.id,
			source: 'ask_card',
			personVerdict: 'as_is',
			checkerVerdict: 'pass',
			answeredBy: ownerId,
		})
		await recordGateFollowUp(db, {
			workspaceId: ws.id,
			actorId: ownerId,
			decisionEventId: eventId,
			payload: { kind: 'outcome', outcome: 'sent', done: 'confirmed' },
		})
		const { evidence } = await load(ws, agent.id)
		expect(evidence).toHaveLength(1)
		expect(evidence[0]).toMatchObject({
			seenBy: 'card',
			wrong: false,
			doneLevel: 'confirmed',
			checkerAgreed: true,
		})
	})

	it('reads an edited draft as wrong, and uses the shadow follow-up when the case has no verdict', async () => {
		const { ownerId, ws, agent } = await setup()
		const { draft, eventId } = await decideOnDraft(ws, agent.id, ownerId)
		await db.insert(checkEvalCases).values({
			workspaceId: ws.id,
			kind: 'email',
			objectId: draft.id,
			source: 'ask_card',
			personVerdict: 'edited',
			answeredBy: ownerId,
		})
		await recordGateFollowUp(db, {
			workspaceId: ws.id,
			actorId: ownerId,
			decisionEventId: eventId,
			payload: { kind: 'shadow', verdict: 'block' },
		})
		const { evidence } = await load(ws, agent.id)
		expect(evidence[0]).toMatchObject({ wrong: true, checkerAgreed: true })
	})

	it('holds a use-case grant to its done-when lines, and a grant set by hand to seen and not corrected', async () => {
		const { ownerId, ws, agent } = await setup()
		const { draft } = await decideOnDraft(ws, agent.id, ownerId)
		await db.insert(checkEvalCases).values({
			workspaceId: ws.id,
			kind: 'email',
			objectId: draft.id,
			source: 'ask_card',
			personVerdict: 'as_is',
			answeredBy: ownerId,
		})
		expect((await load(ws, agent.id)).evidence[0]?.doneLevel).toBe('confirmed')

		await db.insert(capabilityGrants).values({
			workspaceId: ws.id,
			agentId: agent.id,
			capability: 'email',
			rung: 'ask',
			source: 'person',
			cause: 'use_case:quote-follow-up',
		})
		expect((await load(ws, agent.id)).evidence[0]?.doneLevel).toBe('unverified')
	})

	it('leaves out another agent and another object type', async () => {
		const { ownerId, ws, agent } = await setup()
		const other = await insertActor(db, { type: 'agent' })
		await ensureWorkspaceMember(db, ws.id, other.id)
		await decideOnDraft(ws, other.id, ownerId)
		await decideOnDraft(ws, agent.id, ownerId)
		expect((await load(ws, agent.id)).evidence).toHaveLength(1)
		expect((await load(ws, agent.id, 'bet')).evidence).toHaveLength(0)
		expect((await load(ws, agent.id, null)).evidence).toHaveLength(1)
	})

	it('starts the count again after a model change, and after a new tool tag', async () => {
		const { ownerId, ws, agent } = await setup()
		const first = await decideOnDraft(ws, agent.id, ownerId, 'model-a')
		const second = await decideOnDraft(ws, agent.id, ownerId, 'model-b')
		for (const d of [first, second]) {
			await db.insert(checkEvalCases).values({
				workspaceId: ws.id,
				kind: 'email',
				objectId: d.draft.id,
				source: 'ask_card',
				personVerdict: 'as_is',
				answeredBy: ownerId,
			})
		}
		const changed = await load(ws, agent.id)
		expect(changed.evidence[0]?.epoch).not.toBe(changed.evidence[1]?.epoch)
		expect(changed.currentEpoch).toBe(changed.evidence[1]?.epoch)

		const tagged = await load(ws, agent.id, 'task', {
			toolTagsAddedAt: new Date(Date.now() + 60_000),
		})
		expect(tagged.evidence.every((e) => e.epoch !== tagged.currentEpoch)).toBe(true)
	})
	it('starts the count again at a Mark wrong tap on the grant, and not for another agent or capability', async () => {
		const { ownerId, ws, agent } = await setup()
		const other = await insertActor(db, { type: 'agent' })
		await ensureWorkspaceMember(db, ws.id, other.id)
		for (const who of [agent.id, other.id]) {
			const d = await decideOnDraft(ws, who, ownerId)
			await db.insert(checkEvalCases).values({
				workspaceId: ws.id,
				kind: 'email',
				objectId: d.draft.id,
				source: 'ask_card',
				personVerdict: 'as_is',
				answeredBy: ownerId,
			})
		}
		const mark = (agentId: string, capability: string) =>
			recordEvent(db, {
				workspaceId: ws.id,
				actorId: ownerId,
				action: GRANT_MARKED_WRONG_ACTION,
				entityType: 'task',
				entityId: ws.id,
				data: { held_send_id: ws.id, agent_id: agentId, capability, from: 'do', to: 'ask' },
			})
		await mark(agent.id, 'slack_message')
		const unaffected = await load(ws, agent.id)
		expect(unaffected.evidence.every((e) => e.epoch === unaffected.currentEpoch)).toBe(true)

		await new Promise((r) => setTimeout(r, 20))
		await mark(agent.id, 'email')
		const restarted = await load(ws, agent.id)
		expect(restarted.evidence).toHaveLength(1)
		expect(restarted.evidence.every((e) => e.epoch !== restarted.currentEpoch)).toBe(true)
		const stillCounting = await load(ws, other.id)
		expect(stillCounting.evidence.every((e) => e.epoch === stillCounting.currentEpoch)).toBe(true)

		// An answer after the tap counts again.
		await new Promise((r) => setTimeout(r, 20))
		const later = await decideOnDraft(ws, agent.id, ownerId)
		await db.insert(checkEvalCases).values({
			workspaceId: ws.id,
			kind: 'email',
			objectId: later.draft.id,
			source: 'ask_card',
			personVerdict: 'as_is',
			answeredBy: ownerId,
		})
		const after = await load(ws, agent.id)
		expect(after.evidence).toHaveLength(2)
		expect(after.evidence[1]?.epoch).toBe(after.currentEpoch)
		expect(after.evidence[0]?.epoch).not.toBe(after.currentEpoch)
	})
})
