import { OpenAPIHono, createRoute } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { startCallResultSchema, startCallSchema } from '@maskin/shared'
import { createApiError, validationFailureHook } from '../lib/errors'
import { ScopeDeniedError } from '../lib/integrations/errors'
import { logger } from '../lib/logger'
import { errorSchema, workspaceIdHeader } from '../lib/openapi-schemas'
import { startCall } from '../lib/start-call'
import { TelnyxApiError } from '../lib/telnyx-recordings'
import { assertWorkspaceWriterRole } from '../lib/workspace-auth'

type Env = {
	Variables: {
		db: Database
		actorId: string
		workspaceRole?: string
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const startRoute = createRoute({
	method: 'post',
	path: '/start',
	'x-viewer-policy': 'writer',
	tags: ['Calls'],
	summary: 'Place a call for a call task, unless today or the planned day is a no-call day',
	description:
		'The one step that places a phone call. It refuses on a no-call day (the list lives in the app), then checks the call task, reads the Telnyx key as the caller and starts the call. A refusal is a 409 and is recorded on the task.',
	request: {
		headers: workspaceIdHeader,
		body: { content: { 'application/json': { schema: startCallSchema } }, required: true },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: startCallResultSchema } },
			description: 'The call was started',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'The caller has no access to the Telnyx key',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'No such call task, or no Telnyx key in the Keychain',
		},
		409: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Refused: a no-call day',
		},
		502: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Telnyx refused or could not be reached',
		},
	},
})

app.openapi(startRoute, async (c) => {
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const input = c.req.valid('json')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	try {
		const result = await startCall(db, { workspaceId, actorId: c.get('actorId'), input })
		if (result.ok) {
			return c.json({ call_sid: result.call.callSid, status: result.call.status }, 200)
		}
		if (result.kind === 'no_call_day') {
			return c.json(createApiError('CONFLICT', result.message), 409)
		}
		if (result.kind === 'task_not_found') {
			return c.json(
				createApiError('NOT_FOUND', 'No call task with that id in this workspace.'),
				404,
			)
		}
		return c.json(createApiError('NOT_FOUND', 'No active Telnyx key in the Keychain.'), 404)
	} catch (err) {
		if (err instanceof ScopeDeniedError) {
			return c.json(createApiError('FORBIDDEN', 'You have no access to the Telnyx key.'), 403)
		}
		if (err instanceof TelnyxApiError) {
			logger.error('Start call: Telnyx refused', { status: err.status })
			return c.json(createApiError('INTERNAL_ERROR', err.message), 502)
		}
		throw err
	}
})

export default app
