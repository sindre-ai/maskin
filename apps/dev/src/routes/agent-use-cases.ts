import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import { EXAMPLE_USE_CASE, parseUseCase, readInstalledUseCases } from '@mandat/api'
import type { Database } from '@maskin/db'
import { actors, workspaceMembers } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { createApiError, validationFailureHook } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { errorSchema } from '../lib/openapi-schemas'
import { isWorkspaceHumanAdminOrOwner } from '../lib/workspace-auth'
import {
	UseCaseError,
	installUseCaseOnAgent,
	removeUseCaseFromAgent,
} from '../services/use-case-install'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const headerSchema = z.object({ 'x-workspace-id': z.string().uuid() })
const actorParam = z.object({ actorId: z.string().uuid() })
const keyParam = z.object({ actorId: z.string().uuid(), key: z.string().min(1).max(64) })

const installedSchema = z.object({
	key: z.string(),
	name: z.string(),
	installedAt: z.string(),
	skillId: z.string(),
	checklist: z.array(z.string()),
	doneWhen: z.array(z.object({ line: z.string(), checkedBy: z.enum(['code', 'checker', 'you']) })),
})

const ADMIN_ONLY_NOTE =
	'A use case changes what an agent may do, so only a human admin or owner can install or remove one'

/** The agent must be a member of the workspace in the header (the header itself is checked by auth). */
async function agentInWorkspace(db: Database, workspaceId: string, actorId: string) {
	const [row] = await db
		.select({ id: actors.id, type: actors.type })
		.from(actors)
		.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
		.where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(actors.id, actorId)))
		.limit(1)
	return row ?? null
}

const listRoute = createRoute({
	method: 'get',
	path: '/{actorId}/use-cases',
	tags: ['Use cases'],
	summary: 'List the use cases installed on an agent, and the example that ships',
	request: { params: actorParam, headers: headerSchema },
	responses: {
		200: {
			content: {
				'application/json': {
					schema: z.object({ installed: z.array(installedSchema), example: z.unknown() }),
				},
			},
			description: 'Installed use cases',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Agent not found',
		},
	},
})

app.openapi(listRoute, (async (c) => {
	const db = c.get('db')
	const { actorId } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	if (!(await agentInWorkspace(db, workspaceId, actorId))) {
		return c.json(createApiError('NOT_FOUND', 'Agent not found'), 404)
	}
	const [row] = await db
		.select({ metadata: actors.metadata })
		.from(actors)
		.where(eq(actors.id, actorId))
		.limit(1)
	const installed = readInstalledUseCases(row?.metadata).map((u) => ({
		key: u.key,
		name: u.name,
		installedAt: u.installedAt,
		skillId: u.skillId,
		checklist: u.checklist,
		doneWhen: u.doneWhen,
	}))
	return c.json({ installed, example: EXAMPLE_USE_CASE }, 200)
}) as RouteHandler<typeof listRoute, Env>)

const installRoute = createRoute({
	method: 'post',
	path: '/{actorId}/use-cases',
	'x-viewer-policy': 'writer',
	tags: ['Use cases'],
	summary: 'Install a use case on an agent: playbook, limits, checklist and done-when together',
	request: {
		params: actorParam,
		headers: headerSchema,
		body: {
			content: { 'application/json': { schema: z.object({ useCase: z.unknown() }) } },
		},
	},
	responses: {
		200: { content: { 'application/json': { schema: installedSchema } }, description: 'Installed' },
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Not a valid use case',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Only a human admin or owner',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Agent not found',
		},
		409: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'The playbook skill is missing from the workspace',
		},
	},
})

app.openapi(installRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { actorId } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	if (!(await isWorkspaceHumanAdminOrOwner(db, callerId, workspaceId))) {
		return c.json(createApiError('FORBIDDEN', ADMIN_ONLY_NOTE), 403)
	}
	const agent = await agentInWorkspace(db, workspaceId, actorId)
	if (!agent || agent.type !== 'agent') {
		return c.json(createApiError('NOT_FOUND', 'Agent not found'), 404)
	}
	const parsed = parseUseCase(c.req.valid('json').useCase)
	if (!parsed.ok) return c.json(createApiError('BAD_REQUEST', parsed.error), 400)

	try {
		const installed = await db.transaction(async (tx) => {
			const result = await installUseCaseOnAgent(tx, {
				workspaceId,
				agentId: actorId,
				useCase: parsed.useCase,
				installedBy: callerId,
			})
			await recordEvent(tx, {
				workspaceId,
				actorId: callerId,
				action: 'updated',
				entityType: 'actor',
				entityId: actorId,
				data: { use_case_installed: result.key, grants: result.grants.length },
			})
			return result
		})
		return c.json(installed, 200)
	} catch (err) {
		if (err instanceof UseCaseError) {
			return c.json(createApiError('CONFLICT', err.message), 409)
		}
		throw err
	}
}) as RouteHandler<typeof installRoute, Env>)

const removeRoute = createRoute({
	method: 'delete',
	path: '/{actorId}/use-cases/{key}',
	'x-viewer-policy': 'writer',
	tags: ['Use cases'],
	summary: 'Take a use case off an agent and put its earlier rungs back',
	request: { params: keyParam, headers: headerSchema },
	responses: {
		200: {
			content: {
				'application/json': {
					schema: z.object({
						restored: z.number(),
						removed: z.number(),
						kept: z.number(),
						skillDetached: z.boolean(),
					}),
				},
			},
			description: 'Removed',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Only a human admin or owner',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not installed' },
	},
})

app.openapi(removeRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { actorId, key } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	if (!(await isWorkspaceHumanAdminOrOwner(db, callerId, workspaceId))) {
		return c.json(createApiError('FORBIDDEN', ADMIN_ONLY_NOTE), 403)
	}
	if (!(await agentInWorkspace(db, workspaceId, actorId))) {
		return c.json(createApiError('NOT_FOUND', 'Agent not found'), 404)
	}
	try {
		const result = await db.transaction(async (tx) => {
			const r = await removeUseCaseFromAgent(tx, { workspaceId, agentId: actorId, key })
			await recordEvent(tx, {
				workspaceId,
				actorId: callerId,
				action: 'updated',
				entityType: 'actor',
				entityId: actorId,
				data: { use_case_removed: key, ...r },
			})
			return r
		})
		return c.json(result, 200)
	} catch (err) {
		if (err instanceof UseCaseError) {
			return c.json(createApiError('NOT_FOUND', err.message), 404)
		}
		throw err
	}
}) as RouteHandler<typeof removeRoute, Env>)

export default app
