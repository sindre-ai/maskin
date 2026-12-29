import { OpenAPIHono, createRoute } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { reportWorkResponseSchema, reportWorkSchema } from '@maskin/shared'
import { createApiError, validationFailureHook } from '../lib/errors'
import { errorSchema } from '../lib/openapi-schemas'
import { saveWorkProgress } from '../lib/work-report'

/**
 * report_work: an agent writes the progress note on its own attempt (what is done, what is left,
 * the branch and files, its own verdict). The attempt is the caller's session, read from
 * X-Maskin-Session-Id, so the route takes no id. See lib/work-report.ts.
 */

type Env = {
	Variables: {
		db: Database
		actorId: string
		maskinSessionId?: string
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const reportRoute = createRoute({
	method: 'post',
	path: '/report',
	'x-viewer-policy': 'writer',
	tags: ['Work'],
	summary: 'Write the progress note on your own attempt',
	description:
		'Stores what the calling agent says is done and left, its branch and files, and its own verdict (done, continue, blocked) on the work item its session carries. A later call changes only the fields it sends. Only works from inside a session. Nothing is stored, and nothing fails, when the session has no work item.',
	request: {
		body: { content: { 'application/json': { schema: reportWorkSchema } } },
	},
	responses: {
		200: {
			description: 'Whether a note was stored',
			content: { 'application/json': { schema: reportWorkResponseSchema } },
		},
		400: {
			description: 'Not called from inside a session',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(reportRoute, async (c) => {
	const sessionId = c.get('maskinSessionId')
	if (!sessionId) {
		return c.json(
			createApiError('BAD_REQUEST', 'report_work only works from inside a running session'),
			400,
		)
	}
	const result = await saveWorkProgress(c.get('db'), {
		sessionId,
		actorId: c.get('actorId'),
		input: c.req.valid('json'),
	})
	if (!result.recorded) return c.json({ recorded: false, reason: result.reason }, 200)
	return c.json({ recorded: true, work_item_id: result.workItemId }, 200)
})

export default app
