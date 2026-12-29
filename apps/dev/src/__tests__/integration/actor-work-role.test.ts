import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { actors, workspaceMembers } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { hasRole } from '../../lib/actor-roles'
import { insertActor, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

const { default: roleRoutes } = await import('../../routes/actor-work-role')

/** The reviewer and merger roles are set by a person who is admin, never by an agent. */

function appFor(actorId: string) {
	const app = new OpenAPIHono<{ Variables: { db: Database; actorId: string } }>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		await next()
	})
	app.route('/api/actors', roleRoutes as never)
	return app
}

async function agentIn(workspaceId: string, name: string) {
	const agent = await insertActor(db, { type: 'agent', name, metadata: { roles: ['checker'] } })
	await db.insert(workspaceMembers).values({ workspaceId, actorId: agent.id, role: 'member' })
	return agent
}

describe('PUT /api/actors/:id/work-role', () => {
	it('lets a human admin set and clear a role, keeps the other roles, and refuses an agent', async () => {
		const human = getTestActorId()
		const workspace = await insertWorkspace(db, human)
		const target = await agentIn(workspace.id, 'Target')
		const other = await agentIn(workspace.id, 'Other')
		const put = (caller: string, role: string, held: boolean) =>
			appFor(caller).request(`/api/actors/${target.id}/work-role`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': workspace.id },
				body: JSON.stringify({ role, held }),
			})
		const read = async () => {
			const [row] = await db
				.select({ metadata: actors.metadata })
				.from(actors)
				.where(eq(actors.id, target.id))
			return row?.metadata
		}

		expect((await put(other.id, 'reviewer', true)).status).toBe(403)
		expect(hasRole(await read(), 'reviewer')).toBe(false)

		expect((await put(human, 'reviewer', true)).status).toBe(200)
		expect((await put(human, 'merger', true)).status).toBe(200)
		const both = await read()
		expect(hasRole(both, 'reviewer')).toBe(true)
		expect(hasRole(both, 'merger')).toBe(true)
		expect(hasRole(both, 'checker')).toBe(true)

		expect((await put(human, 'reviewer', false)).status).toBe(200)
		const after = await read()
		expect(hasRole(after, 'reviewer')).toBe(false)
		expect(hasRole(after, 'merger')).toBe(true)
		expect(hasRole(after, 'checker')).toBe(true)

		// only the two work roles can be set here, not the checker role
		expect((await put(human, 'checker', false)).status).toBe(400)
	})
})
