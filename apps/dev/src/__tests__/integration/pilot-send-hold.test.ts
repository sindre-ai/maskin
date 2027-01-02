import { randomUUID } from 'node:crypto'
import { integrations, objects, sessions, triggers, workspaceMembers } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { encrypt } from '../../lib/crypto'
import { decideSend, pilotIsReason } from '../../lib/send-gate'
import { flowsOfSession } from '../../lib/session-flow'
import {
	buildSession,
	buildTrigger,
	insertActor,
	insertAgentGrant,
	insertObject,
	insertRelationship,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * A workspace with an agent that has the given level on Gmail (Full unless a test says
 * otherwise), and a trigger that targets it. `integrationId` is the Gmail integration the send
 * is judged against.
 */
async function setup(level: 'read' | 'draft' | 'read_write' = 'read_write') {
	const ws = await insertWorkspace(db, getTestActorId())
	const agent = await insertActor(db, { type: 'agent' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: ws.id, actorId: agent.id, role: 'member' })
	const [gmail] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider: 'gmail',
			status: 'active',
			externalId: 'sender@example.com',
			credentials: encrypt(JSON.stringify({ accessToken: 'live-token' })),
			createdBy: getTestActorId(),
		})
		.returning()
	if (!gmail) throw new Error('gmail integration was not inserted')
	await insertAgentGrant(db, {
		workspaceId: ws.id,
		integrationId: gmail.id,
		actorId: agent.id,
		access: level,
	})
	const [trigger] = await db
		.insert(triggers)
		.values(buildTrigger({ workspaceId: ws.id, targetActorId: agent.id, createdBy: agent.id }))
		.returning()
	return { ws, agent, trigger, integrationId: gmail.id }
}

async function insertFlow(
	workspaceId: string,
	status: string,
	triggerIds: string[] = [],
	title = 'Flow',
) {
	return insertObject(db, workspaceId, getTestActorId(), {
		type: 'loop',
		title,
		status,
		metadata: { trigger_ids: triggerIds },
	})
}

async function insertSession(overrides: Record<string, unknown>) {
	const [row] = await db
		.insert(sessions)
		.values(buildSession({ createdBy: getTestActorId(), ...overrides }))
		.returning()
	return row
}

describe('a flow in pilot caps sends at Draft', () => {
	it('turns Full into needs_approval for a session whose trigger the pilot flow lists', async () => {
		const { ws, agent, trigger, integrationId } = await setup()
		await insertFlow(ws.id, 'pilot', [trigger.id])
		const session = await insertSession({
			workspaceId: ws.id,
			actorId: agent.id,
			triggerId: trigger.id,
		})
		expect(
			await decideSend(db, {
				workspaceId: ws.id,
				agentId: agent.id,
				integrationId,
				tool: 'gmail_send_email',
				sessionId: session.id,
			}),
		).toBe('needs_approval')
	})

	it('holds an agent on Full in a pilot flow, and sends it under a supervised one', async () => {
		const { ws, agent, trigger, integrationId } = await setup()
		const flow = await insertFlow(ws.id, 'pilot', [trigger.id])
		const session = await insertSession({
			workspaceId: ws.id,
			actorId: agent.id,
			triggerId: trigger.id,
		})
		const params = {
			workspaceId: ws.id,
			agentId: agent.id,
			integrationId,
			tool: 'gmail_send_email',
			sessionId: session.id,
		}
		expect(await decideSend(db, params)).toBe('needs_approval')
		await db.update(objects).set({ status: 'supervised' }).where(eq(objects.id, flow.id))
		expect(await decideSend(db, params)).toBe('send_now')
	})

	it('says pilot is the reason only when the agent is on Full and the flow is in pilot', async () => {
		const full = await setup()
		await insertFlow(full.ws.id, 'pilot', [full.trigger.id])
		const fullSession = await insertSession({
			workspaceId: full.ws.id,
			actorId: full.agent.id,
			triggerId: full.trigger.id,
		})
		expect(
			await pilotIsReason(db, {
				workspaceId: full.ws.id,
				agentId: full.agent.id,
				integrationId: full.integrationId,
				tool: 'gmail_send_email',
				sessionId: fullSession.id,
			}),
		).toBe(true)

		// On Draft the agent's own level is why the send waits, not the flow.
		const draft = await setup('draft')
		await insertFlow(draft.ws.id, 'pilot', [draft.trigger.id])
		const draftSession = await insertSession({
			workspaceId: draft.ws.id,
			actorId: draft.agent.id,
			triggerId: draft.trigger.id,
		})
		expect(
			await pilotIsReason(db, {
				workspaceId: draft.ws.id,
				agentId: draft.agent.id,
				integrationId: draft.integrationId,
				tool: 'gmail_send_email',
				sessionId: draftSession.id,
			}),
		).toBe(false)
	})

	it('sends as before under a supervised or live flow, and for a call with no session', async () => {
		const { ws, agent, trigger, integrationId } = await setup()
		const flow = await insertFlow(ws.id, 'supervised', [trigger.id])
		const session = await insertSession({
			workspaceId: ws.id,
			actorId: agent.id,
			triggerId: trigger.id,
		})
		const params = {
			workspaceId: ws.id,
			agentId: agent.id,
			integrationId,
			tool: 'gmail_send_email',
		}
		expect(await decideSend(db, { ...params, sessionId: session.id })).toBe('send_now')
		await db.update(objects).set({ status: 'live' }).where(eq(objects.id, flow.id))
		expect(await decideSend(db, { ...params, sessionId: session.id })).toBe('send_now')
		expect(await decideSend(db, params)).toBe('send_now')
	})

	it('never raises a level: Read stays denied and Draft stays needs_approval in a pilot flow', async () => {
		for (const [level, expected] of [
			['read', 'denied'],
			['draft', 'needs_approval'],
		] as const) {
			const { ws, agent, trigger, integrationId } = await setup(level)
			await insertFlow(ws.id, 'pilot', [trigger.id])
			const session = await insertSession({
				workspaceId: ws.id,
				actorId: agent.id,
				triggerId: trigger.id,
			})
			expect(
				await decideSend(db, {
					workspaceId: ws.id,
					agentId: agent.id,
					integrationId,
					tool: 'gmail_send_email',
					sessionId: session.id,
				}),
			).toBe(expected)
		}
	})

	it('reads the flow status on every call, nothing cached', async () => {
		const { ws, agent, trigger, integrationId } = await setup()
		const flow = await insertFlow(ws.id, 'pilot', [trigger.id])
		const session = await insertSession({
			workspaceId: ws.id,
			actorId: agent.id,
			triggerId: trigger.id,
		})
		const params = {
			workspaceId: ws.id,
			agentId: agent.id,
			integrationId,
			tool: 'gmail_send_email',
			sessionId: session.id,
		}
		expect(await decideSend(db, params)).toBe('needs_approval')
		await db.update(objects).set({ status: 'supervised' }).where(eq(objects.id, flow.id))
		expect(await decideSend(db, params)).toBe('send_now')
	})

	it('holds when any one of several qualifying flows is in pilot', async () => {
		const { ws, agent, trigger, integrationId } = await setup()
		await insertFlow(ws.id, 'live', [trigger.id], 'Live flow')
		await insertFlow(ws.id, 'pilot', [trigger.id], 'Pilot flow')
		const session = await insertSession({
			workspaceId: ws.id,
			actorId: agent.id,
			triggerId: trigger.id,
		})
		expect(
			await decideSend(db, {
				workspaceId: ws.id,
				agentId: agent.id,
				integrationId,
				tool: 'gmail_send_email',
				sessionId: session.id,
			}),
		).toBe('needs_approval')
	})

	it('finds the flow through the source item when the trigger is in no flow', async () => {
		const { ws, agent, trigger, integrationId } = await setup()
		const flow = await insertFlow(ws.id, 'pilot')
		const item = await insertObject(db, ws.id, getTestActorId(), { type: 'task' })
		await insertRelationship(db, getTestActorId(), {
			sourceType: 'object',
			sourceId: flow.id,
			targetType: 'object',
			targetId: item.id,
			type: 'in_loop',
		})
		const session = await insertSession({
			workspaceId: ws.id,
			actorId: agent.id,
			triggerId: trigger.id,
			initiatedFromObjectId: item.id,
		})
		expect(
			await decideSend(db, {
				workspaceId: ws.id,
				agentId: agent.id,
				integrationId,
				tool: 'gmail_send_email',
				sessionId: session.id,
			}),
		).toBe('needs_approval')
	})

	it('does not cover a session with no trigger, even when its source item is in a pilot flow', async () => {
		const { ws, agent, integrationId } = await setup()
		const flow = await insertFlow(ws.id, 'pilot')
		const item = await insertObject(db, ws.id, getTestActorId(), { type: 'bet' })
		await insertRelationship(db, getTestActorId(), {
			sourceType: 'object',
			sourceId: flow.id,
			targetType: 'object',
			targetId: item.id,
			type: 'in_loop',
		})
		// Started from a person's chat about the item: no trigger.
		const chat = await insertSession({
			workspaceId: ws.id,
			actorId: agent.id,
			initiatedFromObjectId: item.id,
		})
		// A helper that chat started, with no trigger anywhere up the chain.
		const helper = await insertSession({
			workspaceId: ws.id,
			actorId: agent.id,
			spawnedBySessionId: chat.id,
			initiatedFromObjectId: item.id,
		})
		for (const session of [chat, helper]) {
			expect(
				await flowsOfSession(db, {
					workspaceId: ws.id,
					agentId: agent.id,
					sessionId: session.id,
				}),
			).toEqual([])
		}
		expect(
			await decideSend(db, {
				workspaceId: ws.id,
				agentId: agent.id,
				integrationId,
				tool: 'gmail_send_email',
				sessionId: chat.id,
			}),
		).toBe('send_now')
	})

	it('lets a helper session inherit the flow of the session that started it', async () => {
		const { ws, agent, trigger } = await setup()
		const flow = await insertFlow(ws.id, 'pilot', [trigger.id])
		const parent = await insertSession({
			workspaceId: ws.id,
			actorId: agent.id,
			triggerId: trigger.id,
		})
		const helper = await insertSession({
			workspaceId: ws.id,
			actorId: agent.id,
			spawnedBySessionId: parent.id,
		})
		const flows = await flowsOfSession(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: helper.id,
		})
		expect(flows.map((f) => f.id)).toEqual([flow.id])
	})

	it('does not trust a session id from another workspace or another agent', async () => {
		const { ws, agent, trigger } = await setup()
		await insertFlow(ws.id, 'pilot', [trigger.id])
		const session = await insertSession({
			workspaceId: ws.id,
			actorId: agent.id,
			triggerId: trigger.id,
		})
		const other = await insertActor(db, { type: 'agent' })
		const elsewhere = await insertWorkspace(db, getTestActorId())
		expect(
			await flowsOfSession(db, { workspaceId: ws.id, agentId: other.id, sessionId: session.id }),
		).toEqual([])
		expect(
			await flowsOfSession(db, {
				workspaceId: elsewhere.id,
				agentId: agent.id,
				sessionId: session.id,
			}),
		).toEqual([])
		expect(
			await flowsOfSession(db, {
				workspaceId: ws.id,
				agentId: agent.id,
				sessionId: randomUUID(),
			}),
		).toEqual([])
	})

	it('holds the send when the flow lookup fails', async () => {
		const { ws, agent, integrationId } = await setup()
		// The chat lookup, the level lookup and its moved-workspace check pass; the next read (the
		// session's flow) fails once. Reads after it, such as the resolver's own, answer as normal.
		let reads = 0
		let failed = false
		const broken = new Proxy(db, {
			get(target, prop, receiver) {
				if (prop === 'select') {
					return (...args: unknown[]) => {
						if (!failed && ++reads > 3) {
							failed = true
							throw new Error('lookup failed')
						}
						return (target.select as (...a: unknown[]) => unknown)(...args)
					}
				}
				return Reflect.get(target, prop, receiver)
			},
		})
		expect(
			await decideSend(broken, {
				workspaceId: ws.id,
				agentId: agent.id,
				integrationId,
				tool: 'gmail_send_email',
				sessionId: randomUUID(),
			}),
		).toBe('needs_approval')
	})
})
