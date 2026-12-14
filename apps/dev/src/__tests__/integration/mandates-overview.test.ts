import { randomUUID } from 'node:crypto'
import { events, agentGrants, checkEvalCases, integrations, mandates } from '@maskin/db/schema'
import { GATE_DECISION_ACTION } from '@maskin/shared'
import { count, eq } from 'drizzle-orm'
import { buildMandatesOverview, listStandingRuleOffers } from '../../lib/mandates/overview'
import { previewRowEdit } from '../../lib/mandates/replay'
import { setMandateRow } from '../../lib/mandates/rows'
import type { ActionDescription } from '../../lib/mandates/types'
import { ensureWorkspaceMember, insertActor, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

async function setupWithAgent(access: 'draft' | 'read_write') {
	const ownerId = getTestActorId()
	const ws = await insertWorkspace(db, ownerId)
	const agent = await insertActor(db, { type: 'agent' })
	await ensureWorkspaceMember(db, ws.id, agent.id)
	const [integration] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider: 'gmail',
			status: 'active',
			credentials: 'x',
			defaultAgentAccess: 'read',
			createdBy: ownerId,
		})
		.returning()
	if (!integration) throw new Error('integration was not inserted')
	await db.insert(agentGrants).values({
		workspaceId: ws.id,
		integrationId: integration.id,
		actorId: agent.id,
		access,
		createdBy: ownerId,
	})
	return { ownerId, ws, agent, integration }
}

const sendDescription = (agentId: string): ActionDescription => ({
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

/** One stored gate decision, in the shape the reader and the replay both read. */
async function seedDecision(
	workspaceId: string,
	description: ActionDescription,
	outcome: 'ask' | 'check',
) {
	const entityId = randomUUID()
	await db.insert(events).values({
		workspaceId,
		actorId: description.agentId,
		action: GATE_DECISION_ACTION,
		entityType: 'object',
		entityId,
		data: {
			description,
			inputs: {
				rowId: null,
				level: 'draft',
				floorId: null,
				ownWork: false,
				initiator: description.initiator,
			},
			outcome,
			cause: { source: 'level', level: 'draft' },
			policy: { rowId: null, rule: 'level', tier: null },
			wording: { text: 'Asked a person.' },
		} as never,
	})
	return entityId
}

async function seedCase(
	workspaceId: string,
	objectId: string,
	verdict: { person: 'as_is' | 'edited' | 'rejected'; checker: 'pass' | 'fail' | null },
	createdAt = new Date(),
) {
	await db.insert(checkEvalCases).values({
		workspaceId,
		kind: 'email',
		objectId,
		source: 'ask_card',
		personVerdict: verdict.person,
		checkerVerdict: verdict.checker,
		createdAt,
	})
}

/** Ten clean answers in a row, with the stored decision each case belongs to. */
async function seedClean(workspaceId: string, agentId: string, countOf: number, startAt: Date) {
	for (let i = 0; i < countOf; i += 1) {
		const objectId = await seedDecision(workspaceId, sendDescription(agentId), 'ask')
		await seedCase(
			workspaceId,
			objectId,
			{ person: 'as_is', checker: 'pass' },
			new Date(startAt.getTime() + i * 1000),
		)
	}
}

describe('standing-rule offers', () => {
	it('offers a rule after ten clean answers the checker agreed with', async () => {
		const { ws, agent } = await setupWithAgent('draft')
		await seedClean(ws.id, agent.id, 10, new Date(Date.now() - 60_000))

		const offers = await listStandingRuleOffers(db, ws.id)
		expect(offers).toHaveLength(1)
		expect(offers[0]).toMatchObject({
			agentId: agent.id,
			kind: 'email',
			audience: 'existing_thread',
			clean: 10,
			tier: 'check_then_do',
		})
	})

	it('offers nothing at nine clean answers', async () => {
		const { ws, agent } = await setupWithAgent('draft')
		await seedClean(ws.id, agent.id, 9, new Date(Date.now() - 60_000))

		expect(await listStandingRuleOffers(db, ws.id)).toEqual([])
	})

	it('offers nothing after a fail, even with ten clean answers before it', async () => {
		const { ws, agent } = await setupWithAgent('draft')
		const now = new Date()
		await seedClean(ws.id, agent.id, 10, new Date(now.getTime() - 60_000))
		const failed = await seedDecision(ws.id, sendDescription(agent.id), 'ask')
		await seedCase(ws.id, failed, { person: 'edited', checker: 'fail' }, now)

		expect(await listStandingRuleOffers(db, ws.id)).toEqual([])
	})
})

describe('previewRowEdit', () => {
	it('replays the last decisions of the kind against the edited row, and writes nothing', async () => {
		const { ws, agent } = await setupWithAgent('draft')
		await seedDecision(ws.id, sendDescription(agent.id), 'ask')

		const preview = await previewRowEdit(db, {
			workspaceId: ws.id,
			row: {
				agentId: agent.id,
				kind: 'email',
				audience: null,
				initiator: null,
				tier: 'check_then_do',
			},
		})

		expect(preview.examined).toBe(1)
		expect(preview.changed).toBe(1)
		expect(preview.summary).toContain('1 of the last 1')
		expect(preview.examples[0]).toMatchObject({ thenOutcome: 'ask', nowOutcome: 'check' })

		const [rows] = await db
			.select({ n: count() })
			.from(mandates)
			.where(eq(mandates.workspaceId, ws.id))
		expect(rows?.n).toBe(0)
		const [decisionRows] = await db
			.select({ n: count() })
			.from(events)
			.where(eq(events.workspaceId, ws.id))
		expect(decisionRows?.n).toBe(1)
	})

	it('skips a decision whose inputs were not recorded, and says so', async () => {
		const { ws } = await setupWithAgent('draft')
		await db.insert(events).values({
			workspaceId: ws.id,
			actorId: getTestActorId(),
			action: GATE_DECISION_ACTION,
			entityType: 'object',
			entityId: randomUUID(),
			data: { description: { kind: 'email' } } as never,
		})

		const preview = await previewRowEdit(db, {
			workspaceId: ws.id,
			row: { agentId: null, kind: 'email', audience: null, initiator: null, tier: 'ask' },
		})

		expect(preview.examined).toBe(0)
		expect(preview.changed).toBe(0)
		expect(preview.summary).toContain('No recent decisions')
	})
})

describe('the checker stats', () => {
	it('counts agreement, false passes, false blocks and unknown per kind', async () => {
		const ownerId = getTestActorId()
		const ws = await insertWorkspace(db, ownerId)
		await seedCase(ws.id, randomUUID(), { person: 'as_is', checker: 'pass' })
		await seedCase(ws.id, randomUUID(), { person: 'as_is', checker: 'pass' })
		await seedCase(ws.id, randomUUID(), { person: 'as_is', checker: 'pass' })
		await seedCase(ws.id, randomUUID(), { person: 'edited', checker: 'fail' })
		await seedCase(ws.id, randomUUID(), { person: 'edited', checker: 'pass' })
		await seedCase(ws.id, randomUUID(), { person: 'as_is', checker: 'fail' })
		await seedCase(ws.id, randomUUID(), { person: 'as_is', checker: null })

		const overview = await buildMandatesOverview(db, ws.id, ownerId)
		const stat = overview.checker.find((s) => s.kind === 'email')
		expect(stat).toMatchObject({
			cases: 7,
			agreement: 4,
			falsePasses: 1,
			falseBlocks: 1,
			unknown: 1,
		})
	})
})

describe('the ladder and scoped rows', () => {
	it('does not change the group rung for a row scoped to one audience', async () => {
		const { ownerId, ws, agent } = await setupWithAgent('read_write')
		await setMandateRow(db, {
			workspaceId: ws.id,
			actorId: ownerId,
			agentId: agent.id,
			kind: 'email',
			audience: 'warm_contact',
			initiator: null,
			tier: 'ask',
		})

		const scopedOnly = await buildMandatesOverview(db, ws.id, ownerId)
		const cell = (overview: typeof scopedOnly) =>
			overview.ladder
				.find((i) => i.provider === 'gmail')
				?.groups.find((g) => g.key === 'send')
				?.cells.find((c) => c.agentId === agent.id)
		expect(cell(scopedOnly)).toMatchObject({ rung: 'do', cause: 'level' })

		await setMandateRow(db, {
			workspaceId: ws.id,
			actorId: ownerId,
			agentId: agent.id,
			kind: 'email',
			audience: null,
			initiator: null,
			tier: 'ask',
		})

		const withWholeGroupRow = await buildMandatesOverview(db, ws.id, ownerId)
		expect(cell(withWholeGroupRow)).toMatchObject({ rung: 'ask', cause: 'row' })
	})
})
