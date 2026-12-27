import { OpenAPIHono, createRoute } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	listWorkQuerySchema,
	listWorkResponseSchema,
	workDetailResponseSchema,
} from '@maskin/shared'
import { createApiError, validationFailureHook } from '../lib/errors'
import { errorSchema, idParamSchema, workspaceIdHeader } from '../lib/openapi-schemas'
import { isWorkspaceMember } from '../lib/workspace-auth'
import { findWorkTarget, getWorkDetail, listWork } from '../services/work-read-service'

/**
 * The read side of work items: who has a piece of work and how its attempts went. Two reads, no
 * writes. A work item is written only when an agent start is recorded (see
 * services/work-service.ts). Docs: docs/reference/work.md.
 */

type Env = { Variables: { db: Database; actorId: string } }

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const listRoute = createRoute({
	method: 'get',
	path: '/',
	tags: ['Work'],
	summary: 'List attempts, newest first',
	description:
		'Short rows, one per recorded attempt: id, object, assignee, cause, state, attempt number, its newest session, what it was queued behind and how the last run ended. No prompt text. Filter by object, assignee or state (live means queued, running, deferred or blocked). Page with next_cursor.',
	request: { headers: workspaceIdHeader, query: listWorkQuerySchema },
	responses: {
		200: {
			description: 'A page of attempts',
			content: { 'application/json': { schema: listWorkResponseSchema } },
		},
	},
})

app.openapi(listRoute, async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const query = c.req.valid('query')
	const page = await listWork(db, {
		workspaceId,
		objectId: query.object_id,
		assigneeId: query.assignee_id,
		state: query.state,
		cursor: query.cursor,
		limit: query.limit,
	})
	return c.json({ work: page.work, next_cursor: page.nextCursor }, 200)
})

const getRoute = createRoute({
	method: 'get',
	path: '/{id}',
	tags: ['Work'],
	summary: 'Four answers about a piece of work',
	description:
		'Pass the id of an attempt or of an object. Returns: is it done (the object status against its flow close list), who has it (the attempt assignee and the object owner), what it waits for (the attempt waits and the object next step) and what the last run did (state, outcome and session). Also the live attempt, the last one that ended and how many earlier ones there are.',
	request: { params: idParamSchema },
	responses: {
		200: {
			description: 'The four answers',
			content: { 'application/json': { schema: workDetailResponseSchema } },
		},
		404: {
			description: 'No attempt or object with this id',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(getRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const target = await findWorkTarget(db, id)
	const workspaceId =
		target?.kind === 'object' ? target.object.workspaceId : target?.item.workspaceId
	if (!target || !workspaceId || !(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'No work or object with this id'), 404)
	}
	return c.json(await getWorkDetail(db, target), 200)
})

export default app
