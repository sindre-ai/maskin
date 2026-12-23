import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	listWorkQuerySchema,
	workDetailResponseSchema,
	workListResponseSchema,
} from '@maskin/shared'
import { createApiError, validationFailureHook } from '../lib/errors'
import { errorSchema, workspaceIdHeader } from '../lib/openapi-schemas'
import { getWorkDetail, listWork } from '../services/work-read'

/**
 * The read side of work items: one record per agent start (bet Every attempt is a record).
 * Three reads, all scoped to the workspace in the header: a short list, one attempt with the four
 * answers (done, who has it, what it waits for, what the last run did), and the same four answers
 * for an object. Nothing here writes. See docs/reference/work.md.
 */

type Env = {
	Variables: {
		db: Database
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const listRoute = createRoute({
	method: 'get',
	path: '/',
	tags: ['Work'],
	summary: 'List attempts (short rows)',
	description:
		'Attempts in the workspace, most recently changed first, as short rows with no prompt text. With no state and no object_id only live attempts are listed. Page with next_cursor as before.',
	request: { headers: workspaceIdHeader, query: listWorkQuerySchema },
	responses: {
		200: {
			content: { 'application/json': { schema: workListResponseSchema } },
			description: 'A page of attempts',
		},
	},
})

app.openapi(listRoute, async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const query = c.req.valid('query')
	const { rows, nextCursor } = await listWork(db, workspaceId, {
		objectId: query.object_id,
		assigneeId: query.assignee_id,
		state: query.state,
		before: query.before,
		limit: query.limit,
	})
	return c.json({ work: rows, ...(nextCursor ? { next_cursor: nextCursor } : {}) }, 200)
})

const byObjectRoute = createRoute({
	method: 'get',
	path: '/object/{object_id}',
	tags: ['Work'],
	summary: 'The four answers for an object',
	description:
		'Is it done, who has it, what is it waiting for, what did the last run do, read for an object: its live attempt, or its latest finished one when none is live. work_item is null when the object has never had an attempt; the answers still carry its status, owner and next step.',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ object_id: z.string().uuid() }),
	},
	responses: {
		200: {
			content: { 'application/json': { schema: workDetailResponseSchema } },
			description: 'The attempt and the four answers',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Object not found in this workspace',
		},
	},
})

app.openapi(byObjectRoute, async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { object_id: objectId } = c.req.valid('param')
	const detail = await getWorkDetail(db, workspaceId, { objectId })
	if (!detail) return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)
	return c.json(detail, 200)
})

const byIdRoute = createRoute({
	method: 'get',
	path: '/{id}',
	tags: ['Work'],
	summary: 'One attempt with the four answers',
	description:
		'One attempt by id: its short row, its sessions (newest first, at most 10) and the four answers.',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid() }),
	},
	responses: {
		200: {
			content: { 'application/json': { schema: workDetailResponseSchema } },
			description: 'The attempt and the four answers',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Attempt not found in this workspace',
		},
	},
})

app.openapi(byIdRoute, async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id: workItemId } = c.req.valid('param')
	const detail = await getWorkDetail(db, workspaceId, { workItemId })
	if (!detail) return c.json(createApiError('NOT_FOUND', 'Work item not found'), 404)
	return c.json(detail, 200)
})

export default app
