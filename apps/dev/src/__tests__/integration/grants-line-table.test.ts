import { buildGrantsLine, loadCapabilityGrants } from '@mandat/api'
import { capabilityGrants, workspaceMembers } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { insertActor, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

describe('the grants block read from the table', () => {
	it('follows a rung change on the next read, and is empty with no grant', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertActor(db, { type: 'agent' })
		await db
			.insert(workspaceMembers)
			.values({ workspaceId: ws.id, actorId: agent.id, role: 'member' })

		expect(buildGrantsLine(agent.id, await loadCapabilityGrants(db, ws.id))).toBe('')

		const [row] = await db
			.insert(capabilityGrants)
			.values({
				workspaceId: ws.id,
				agentId: agent.id,
				capability: 'email',
				rung: 'ask',
				source: 'person',
			})
			.returning()
		const first = buildGrantsLine(agent.id, await loadCapabilityGrants(db, ws.id))
		expect(first).toContain('- Ask: email')

		await db.update(capabilityGrants).set({ rung: 'read' }).where(eq(capabilityGrants.id, row.id))
		const second = buildGrantsLine(agent.id, await loadCapabilityGrants(db, ws.id))
		expect(second).toContain('- Read: email')
		expect(second).not.toContain('- Ask: email')
	})
})
