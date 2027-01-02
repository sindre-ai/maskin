import { integrations, mandates, workspaceMembers } from '@maskin/db/schema'
import { lookUpSettlingRule } from '../../lib/ask-settlement'
import { FLAGS, _resetFeatureFlagConfig } from '../../lib/feature-flags'
import { loadDecisionColour } from '../../lib/mandates/decision-colour'
import { decideSendByRules, emailAudienceFacts } from '../../lib/mandates/send-rules'
import {
	insertActor,
	insertAgentGrant,
	insertObject,
	insertRelationship,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

async function insertAgent(workspaceId: string) {
	const agent = await insertActor(db, { type: 'agent' })
	await db.insert(workspaceMembers).values({ workspaceId, actorId: agent.id, role: 'member' })
	return agent
}

const call = (workspaceId: string, agentId: string, over: Record<string, unknown> = {}) => ({
	workspaceId,
	agentId,
	kind: 'email',
	mode: 'always_allow' as const,
	facts: { knownInCrm: true },
	text: 'Hi Mette, here is the agenda for Tuesday.',
	viaDraft: false,
	...over,
})

describe('decideSendByRules', () => {
	it('keeps today for a workspace with no rows', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		const result = await decideSendByRules(db, call(ws.id, agent.id))
		expect(result.decision).toBe('send_now')
		expect(result.gate).toBeNull()
	})

	it('keeps today for a workspace with no rows, even for a first contact', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		const result = await decideSendByRules(db, call(ws.id, agent.id, { facts: {} }))
		expect(result.decision).toBe('send_now')
	})

	it('sends a plain text to a known contact once rows exist, and records the decision', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		await db.insert(mandates).values({
			workspaceId: ws.id,
			kind: 'slack_message',
			tier: 'ask',
			source: 'person',
		})
		const result = await decideSendByRules(db, call(ws.id, agent.id))
		expect(result.decision).toBe('send_now')
		expect(result.gate?.outcome).toBe('allow')
	})

	it('asks for a first contact and names the cause', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		await db.insert(mandates).values({
			workspaceId: ws.id,
			kind: 'slack_message',
			tier: 'ask',
			source: 'person',
		})
		const result = await decideSendByRules(db, call(ws.id, agent.id, { facts: {} }))
		expect(result.decision).toBe('needs_approval')
		expect(result.message).toContain('First contact')
	})

	it('asks when a row for the kind is Ask', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		await db.insert(mandates).values({
			workspaceId: ws.id,
			kind: 'email',
			tier: 'ask',
			source: 'person',
		})
		const result = await decideSendByRules(db, call(ws.id, agent.id))
		expect(result.decision).toBe('needs_approval')
	})
})

describe('emailAudienceFacts', () => {
	it('is internal for workspace members, known for contacts, and empty otherwise', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const member = await insertActor(db, { type: 'human', email: 'Teammate@Example.com' })
		await db
			.insert(workspaceMembers)
			.values({ workspaceId: ws.id, actorId: member.id, role: 'member' })
		await insertObject(db, ws.id, getTestActorId(), {
			type: 'contact',
			status: 'active',
			metadata: { email: 'Mette@Northwind.dk' },
		})
		expect(await emailAudienceFacts(db, ws.id, ['teammate@example.com'])).toEqual({
			internal: true,
		})
		expect(await emailAudienceFacts(db, ws.id, ['mette@northwind.dk'])).toEqual({
			knownInCrm: true,
		})
		expect(await emailAudienceFacts(db, ws.id, ['mette@northwind.dk', 'new@other.com'])).toEqual({})
		expect(await emailAudienceFacts(db, ws.id, [])).toEqual({})
	})
})

describe('lookUpSettlingRule', () => {
	async function setup(
		rowTier: 'ask' | 'do_and_tell' | 'check_then_do' | null,
		content: string,
		to: string,
		sendMode: 'always_allow' | 'ask_first' | 'deny' = 'always_allow',
	) {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		await insertObject(db, ws.id, getTestActorId(), {
			type: 'contact',
			status: 'active',
			metadata: { email: 'mette@northwind.dk' },
		})
		if (rowTier) {
			await db.insert(mandates).values({
				workspaceId: ws.id,
				kind: 'email',
				tier: rowTier,
				source: 'person',
			})
		}
		// The agent's level on Gmail stands in for the send setting: Full is always_allow, Draft is
		// ask_first, Read is deny.
		const [gmail] = await db
			.insert(integrations)
			.values({
				workspaceId: ws.id,
				provider: 'gmail',
				status: 'active',
				credentials: 'x',
				defaultAgentAccess: 'read',
				createdBy: getTestActorId(),
			})
			.returning()
		if (!gmail) throw new Error('integration was not inserted')
		await insertAgentGrant(db, {
			workspaceId: ws.id,
			integrationId: gmail.id,
			actorId: agent.id,
			access: { always_allow: 'read_write', ask_first: 'draft', deny: 'read' }[sendMode] as
				| 'read_write'
				| 'draft'
				| 'read',
		})
		const draft = await insertObject(db, ws.id, getTestActorId(), {
			type: 'task',
			content,
			metadata: { kind: 'email', to, subject: 'Tuesday' },
		})
		return {
			question: {
				workspaceId: ws.id,
				askerId: agent.id,
				objectId: draft.id,
				objectType: 'task',
				decision: { draft: { object_id: draft.id } } as never,
			},
		}
	}

	it('settles a known contact on a Do and tell row', async () => {
		const { question } = await setup('do_and_tell', 'Here is the agenda.', 'mette@northwind.dk')
		expect(await lookUpSettlingRule(db, question)).toMatchObject({ settledBy: 'rule' })
	})

	it('does not settle with no row, an Ask row, a first contact or a price', async () => {
		for (const [tier, content, to] of [
			[null, 'Here is the agenda.', 'mette@northwind.dk'],
			['ask', 'Here is the agenda.', 'mette@northwind.dk'],
			['do_and_tell', 'Here is the agenda.', 'stranger@other.com'],
			['do_and_tell', 'The price is 500 EUR.', 'mette@northwind.dk'],
		] as const) {
			const { question } = await setup(tier, content, to)
			expect(await lookUpSettlingRule(db, question)).toBeNull()
		}
	})

	it('respects the level on Gmail: a Do and tell row does not settle on Ask first or Deny', async () => {
		for (const mode of ['ask_first', 'deny'] as const) {
			const { question } = await setup(
				'do_and_tell',
				'Here is the agenda.',
				'mette@northwind.dk',
				mode,
			)
			expect(await lookUpSettlingRule(db, question)).toBeNull()
		}
	})

	it('settles a Check then do row on Ask first (the standing approval), never on Deny', async () => {
		const asked = await setup(
			'check_then_do',
			'Here is the agenda.',
			'mette@northwind.dk',
			'ask_first',
		)
		expect(await lookUpSettlingRule(db, asked.question)).toMatchObject({ settledBy: 'rule' })
		const denied = await setup('check_then_do', 'Here is the agenda.', 'mette@northwind.dk', 'deny')
		expect(await lookUpSettlingRule(db, denied.question)).toBeNull()
	})

	it('does not settle a card with no saved draft', async () => {
		const { question } = await setup('do_and_tell', 'x', 'mette@northwind.dk')
		expect(await lookUpSettlingRule(db, { ...question, decision: {} as never })).toBeNull()
	})
})

describe('decision colour in the send gate', () => {
	afterEach(() => {
		// biome-ignore lint/performance/noDelete: an env var set to undefined becomes the string "undefined"
		delete process.env.FF_WORKSPACE_FEATURES
		_resetFeatureFlagConfig()
	})

	const turnOn = (workspaceId: string) => {
		process.env.FF_WORKSPACE_FEATURES = `${workspaceId}:${FLAGS.DECISION_COLOUR_GATE}`
		_resetFeatureFlagConfig()
	}

	async function setup(colourMeta: Record<string, unknown> | null) {
		const human = getTestActorId()
		const ws = await insertWorkspace(db, human)
		const agent = await insertAgent(ws.id)
		await db.insert(mandates).values({
			workspaceId: ws.id,
			kind: 'slack_message',
			tier: 'ask',
			source: 'person',
		})
		const draft = await insertObject(db, ws.id, human, { type: 'task', title: 'Mail to Mette' })
		if (colourMeta) {
			const page = await insertObject(db, ws.id, human, {
				type: 'knowledge',
				title: 'Send the offer',
				status: 'draft',
				metadata: { doc_type: 'decision_record', ...colourMeta },
			})
			await insertRelationship(db, human, {
				sourceType: 'object',
				sourceId: page.id,
				targetType: 'object',
				targetId: draft.id,
				type: 'informs',
			})
			return { ws, agent, draft, page, human }
		}
		return { ws, agent, draft, page: null, human }
	}

	it('with the flag off a red page changes nothing and nothing is looked up', async () => {
		const { ws, agent, draft } = await setup({ colour: 'red', rated: true })
		const result = await decideSendByRules(db, call(ws.id, agent.id, { objectId: draft.id }))
		expect(result.decision).toBe('send_now')
		expect(result.gate?.inputs).not.toHaveProperty('decisionColour')
	})

	it('with the flag on a red page makes the send ask, and the cause names the page', async () => {
		const { ws, agent, draft, page } = await setup({ colour: 'red', rated: true })
		turnOn(ws.id)
		const result = await decideSendByRules(db, call(ws.id, agent.id, { objectId: draft.id }))
		expect(result.decision).toBe('needs_approval')
		expect(result.gate?.cause).toMatchObject({ source: 'colour', colour: 'red', pageId: page?.id })
		expect(result.gate?.inputs).toMatchObject({
			decisionColour: 'red',
			decisionColourPageId: page?.id,
		})
		expect(result.message).toContain('rated red')
	})

	it('with the flag on a green page changes nothing', async () => {
		const { ws, agent, draft } = await setup({ colour: 'green', rated: true })
		turnOn(ws.id)
		const result = await decideSendByRules(db, call(ws.id, agent.id, { objectId: draft.id }))
		expect(result.decision).toBe('send_now')
		expect(result.gate?.outcome).toBe('allow')
	})

	it('with the flag on and no page linked nothing changes', async () => {
		const { ws, agent, draft } = await setup(null)
		turnOn(ws.id)
		const result = await decideSendByRules(db, call(ws.id, agent.id, { objectId: draft.id }))
		expect(result.decision).toBe('send_now')
	})

	describe('loadDecisionColour', () => {
		it('takes the strictest page, counts an unrated page as amber, and ignores other types and other workspaces', async () => {
			const { ws, draft, human } = await setup({ colour: 'green', rated: true })
			const unrated = await insertObject(db, ws.id, human, {
				type: 'knowledge',
				title: 'Unrated call',
				metadata: { doc_type: 'decision_record', rated: false },
			})
			await insertRelationship(db, human, {
				sourceType: 'object',
				sourceId: unrated.id,
				targetType: 'object',
				targetId: draft.id,
				type: 'informs',
			})
			// A plain note and a decision object that inform the draft carry no colour for the gate.
			for (const type of ['knowledge', 'decision']) {
				const other = await insertObject(db, ws.id, human, {
					type,
					title: `Not a page ${type}`,
					metadata: { colour: 'red', ...(type === 'knowledge' ? { doc_type: 'note' } : {}) },
				})
				await insertRelationship(db, human, {
					sourceType: 'object',
					sourceId: other.id,
					targetType: 'object',
					targetId: draft.id,
					type: 'informs',
				})
			}
			const found = await loadDecisionColour(db, ws.id, draft.id)
			expect(found).toEqual({ colour: 'amber', pageId: unrated.id })
			// The same object id read in another workspace finds nothing.
			const elsewhere = (await insertWorkspace(db, human)).id
			expect(await loadDecisionColour(db, elsewhere, draft.id)).toEqual({
				colour: 'none',
				pageId: null,
			})
		})

		it('adds nothing for no object, or an object that cannot be read', async () => {
			const ws = await insertWorkspace(db, getTestActorId())
			expect(await loadDecisionColour(db, ws.id, null)).toEqual({ colour: 'none', pageId: null })
			expect(await loadDecisionColour(db, ws.id, 'not-a-uuid')).toEqual({
				colour: 'none',
				pageId: null,
			})
		})
	})
})
