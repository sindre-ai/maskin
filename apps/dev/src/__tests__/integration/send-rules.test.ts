import { integrations, mandates, workspaceMembers } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { lookUpSettlingRule } from '../../lib/ask-settlement'
import { deriveAudience } from '../../lib/mandates/audience'
import { detectFloor } from '../../lib/mandates/floors'
import { decideSendByRules, emailAudienceFacts } from '../../lib/mandates/send-rules'
import { insertActor, insertAgentGrant, insertObject, insertWorkspace } from '../factories'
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

describe('decideSendByRules: the count and action type limits of a row', () => {
	it('sends up to the daily limit with no person, then asks and names the limit', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		const other = await insertAgent(ws.id)
		await db.insert(mandates).values({
			workspaceId: ws.id,
			kind: 'email',
			tier: 'do_and_tell',
			maxPerDay: 2,
			source: 'person',
		})
		const draft = { viaDraft: true }
		expect((await decideSendByRules(db, call(ws.id, agent.id, draft))).decision).toBe('send_now')
		expect((await decideSendByRules(db, call(ws.id, agent.id, draft))).decision).toBe('send_now')
		const third = await decideSendByRules(db, call(ws.id, agent.id, draft))
		expect(third.decision).toBe('needs_approval')
		expect(third.gate?.cause).toMatchObject({ source: 'row', limit: 'volume' })
		expect(third.message).toContain('daily volume limit')
		// The count is the agent's own: another agent has its whole day left.
		expect((await decideSendByRules(db, call(ws.id, other.id, draft))).decision).toBe('send_now')
	})

	it('asks for a kind of action the row does not list, and sends the one it lists', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		const [row] = await db
			.insert(mandates)
			.values({
				workspaceId: ws.id,
				kind: 'email',
				tier: 'do_and_tell',
				actionTypes: ['post'],
				source: 'person',
			})
			.returning()
		const draft = { viaDraft: true }
		const held = await decideSendByRules(db, call(ws.id, agent.id, draft))
		expect(held.decision).toBe('needs_approval')
		expect(held.gate?.cause).toMatchObject({ source: 'row', limit: 'action_type' })
		await db
			.update(mandates)
			.set({ actionTypes: ['send'] })
			.where(eq(mandates.id, row?.id ?? ''))
		expect((await decideSendByRules(db, call(ws.id, agent.id, draft))).decision).toBe('send_now')
	})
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

describe('the first-contact floor on an existing thread', () => {
	it('still holds when a reply adds a recipient the workspace has never written to', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		await insertObject(db, ws.id, getTestActorId(), {
			type: 'contact',
			status: 'active',
			metadata: { email: 'mette@northwind.dk' },
		})
		const send = {
			write: true,
			isSend: true,
			kind: 'email',
			text: 'Hi, here is the agenda for Tuesday.',
		}
		// The thread's known contact alone: not a first contact.
		const known = deriveAudience(await emailAudienceFacts(db, ws.id, ['mette@northwind.dk']))
		expect(detectFloor({ ...send, audience: known })).toBeNull()
		// The same thread with a new address added: nothing says that address wrote in the thread,
		// so the audience is first contact and the floor asks.
		const mixed = deriveAudience(
			await emailAudienceFacts(db, ws.id, ['mette@northwind.dk', 'new@other.com']),
		)
		expect(mixed).toBe('first_contact')
		expect(detectFloor({ ...send, audience: mixed })).toBe('first_contact')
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
