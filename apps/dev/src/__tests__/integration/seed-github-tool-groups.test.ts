import { agentGrants, integrations, workspaceMembers } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { seedGithubToolGroups } from '../../../scripts/seed-github-tool-groups'
import { effectiveGroupLevels } from '../../lib/integrations/tool-groups'
import { insertActor, insertAgentGrant, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * The GitHub groups seed, against real Postgres: a named pipeline agent on a Full GitHub grant gets
 * every group saved at Full (what it has today), and nothing else is touched.
 */

async function setup() {
	const human = getTestActorId()
	const ws = await insertWorkspace(db, human)
	const [integration] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider: 'github',
			status: 'active',
			credentials: 'x',
			defaultAgentAccess: 'read',
			createdBy: human,
		})
		.returning()
	if (!integration) throw new Error('integration was not inserted')
	const agent = async (name: string, access: 'none' | 'read' | 'read_write') => {
		const a = await insertActor(db, { type: 'agent', name })
		await db.insert(workspaceMembers).values({ workspaceId: ws.id, actorId: a.id, role: 'member' })
		await insertAgentGrant(db, {
			workspaceId: ws.id,
			integrationId: integration.id,
			actorId: a.id,
			access,
			createdBy: human,
		})
		return a
	}
	const stored = async (actorId: string) =>
		(await db.select().from(agentGrants).where(eq(agentGrants.actorId, actorId)))[0]?.groupLevels ??
		null
	return { ws, integration, agent, stored }
}

describe('seedGithubToolGroups', () => {
	it('saves every GitHub group at Full for a named agent on a Full grant', async () => {
		const { ws, agent, stored } = await setup()
		const dev = await agent('Developer', 'read_write')
		const rows = await seedGithubToolGroups(db, { apply: true, workspaceId: ws.id })
		expect(rows.map((r) => r.result)).toEqual(['written'])
		const levels = effectiveGroupLevels('github', await stored(dev.id))
		expect(levels).toEqual({
			issues_comments: 'read_write',
			branches_pushes: 'read_write',
			pull_requests_merges: 'read_write',
			admin: 'read_write',
		})
	})

	it('writes nothing in a dry run', async () => {
		const { ws, agent, stored } = await setup()
		const dev = await agent('Developer', 'read_write')
		const rows = await seedGithubToolGroups(db, { apply: false, workspaceId: ws.id })
		expect(rows.map((r) => r.result)).toEqual(['would_write'])
		expect(await stored(dev.id)).toBeNull()
	})

	it('leaves an agent that is not named, a row below Full and a row with groups alone', async () => {
		const { ws, agent, stored } = await setup()
		const other = await agent('Strategist', 'read_write')
		const reader = await agent('Code Reviewer', 'read')
		const set = await agent('CTO', 'read_write')
		await db
			.update(agentGrants)
			.set({ groupLevels: { pull_requests_merges: 'read' } })
			.where(eq(agentGrants.actorId, set.id))
		const rows = await seedGithubToolGroups(db, { apply: true, workspaceId: ws.id })
		expect(rows.map((r) => `${r.name}:${r.result}`).sort()).toEqual([
			'CTO:groups_already_set',
			'Code Reviewer:not_full',
		])
		expect(await stored(other.id)).toBeNull()
		expect(await stored(reader.id)).toBeNull()
		expect(await stored(set.id)).toEqual({ pull_requests_merges: 'read' })
	})

	it('changes nothing on a second run', async () => {
		const { ws, agent, stored } = await setup()
		const dev = await agent('Infra & DevOps', 'read_write')
		await seedGithubToolGroups(db, { apply: true, workspaceId: ws.id })
		const first = await stored(dev.id)
		const again = await seedGithubToolGroups(db, { apply: true, workspaceId: ws.id })
		expect(again.map((r) => r.result)).toEqual(['groups_already_set'])
		expect(await stored(dev.id)).toEqual(first)
	})
})
