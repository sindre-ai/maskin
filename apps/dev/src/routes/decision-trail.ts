import type { Database } from '@maskin/db'
import { Hono } from 'hono'
import { z } from 'zod'
import {
	TRAIL_NOTE,
	buildExport,
	listTrail,
	trackDecisionTrailExported,
} from '../lib/decision-trail'
import { createApiError } from '../lib/errors'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
	}
}

const app = new Hono<Env>()

const listQuery = z.object({
	limit: z.coerce.number().int().min(1).max(200).optional(),
	cursor: z.string().max(100).optional(),
})

const exportBody = z.object({
	format: z.enum(['markdown', 'csv']),
	include_free_text: z.boolean().default(false),
	/** The hash the preview returned. Without it the call is a preview and makes no file. */
	confirm_hash: z
		.string()
		.regex(/^[0-9a-f]{64}$/)
		.optional(),
})

/**
 * GET /api/decision-trail
 *
 * The decision records of the workspace, newest first, each with who decided, the outcome, the
 * actions that follow (type and id only) and the source. Any member can read it. Reads only.
 */
app.get('/', async (c) => {
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	const parsed = listQuery.safeParse(c.req.query())
	if (!parsed.success) {
		return c.json(createApiError('BAD_REQUEST', 'Check limit and cursor.'), 400)
	}
	const { items, nextCursor, total } = await listTrail(c.get('db'), workspaceId, {
		limit: parsed.data.limit,
		cursor: parsed.data.cursor,
	})
	return c.json({ note: TRAIL_NOTE, items, next_cursor: nextCursor, total })
})

/**
 * POST /api/decision-trail/export
 *
 * Without confirm_hash: returns a preview, the exact text the file would hold, and its hash. Makes
 * no file and records nothing. With confirm_hash from that preview: returns the file, but only if
 * the text still hashes the same, so a person never confirms one text and gets another. A person
 * asks for it: an agent's call is refused.
 */
app.post('/export', async (c) => {
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	if (c.get('actorType') !== 'human') {
		return c.json(createApiError('FORBIDDEN', 'Only a person can export the decision record.'), 403)
	}
	const body = exportBody.safeParse(await c.req.json().catch(() => null))
	if (!body.success) {
		return c.json(
			createApiError('BAD_REQUEST', 'Check format, include_free_text and confirm_hash.'),
			400,
		)
	}
	const db = c.get('db')
	const file = await buildExport(db, workspaceId, {
		format: body.data.format,
		includeFreeText: body.data.include_free_text,
	})
	if (!body.data.confirm_hash) {
		return c.json({
			preview: file.content,
			filename: file.filename,
			row_count: file.rowCount,
			cut: file.cut,
			confirm_hash: file.hash,
		})
	}
	if (body.data.confirm_hash !== file.hash) {
		return c.json(
			createApiError('CONFLICT', 'The decisions changed after the preview. Preview again.'),
			409,
		)
	}
	await trackDecisionTrailExported({
		workspaceId,
		actorId: c.get('actorId'),
		format: body.data.format,
		includeFreeText: body.data.include_free_text,
		rowCount: file.rowCount,
	})
	return c.json({
		filename: file.filename,
		mime_type: file.mimeType,
		content: file.content,
		row_count: file.rowCount,
	})
})

export default app
