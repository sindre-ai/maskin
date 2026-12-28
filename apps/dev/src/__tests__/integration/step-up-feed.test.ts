import { capabilityGrants, checkEvalCases, integrations } from '@maskin/db/schema'
import { describe, expect, it } from 'vitest'
import { decideAction } from '../../lib/mandates/decide'
import { buildGrantsPage } from '../../lib/mandates/grants-page'
import { recordGateDecision } from '../../lib/mandates/record'
import { toolRowKind } from '../../lib/mandates/tool-call'
import type { ActionDescription } from '../../lib/mandates/types'
import {
	ensureWorkspaceMember,
	insertActor,
	insertAgentGrant,
	insertObject,
	insertSession,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * The access page's step-up card, fed by the real loader against real Postgres: seeded answers a
 * person saw produce a card on the page, and a grant with no rows produces none. A grant on the
 * page and its rows meet through the tool key (tool:<provider>).
 */

const PROVIDER = 'linkedin-unipile'

async function setup() {
	const ownerId = getTestActorId()
	const ws = await insertWorkspace(db, ownerId)
	const agent = await insertActor(db, { type: 'agent' })
	await ensureWorkspaceMember(db, ws.id, agent.id)
	const [integration] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider: PROVIDER,
			status: 'active',
			credentials: 'x',
			defaultAgentAccess: 'read',
			createdBy: ownerId,
		})
		.returning()
	if (!integration) throw new Error('integration was not inserted')
	await insertAgentGrant(db, {
		workspaceId: ws.id,
		integrationId: integration.id,
		actorId: agent.id,
		access: 'read_write',
		createdBy: ownerId,
	})
	// The grant sits on Do and tell, the one rung a tool can step up from today.
	await db.insert(capabilityGrants).values({
		workspaceId: ws.id,
		agentId: agent.id,
		capability: toolRowKind(PROVIDER),
		rung: 'do_and_tell',
		source: 'person',
	})
	return { ownerId, ws, agent, integration }
}

/** One gated tool action a person answered on a card, as the record holds it. */
async function answeredAction(
	ws: { id: string },
	agentId: string,
	ownerId: string,
	sessionId: string,
	verdict: 'as_is' | 'edited',
) {
	const draft = await insertObject(db, ws.id, ownerId)
	const description: ActionDescription = {
		agentId,
		kind: toolRowKind(PROVIDER),
		write: true,
		audience: 'internal',
		initiator: 'person',
		ownWork: false,
		floor: null,
		viaDraft: false,
		approvalPath: true,
	}
	await recordGateDecision(db, {
		workspaceId: ws.id,
		agentId,
		sessionId,
		description,
		decision: decideAction(description, [], 'full'),
		kindLabel: toolRowKind(PROVIDER),
		objectId: draft.id,
	})
	await db.insert(checkEvalCases).values({
		workspaceId: ws.id,
		kind: toolRowKind(PROVIDER),
		objectId: draft.id,
		source: 'ask_card',
		personVerdict: verdict,
		answeredBy: ownerId,
	})
}

async function seedAnswers(
	ws: { id: string },
	agentId: string,
	ownerId: string,
	count: number,
	verdict: 'as_is' | 'edited' = 'as_is',
) {
	const session = await insertSession(db, ws.id, agentId, ownerId, { modelName: 'model-a' })
	for (let i = 0; i < count; i += 10) {
		await Promise.all(
			Array.from({ length: Math.min(10, count - i) }, () =>
				answeredAction(ws, agentId, ownerId, session.id, verdict),
			),
		)
	}
}

describe('the access page step-up card, fed by the real loader', () => {
	it('shows no card when the grant has no rows', async () => {
		const { ownerId, ws, agent } = await setup()
		const page = await buildGrantsPage(db, ws.id, ownerId)
		expect(page.grants.map((g) => [g.agent, g.rung])).toEqual([[agent.id, 'tell']])
		expect(page.stepUps).toEqual([])
	})

	it('shows a card from 100 answers a person saw, on the same grant the page lists', async () => {
		const { ownerId, ws, agent, integration } = await setup()
		await seedAnswers(ws, agent.id, ownerId, 100)
		const page = await buildGrantsPage(db, ws.id, ownerId)
		expect(page.stepUps).toEqual([
			{
				agent: agent.id,
				thing: integration.id,
				to: 'do',
				clean: 100,
				checkerAgreed: null,
				boundPercent: 3,
			},
		])
	})

	it('shows no card one answer short, and none after a corrected answer', async () => {
		const short = await setup()
		await seedAnswers(short.ws, short.agent.id, short.ownerId, 99)
		expect((await buildGrantsPage(db, short.ws.id, short.ownerId)).stepUps).toEqual([])

		const fixed = await setup()
		await seedAnswers(fixed.ws, fixed.agent.id, fixed.ownerId, 100)
		await seedAnswers(fixed.ws, fixed.agent.id, fixed.ownerId, 1, 'edited')
		expect((await buildGrantsPage(db, fixed.ws.id, fixed.ownerId)).stepUps).toEqual([])
	})
})
