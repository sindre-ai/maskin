import { loadCapabilityGrants } from '@mandat/api'
import type { Database } from '@maskin/db'
import { events, objects } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { answerHeldCall, listOpenHolds } from '../../lib/mandates/answer-hold'
import { resolveToolAccess } from '../../lib/mandates/resolve-tool'
import { setMandateRow } from '../../lib/mandates/rows'
import { FLOW_GATE_REFUSED_ACTION } from '../../lib/pilot-hold'
import { insertActor, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

// An agent that runs in a tool outside Maskin: its own key, no session. A rule asks about its calls.
async function setup() {
	const ws = await insertWorkspace(db, getTestActorId())
	const agent = await insertActor(db, { type: 'agent' })
	await setMandateRow(db as Database, {
		workspaceId: ws.id,
		actorId: getTestActorId(),
		agentId: agent.id,
		kind: 'tool:linear',
		audience: null,
		initiator: null,
		tier: 'ask',
	})
	return { ws, agent }
}

const call = (
	s: Awaited<ReturnType<typeof setup>>,
	over: { outside?: boolean; args?: unknown } = {},
) =>
	resolveToolAccess({
		db: db as Database,
		workspaceId: s.ws.id,
		actorId: s.agent.id,
		integrationId: null,
		provider: 'linear',
		providerLabel: 'Linear',
		tool: 'linear__create_issue',
		name: 'create_issue',
		args: over.args ?? { title: 'Fix login' },
		access: 'read_write',
		sessionId: null,
		outside: over.outside ?? true,
		door: 'gateway',
	})

const anchors = (workspaceId: string) =>
	db
		.select()
		.from(objects)
		.where(and(eq(objects.workspaceId, workspaceId), eq(objects.type, 'task')))

async function cardIdOf(workspaceId: string) {
	const [refused] = await db
		.select()
		.from(events)
		.where(and(eq(events.workspaceId, workspaceId), eq(events.action, FLOW_GATE_REFUSED_ACTION)))
	return Number((refused?.data as { card_event_id: string }).card_event_id)
}

describe('a call from a harness outside Maskin', () => {
	it('is held by an Ask row, with one card on one task kept for the agent', async () => {
		const s = await setup()
		const first = await call(s)
		expect(first.answer).toBe('hold')
		expect(first.answer === 'hold' && first.text).toContain('You are not woken')
		await call(s)
		await call(s, { args: { title: 'Another' } })
		const tasks = await anchors(s.ws.id)
		expect(tasks).toHaveLength(1)
		expect(tasks[0]).toMatchObject({
			driver: s.agent.id,
			title: 'Approve calls from outside tools',
		})
	})

	it('is not held when the call is a person’s own with no session', async () => {
		const s = await setup()
		expect((await call(s, { outside: false })).answer).toBe('allow')
		expect(await anchors(s.ws.id)).toHaveLength(0)
	})

	it('lists the card as waiting, and lets the repeat through once after Approve', async () => {
		const s = await setup()
		await call(s)
		const open = await listOpenHolds(db as Database, { workspaceId: s.ws.id, agentId: s.agent.id })
		expect(open).toHaveLength(1)
		expect(open[0]).toMatchObject({ agent: s.agent.id, tool: 'linear__create_issue' })

		const cardEventId = await cardIdOf(s.ws.id)
		const done = await answerHeldCall(db as Database, {
			workspaceId: s.ws.id,
			approverId: getTestActorId(),
			cardEventId,
			answer: 'approve',
		})
		expect(done).toMatchObject({ ok: true, automatic: false })
		expect(await listOpenHolds(db as Database, { workspaceId: s.ws.id })).toHaveLength(0)

		expect((await call(s)).answer).toBe('allow')
		expect((await call(s)).answer).toBe('hold')
	})

	it('answers a card once', async () => {
		const s = await setup()
		await call(s)
		const cardEventId = await cardIdOf(s.ws.id)
		const input = {
			workspaceId: s.ws.id,
			approverId: getTestActorId(),
			cardEventId,
			answer: 'reject' as const,
		}
		expect((await answerHeldCall(db as Database, input)).ok).toBe(true)
		expect(await answerHeldCall(db as Database, input)).toMatchObject({
			ok: false,
			reason: 'already_answered',
		})
	})

	it('makes the call automatic and answers the card in one go', async () => {
		const s = await setup()
		await call(s)
		const done = await answerHeldCall(db as Database, {
			workspaceId: s.ws.id,
			approverId: getTestActorId(),
			cardEventId: await cardIdOf(s.ws.id),
			answer: 'approve',
			makeAutomatic: true,
		})
		expect(done).toMatchObject({ ok: true, automatic: true })
		const grants = await loadCapabilityGrants(db as Database, s.ws.id)
		expect(grants).toHaveLength(1)
		expect(grants[0]).toMatchObject({
			agentId: s.agent.id,
			capability: 'tool:linear',
			rung: 'do',
			narrows: false,
		})
		// Not once, but from now on, and for any call of that agent.
		expect((await call(s, { args: { title: 'Something new' } })).answer).toBe('allow')
	})

	it('writes neither the answer nor the grant when the person may not make a call automatic', async () => {
		const s = await setup()
		await call(s)
		const cardEventId = await cardIdOf(s.ws.id)
		const stranger = await insertActor(db as Database, { type: 'human' })
		await expect(
			answerHeldCall(db as Database, {
				workspaceId: s.ws.id,
				approverId: stranger.id,
				cardEventId,
				answer: 'approve',
				makeAutomatic: true,
			}),
		).rejects.toThrow()
		expect(await loadCapabilityGrants(db as Database, s.ws.id)).toHaveLength(0)
		// The card still waits.
		expect(await listOpenHolds(db as Database, { workspaceId: s.ws.id })).toHaveLength(1)
	})
})
