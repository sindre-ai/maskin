import type { Database } from '@maskin/db'
import { Hono } from 'hono'
import { z } from 'zod'
import { createApiError } from '../lib/errors'
import { replayStoredDecision } from '../lib/mandates/replay'
import { listGateDecisions, loadWhy } from '../lib/mandates/why'

type Env = {
	Variables: {
		db: Database
		actorId: string
	}
}

const app = new Hono<Env>()

const listQuery = z.object({
	nobody_watching: z.enum(['true', 'false']).optional(),
	limit: z.coerce.number().int().min(1).max(200).optional(),
	cursor: z.coerce.number().int().positive().optional(),
})

/**
 * GET /api/gate-records
 *
 * Recent gate decisions of the workspace, newest first. nobody_watching=true keeps only the runs no
 * person started or watched: routine, agent and unknown. Any member can read it. Reads only.
 */
app.get('/', async (c) => {
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	const parsed = listQuery.safeParse(c.req.query())
	if (!parsed.success) {
		return c.json(createApiError('BAD_REQUEST', 'Check nobody_watching, limit and cursor.'), 400)
	}
	const { items, nextCursor } = await listGateDecisions(c.get('db'), workspaceId, {
		nobodyWatching: parsed.data.nobody_watching === 'true',
		limit: parsed.data.limit,
		beforeEventId: parsed.data.cursor,
	})
	return c.json({ items, next_cursor: nextCursor })
})

/**
 * GET /api/gate-records/why/:entityId
 *
 * The chain behind one object (a draft, a card, a sent item) or one session: what started the run,
 * the session and agent, the rule, the checks, who decided, the action and the result. A link the
 * records do not hold comes back as recorded false, which the page shows as "not recorded".
 */
app.get('/why/:entityId', async (c) => {
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	const entityId = z.string().uuid().safeParse(c.req.param('entityId'))
	if (!entityId.success) {
		return c.json(createApiError('BAD_REQUEST', 'entityId must be an id.'), 400)
	}
	return c.json(await loadWhy(c.get('db'), workspaceId, entityId.data))
})

/**
 * GET /api/gate-records/:eventId/replay
 *
 * What a recorded decision would be under today's rules, side by side with what happened then, one
 * row per control. A GET on purpose: it reads only and writes nothing, sends nothing, releases
 * nothing and does not call the checker.
 */
app.get('/:eventId/replay', async (c) => {
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	const eventId = z.coerce.number().int().positive().safeParse(c.req.param('eventId'))
	if (!eventId.success) {
		return c.json(createApiError('BAD_REQUEST', 'eventId must be a record number.'), 400)
	}
	const result = await replayStoredDecision(c.get('db'), {
		workspaceId,
		decisionEventId: eventId.data,
	})
	if (!result)
		return c.json(createApiError('NOT_FOUND', 'No decision record with that number.'), 404)
	return c.json(result)
})

export default app
