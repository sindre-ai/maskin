import { randomUUID } from 'node:crypto'
import { loadCapabilityGrants, viewGrants } from '@mandat/api'
import {
	events,
	actors,
	capabilityGrants,
	conversations,
	workspaceMembers,
} from '@maskin/db/schema'
import { GATE_DECISION_ACTION } from '@maskin/shared'
import { eq } from 'drizzle-orm'
import { replayParity } from '../../lib/mandates/grants-replay'
import { decideToolCallByRules, toolRowKind } from '../../lib/mandates/tool-call'
import { insertActor, insertConversation, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

async function insertAgent(workspaceId: string) {
	const agent = await insertActor(db, { type: 'agent' })
	await db.insert(workspaceMembers).values({ workspaceId, actorId: agent.id, role: 'member' })
	return agent
}

const own = (workspaceId: string, agentId: string) => ({
	workspaceId,
	agentId,
	capability: 'email',
	rung: 'ask' as const,
	source: 'person' as const,
})

describe('the capability grants table', () => {
	it('is empty for a workspace with no grants, so every gate answers as today', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		expect(await loadCapabilityGrants(db, ws.id)).toEqual([])
	})

	it('holds an own grant and an exception for the same agent and capability side by side', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		await db.insert(capabilityGrants).values(own(ws.id, agent.id))
		await db.insert(capabilityGrants).values({
			...own(ws.id, agent.id),
			narrows: true,
			rung: 'do_and_tell',
			audience: 'warm_contact',
			maxAmount: '250',
			maxPerDay: 3,
		})
		const grants = await loadCapabilityGrants(db, ws.id)
		expect(grants).toHaveLength(2)
		expect(grants.find((g) => g.narrows)).toMatchObject({
			rung: 'do_and_tell',
			audience: 'warm_contact',
			maxAmount: 250,
			maxPerDay: 3,
		})
	})

	it('refuses a second own grant for the same agent and capability', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		await db.insert(capabilityGrants).values(own(ws.id, agent.id))
		await expect(db.insert(capabilityGrants).values(own(ws.id, agent.id))).rejects.toThrow()
	})

	it('refuses a duplicate exception scope, null agent and audience included', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const exception = {
			workspaceId: ws.id,
			capability: 'email',
			narrows: true,
			rung: 'ask' as const,
			source: 'person' as const,
		}
		await db.insert(capabilityGrants).values(exception)
		await expect(db.insert(capabilityGrants).values(exception)).rejects.toThrow()
	})

	it('refuses an own grant with no agent, a scope or a cap', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		const base = own(ws.id, agent.id)
		await expect(db.insert(capabilityGrants).values({ ...base, agentId: null })).rejects.toThrow()
		await expect(
			db.insert(capabilityGrants).values({ ...base, audience: 'public' }),
		).rejects.toThrow()
		await expect(
			db.insert(capabilityGrants).values({ ...base, initiator: 'routine' }),
		).rejects.toThrow()
		await expect(db.insert(capabilityGrants).values({ ...base, maxPerDay: 1 })).rejects.toThrow()
		await expect(db.insert(capabilityGrants).values({ ...base, maxAmount: '5' })).rejects.toThrow()
		await expect(
			db.insert(capabilityGrants).values({ ...base, actionTypes: ['create'] }),
		).rejects.toThrow()
	})

	it('refuses an exception that loosens (Off, Read or Do), and values outside the ladder', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const exception = {
			workspaceId: ws.id,
			capability: 'email',
			narrows: true,
			source: 'person' as const,
		}
		for (const rung of ['off', 'read', 'do'] as const) {
			await expect(db.insert(capabilityGrants).values({ ...exception, rung })).rejects.toThrow()
		}
		await expect(
			db.insert(capabilityGrants).values({ ...exception, rung: 'always' as never }),
		).rejects.toThrow()
		await expect(
			db
				.insert(capabilityGrants)
				.values({ ...exception, rung: 'ask', audience: 'strangers' as never }),
		).rejects.toThrow()
	})

	it("removes a workspace's grants with the workspace and an agent's with the agent", async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		await db.insert(capabilityGrants).values(own(ws.id, agent.id))
		await db.insert(capabilityGrants).values({
			workspaceId: ws.id,
			capability: 'email',
			narrows: true,
			rung: 'ask',
			source: 'person',
		})
		await db.delete(workspaceMembers).where(eq(workspaceMembers.actorId, agent.id))
		await db.delete(actors).where(eq(actors.id, agent.id))
		const left = await loadCapabilityGrants(db, ws.id)
		expect(left).toHaveLength(1)
		expect(left[0]?.agentId).toBeNull()
	})

	it('follows a changed rung on the very next try', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		const capability = toolRowKind('acme')
		const [created] = await db
			.insert(capabilityGrants)
			.values({ ...own(ws.id, agent.id), capability, rung: 'do' })
			.returning({ id: capabilityGrants.id })
		const attempt = async () =>
			decideToolCallByRules({
				provider: 'acme',
				toolName: 'create_issue',
				access: 'read_write',
				agentId: agent.id,
				rows: [],
				// No approval card can be posted, so a call with no level is refused, not asked.
				approvalPath: false,
				grants: await loadCapabilityGrants(db, ws.id),
			}).outcome
		expect(await attempt()).toBe('allow')
		for (const [rung, outcome] of [
			['ask', 'ask'],
			['off', 'refuse'],
			['do', 'allow'],
		] as const) {
			await db
				.update(capabilityGrants)
				.set({ rung })
				.where(eq(capabilityGrants.id, created?.id ?? ''))
			expect(await attempt()).toBe(outcome)
		}
	})
})

describe('the default row and the chat lift', () => {
	async function newChat(workspaceId: string) {
		return (await insertConversation(db, workspaceId, getTestActorId()))?.id ?? ''
	}
	const future = () => new Date(Date.now() + 3_600_000)

	it('holds one default row per capability, with no agent and nothing else set', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const dflt = {
			workspaceId: ws.id,
			capability: 'email',
			rung: 'ask' as const,
			source: 'starting' as const,
		}
		await db.insert(capabilityGrants).values(dflt)
		await expect(db.insert(capabilityGrants).values(dflt)).rejects.toThrow()
		expect(await loadCapabilityGrants(db, ws.id)).toHaveLength(1)
	})

	it('refuses a default row with a scope, a cap, a chat or an expiry', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const chat = await newChat(ws.id)
		const dflt = {
			workspaceId: ws.id,
			capability: 'email',
			rung: 'ask' as const,
			source: 'starting' as const,
		}
		for (const extra of [
			{ audience: 'public' as const },
			{ initiator: 'agent' as const },
			{ maxPerDay: 1 },
			{ maxAmount: '5' },
			{ expiresAt: future() },
			{ conversationId: chat, expiresAt: future() },
		]) {
			await expect(db.insert(capabilityGrants).values({ ...dflt, ...extra })).rejects.toThrow()
		}
	})

	it('never lets the default row answer for an agent that exists', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		await db
			.insert(capabilityGrants)
			.values({ workspaceId: ws.id, capability: 'email', rung: 'do', source: 'starting' })
		const grants = await loadCapabilityGrants(db, ws.id)
		const view = viewGrants(agent.id, 'email', grants, [])
		expect(view).toEqual({ own: null, rows: [], fromGrants: false })
	})

	it('holds a lift beside the own grant, and refuses a lift with no expiry', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		const chat = await newChat(ws.id)
		await db.insert(capabilityGrants).values(own(ws.id, agent.id))
		const lift = { ...own(ws.id, agent.id), rung: 'do' as const, conversationId: chat }
		await expect(db.insert(capabilityGrants).values(lift)).rejects.toThrow()
		await db.insert(capabilityGrants).values({ ...lift, expiresAt: future() })
		await expect(
			db.insert(capabilityGrants).values({ ...lift, expiresAt: future() }),
		).rejects.toThrow()
		expect(await loadCapabilityGrants(db, ws.id)).toHaveLength(2)
	})

	it('refuses an expiry on any row that is not a chat lift', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		const base = own(ws.id, agent.id)
		await expect(
			db.insert(capabilityGrants).values({ ...base, expiresAt: future() }),
		).rejects.toThrow()
		await expect(
			db
				.insert(capabilityGrants)
				.values({ ...base, narrows: true, rung: 'ask', expiresAt: future() }),
		).rejects.toThrow()
		expect(await loadCapabilityGrants(db, ws.id)).toHaveLength(0)
	})

	it('refuses a lift that is an exception or has no agent', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		const chat = await newChat(ws.id)
		const lift = { ...own(ws.id, agent.id), conversationId: chat, expiresAt: future() }
		await expect(db.insert(capabilityGrants).values({ ...lift, narrows: true })).rejects.toThrow()
		await expect(db.insert(capabilityGrants).values({ ...lift, agentId: null })).rejects.toThrow()
	})

	it('does not read a lift whose expiry has passed', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		const chat = await newChat(ws.id)
		await db.insert(capabilityGrants).values(own(ws.id, agent.id))
		await db.insert(capabilityGrants).values({
			...own(ws.id, agent.id),
			rung: 'do',
			conversationId: chat,
			expiresAt: new Date(Date.now() - 1000),
		})
		const grants = await loadCapabilityGrants(db, ws.id)
		expect(grants).toHaveLength(1)
		expect(grants[0]?.conversationId).toBeNull()
	})

	it('removes a lift with its chat', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		const chat = await newChat(ws.id)
		await db.insert(capabilityGrants).values({
			...own(ws.id, agent.id),
			conversationId: chat,
			expiresAt: future(),
		})
		await db.delete(conversations).where(eq(conversations.id, chat))
		expect(await loadCapabilityGrants(db, ws.id)).toEqual([])
	})
})

describe('the replay of recorded decisions through the grants', () => {
	function record(workspaceId: string, agentId: string, outcome: string, level: string | null) {
		return {
			workspaceId,
			actorId: getTestActorId(),
			action: GATE_DECISION_ACTION,
			entityType: 'session',
			entityId: randomUUID(),
			data: {
				v: 1,
				outcome,
				agentId,
				description: {
					agentId,
					kind: 'email',
					write: true,
					audience: 'warm_contact',
					initiator: 'person',
					ownWork: false,
					floor: null,
					viaDraft: true,
					approvalPath: true,
				},
				inputs: { rowId: null, level, floorId: null, ownWork: false, initiator: 'person' },
			},
		}
	}

	it('matches in every case across levels and rows, and skips decisions with no stored inputs', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		await db
			.insert(events)
			.values([
				record(ws.id, agent.id, 'allow', 'full'),
				record(ws.id, agent.id, 'ask', 'draft'),
				record(ws.id, agent.id, 'refuse', 'read'),
				record(ws.id, agent.id, 'refuse', null),
				{ ...record(ws.id, agent.id, 'allow', 'full'), data: { v: 1, outcome: 'allow' } },
			])
		const report = await replayParity(db, { workspaceId: ws.id })
		expect(report).toEqual({ total: 5, replayed: 4, matched: 4, mismatches: [] })
	})

	it('leaves out decisions older than the window', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		await db.insert(events).values(record(ws.id, agent.id, 'allow', 'full'))
		const later = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000)
		const report = await replayParity(db, { workspaceId: ws.id, now: later })
		expect(report.total).toBe(0)
	})
})
