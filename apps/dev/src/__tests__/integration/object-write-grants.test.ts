import { capabilityGrants, workspaceMembers } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { holdAgentObjectWrite } from '../../lib/object-write-check'
import { resolveObjectWriteRung } from '../../lib/object-write-rung'
import { insertActor, insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

async function insertAgent(workspaceId: string) {
	const agent = await insertActor(db, { type: 'agent' })
	await db.insert(workspaceMembers).values({ workspaceId, actorId: agent.id, role: 'member' })
	return agent
}

async function setup() {
	const ws = await insertWorkspace(db, getTestActorId())
	const agent = await insertAgent(ws.id)
	const bet = await insertObject(db, ws.id, agent.id, { type: 'bet', status: 'define' })
	return { ws, agent, bet }
}

function defineToActive(
	ws: { id: string },
	agentId: string,
	bet: { id: string; createdBy: string | null },
) {
	return holdAgentObjectWrite(db, {
		actorId: agentId,
		actorType: 'agent',
		existing: {
			id: bet.id,
			workspaceId: ws.id,
			type: 'bet',
			status: 'define',
			createdBy: bet.createdBy,
		},
		via: 'update',
		patch: { status: 'active' },
	})
}

describe('the object write check reads the grants', () => {
	it('holds a bet define to active for an agent whose own status_change grant is Ask', async () => {
		const { ws, agent, bet } = await setup()
		await db.insert(capabilityGrants).values({
			workspaceId: ws.id,
			agentId: agent.id,
			capability: 'status_change',
			rung: 'ask',
			source: 'person',
		})
		const hold = await defineToActive(ws, agent.id, bet)
		expect(hold).toMatchObject({ held: true, outcome: 'held' })
		if (hold.held) expect(hold.message).toContain('Nothing was written.')
	})

	it('lets an agent with no grant do the same change (Do)', async () => {
		const { ws, agent, bet } = await setup()
		expect(await defineToActive(ws, agent.id, bet)).toEqual({ held: false })
	})

	it('does not let another agent’s grant hold this agent', async () => {
		const { ws, agent, bet } = await setup()
		const other = await insertAgent(ws.id)
		await db.insert(capabilityGrants).values({
			workspaceId: ws.id,
			agentId: other.id,
			capability: 'status_change',
			rung: 'ask',
			source: 'person',
		})
		expect(await defineToActive(ws, agent.id, bet)).toEqual({ held: false })
	})

	it('follows a rung change on the next try', async () => {
		const { ws, agent, bet } = await setup()
		const [row] = await db
			.insert(capabilityGrants)
			.values({
				workspaceId: ws.id,
				agentId: agent.id,
				capability: 'status_change',
				rung: 'ask',
				source: 'person',
			})
			.returning()
		expect(await defineToActive(ws, agent.id, bet)).toMatchObject({ held: true })
		await db.update(capabilityGrants).set({ rung: 'do' }).where(eq(capabilityGrants.id, row.id))
		expect(await defineToActive(ws, agent.id, bet)).toEqual({ held: false })
	})

	it('refuses when the own object_write grant is Off, and answers the lowest rung for a mixed write', async () => {
		const { ws, agent } = await setup()
		await db.insert(capabilityGrants).values([
			{
				workspaceId: ws.id,
				agentId: agent.id,
				capability: 'status_change',
				rung: 'do_and_tell',
				source: 'person',
			},
			{
				workspaceId: ws.id,
				agentId: agent.id,
				capability: 'object_write',
				rung: 'off',
				source: 'person',
			},
		])
		const rung = await resolveObjectWriteRung(db, {
			agentId: agent.id,
			workspaceId: ws.id,
			objectId: agent.id,
			objectType: 'bet',
			kinds: ['status_change', 'edit_others_work'],
			fromStatus: 'define',
			toStatus: 'active',
			via: 'update',
		})
		expect(rung).toBe('off')
	})
})
