import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { actors } from '@maskin/db/schema'
import { eq, sql } from 'drizzle-orm'
import { CHECKER_ROLE } from '../lib/check/checker-role'
import { createApiError, validationFailureHook } from '../lib/errors'
import { errorSchema } from '../lib/openapi-schemas'
import { isAdminOfSharedWorkspace } from '../lib/workspace-auth'

/**
 * Gives an agent the checker role, or takes it away. Only a person who is owner or admin of a
 * workspace the agent is in can do it, never an agent, for the same reason as the mailbox: the
 * checker's result lets a send go without a person reading it, so an agent must not be able to
 * appoint itself or another agent.
 */

type Env = { Variables: { db: Database; actorId: string } }

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const route = createRoute({
	method: 'put',
	path: '/{id}/checker-role',
	'x-viewer-policy': 'writer',
	tags: ['Actors'],
	summary: 'Give an agent the checker role, or take it away',
	request: {
		params: z.object({ id: z.string().uuid() }),
		headers: z.object({ 'x-workspace-id': z.string().uuid() }),
		body: {
			content: { 'application/json': { schema: z.object({ checker: z.boolean() }).strict() } },
			required: true,
		},
	},
	responses: {
		200: {
			description: 'Saved',
			content: {
				'application/json': { schema: z.object({ id: z.string(), checker: z.boolean() }) },
			},
		},
		400: { description: 'Not an agent', content: { 'application/json': { schema: errorSchema } } },
		403: { description: 'Not an admin', content: { 'application/json': { schema: errorSchema } } },
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
	},
})

app.openapi(route, async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { checker } = c.req.valid('json')

	const [target] = await db
		.select({ type: actors.type, metadata: actors.metadata })
		.from(actors)
		.where(eq(actors.id, id))
		.limit(1)
	if (!target) return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	if (target.type !== 'agent') {
		return c.json(createApiError('BAD_REQUEST', 'Only an agent can be a checker.'), 400)
	}
	if (!(await isAdminOfSharedWorkspace(db, callerId, id, workspaceId, { humanOnly: true }))) {
		return c.json(
			createApiError('FORBIDDEN', 'Only a human workspace admin can set the checker role.'),
			403,
		)
	}

	const current = (target.metadata as { roles?: unknown } | null)?.roles
	const roles = new Set(Array.isArray(current) ? current.filter((r) => typeof r === 'string') : [])
	if (checker) roles.add(CHECKER_ROLE)
	else roles.delete(CHECKER_ROLE)
	await db
		.update(actors)
		.set({
			metadata: sql`coalesce(${actors.metadata}, '{}'::jsonb) || ${JSON.stringify({ roles: [...roles] })}::jsonb`,
			updatedAt: new Date(),
		})
		.where(eq(actors.id, id))
	return c.json({ id, checker }, 200)
})

export default app
