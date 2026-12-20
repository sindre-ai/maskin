import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { objects } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import {
	CHECK_RESULTS,
	CHECK_SOURCES,
	checkLineInputSchema,
	explainInvalidLines,
} from '../lib/check/check-lines'
import { isChecker } from '../lib/check/checker-role'
import { recordCheckResult } from '../lib/check/results'
import { createApiError, validationFailureHook } from '../lib/errors'
import { buildObjectPreview } from '../lib/object-preview'
import { errorSchema } from '../lib/openapi-schemas'
import { isWorkspaceWriter } from '../lib/workspace-auth'

/**
 * The one way a check result gets into the workspace: a checker reads the exact text of a
 * drafted object and reports one line per check. Only an agent holding the checker role can
 * call it, never the draft's author, and only for the text as it reads now (the content hash
 * the checker names must be the hash of the draft at this moment). The verdict is worked out
 * here from the lines. The send gate reads the stored result; see lib/check/results.ts.
 */

type Env = { Variables: { db: Database; actorId: string } }

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const submitRoute = createRoute({
	method: 'post',
	path: '/{id}/check-result',
	'x-viewer-policy': 'writer',
	tags: ['Objects'],
	summary: 'Submit the check result for a draft',
	description:
		'Checker only. Reports what the checker found on the exact text of a drafted object, one line per check, bound to the preview content_hash. The verdict is computed from the lines.',
	request: {
		params: z.object({ id: z.string().uuid() }),
		body: {
			content: {
				'application/json': {
					schema: z
						.object({
							content_hash: z.string().min(1).max(100),
							checks: z.array(checkLineInputSchema).min(1).max(30),
						})
						.strict(),
				},
			},
			required: true,
		},
	},
	responses: {
		200: {
			description: 'Stored',
			content: {
				'application/json': {
					schema: z.object({
						result_id: z.string().uuid(),
						verdict: z.enum(CHECK_RESULTS),
						checks: z.array(
							z.object({
								id: z.string(),
								source: z.enum(CHECK_SOURCES),
								result: z.enum(CHECK_RESULTS),
								evidence: z.string(),
							}),
						),
					}),
				},
			},
		},
		400: { description: 'Bad lines', content: { 'application/json': { schema: errorSchema } } },
		403: { description: 'Not a checker', content: { 'application/json': { schema: errorSchema } } },
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
		409: { description: 'Draft changed', content: { 'application/json': { schema: errorSchema } } },
	},
})

app.openapi(submitRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const body = c.req.valid('json')

	const [object] = await db.select().from(objects).where(eq(objects.id, id)).limit(1)
	if (!object || !(await isWorkspaceWriter(db, actorId, object.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)
	}

	if (!(await isChecker(db, { workspaceId: object.workspaceId, actorId }))) {
		return c.json(
			createApiError(
				'FORBIDDEN',
				'Only the workspace checker can submit a check result.',
				undefined,
				'A person approves the exact text instead, or an admin gives an agent the checker role.',
			),
			403,
		)
	}
	if (object.createdBy === actorId) {
		return c.json(
			createApiError(
				'FORBIDDEN',
				'You wrote this draft, so you cannot check it. Another checker has to.',
			),
			403,
		)
	}

	const preview = buildObjectPreview(object)
	if (!preview) {
		return c.json(
			createApiError('BAD_REQUEST', 'This object is not a draft an integration can send.'),
			400,
		)
	}
	if (body.content_hash !== preview.content_hash) {
		return c.json(
			createApiError(
				'CONFLICT',
				'The draft changed after you read it. Read it again and check the new text.',
			),
			409,
		)
	}
	const invalid = explainInvalidLines(body.checks)
	if (invalid) return c.json(createApiError('BAD_REQUEST', invalid), 400)

	const stored = await recordCheckResult(db, {
		workspaceId: object.workspaceId,
		objectId: object.id,
		contentHash: preview.content_hash,
		currentHash: preview.content_hash,
		kind: preview.kind,
		checkerActorId: actorId,
		authorActorId: object.createdBy,
		lines: body.checks,
	})
	return c.json({ result_id: stored.id, verdict: stored.verdict, checks: stored.lines }, 200)
})

export default app
