import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	MANDATE_ACTION_TYPES,
	MANDATE_AUDIENCES,
	MANDATE_INITIATORS,
	MANDATE_TIERS,
} from '@maskin/shared'
import { CLIENT_SOURCE_HEADER } from '../lib/analytics/knowledge-events'
import { capturePosthogEvent } from '../lib/analytics/posthog'
import { createApiError, validationFailureHook } from '../lib/errors'
import {
	approveToolChanges,
	flagTools,
	liftFlags,
	trustToolServer,
} from '../lib/integrations/tool-changes'
import { answerHeldCall, listOpenHolds } from '../lib/mandates/answer-hold'
import { buildGrantsPage } from '../lib/mandates/grants-page'
import { OldTablesReadOnly } from '../lib/mandates/moved-marker'
import { buildMandatesOverview } from '../lib/mandates/overview'
import { previewRowEdit } from '../lib/mandates/replay'
import {
	MandateWriteRefused,
	loadMandateRows,
	removeMandateRow,
	setMandateRow,
} from '../lib/mandates/rows'
import { buildWhoMay } from '../lib/mandates/who-may'
import { errorSchema } from '../lib/openapi-schemas'
import { isWorkspaceHumanAdminOrOwner, isWorkspaceMember } from '../lib/workspace-auth'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType?: string
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const rowSchema = z.object({
	agent_id: z.string().uuid().nullable().optional(),
	kind: z.string().min(1).max(120),
	audience: z.enum(MANDATE_AUDIENCES).nullable().optional(),
	initiator: z.enum(MANDATE_INITIATORS).nullable().optional(),
	tier: z.enum(MANDATE_TIERS),
	max_amount: z.number().positive().nullable().optional(),
	max_per_day: z.number().int().positive().nullable().optional(),
	action_types: z
		.array(z.enum(MANDATE_ACTION_TYPES))
		.min(1)
		.max(MANDATE_ACTION_TYPES.length)
		.nullable()
		.optional(),
	source: z.enum(['person', 'earned']).optional(),
	hold_until_digest: z.boolean().optional(),
})

const previewSchema = z.object({
	agent_id: z.string().uuid().nullable().optional(),
	kind: z.string().min(1).max(120),
	audience: z.enum(MANDATE_AUDIENCES).nullable().optional(),
	initiator: z.enum(MANDATE_INITIATORS).nullable().optional(),
	tier: z.enum(MANDATE_TIERS),
	max_amount: z.number().positive().nullable().optional(),
	max_per_day: z.number().int().positive().nullable().optional(),
	action_types: z
		.array(z.enum(MANDATE_ACTION_TYPES))
		.min(1)
		.max(MANDATE_ACTION_TYPES.length)
		.nullable()
		.optional(),
})

/**
 * GET /api/mandates/overview
 *
 * Everything the one autonomy page shows: the ladder per tool group and agent, every exception
 * row with its effective answer and source, the floors, the checker's agreement per kind, the
 * standing-rule offers, the pilot cap and the named limits. Reads only. Any member may read it;
 * can_edit says whether this caller may change a row.
 */
app.get('/overview', async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	const actorId = c.get('actorId')
	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}
	return c.json(await buildMandatesOverview(db, workspaceId, actorId))
})

/**
 * GET /api/mandates/grants-page
 *
 * Everything the one access page shows: the agents, the connected things an agent may use, one
 * grant (a rung) per agent and thing, and the floors. Each rung is read the way the gate reads it.
 * Reads only. Any member may read it; canEdit says whether this caller may change a rung.
 */
app.get('/grants-page', async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	const actorId = c.get('actorId')
	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}
	const agentId = z.string().uuid().safeParse(c.req.query('agent_id'))
	return c.json(
		await buildGrantsPage(db, workspaceId, actorId, agentId.success ? agentId.data : undefined),
	)
})

/**
 * GET /api/mandates/holds
 *
 * The calls waiting for a person, as JSON for a host that shows the card itself (the outside host
 * of the access page). Optional agent_id narrows it to one agent. Reads only. Any member may read.
 */
app.get('/holds', async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	if (!(await isWorkspaceMember(db, c.get('actorId'), workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}
	const agentId = z.string().uuid().safeParse(c.req.query('agent_id'))
	return c.json({
		holds: await listOpenHolds(db, {
			workspaceId,
			agentId: agentId.success ? agentId.data : null,
		}),
	})
})

const answerHoldRoute = createRoute({
	method: 'post',
	path: '/holds/{id}/answer',
	'x-viewer-policy': 'writer',
	tags: ['Mandates'],
	summary: 'Answer a held call',
	description:
		'A person approves or rejects the exact call a card holds, from a host outside Maskin. make_automatic also makes this kind of call automatic for the agent, in the same transaction: both happen or neither. A person only, and only a human admin or owner may make a call automatic. The host sends its request id as the Idempotency-Key header, so a retry answers once.',
	request: {
		params: z.object({ id: z.string().regex(/^\d{1,18}$/) }),
		body: {
			content: {
				'application/json': {
					schema: z.object({
						answer: z.enum(['approve', 'reject']),
						make_automatic: z.boolean().optional(),
					}),
				},
			},
			required: true,
		},
	},
	responses: {
		200: {
			description: 'Answered',
			content: {
				'application/json': {
					schema: z.object({
						answer: z.enum(['approve', 'reject']),
						automatic: z.boolean(),
					}),
				},
			},
		},
		400: { description: 'Bad request', content: { 'application/json': { schema: errorSchema } } },
		403: { description: 'A person only', content: { 'application/json': { schema: errorSchema } } },
		404: { description: 'No such card', content: { 'application/json': { schema: errorSchema } } },
		409: {
			description: 'Already answered',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(answerHoldRoute, async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	const actorId = c.get('actorId')
	// Only a person's own client answers a card: an agent, or a tool call made on a person's behalf
	// through the MCP, decides nothing (the same rule as a reply on the card).
	if (c.get('actorType') === 'agent' || c.req.header(CLIENT_SOURCE_HEADER) === 'mcp') {
		return c.json(createApiError('FORBIDDEN', 'Only a person can answer a held call.'), 403)
	}
	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}
	const { id } = c.req.valid('param')
	const body = c.req.valid('json')
	try {
		const result = await answerHeldCall(db, {
			workspaceId,
			approverId: actorId,
			cardEventId: Number(id),
			answer: body.answer,
			makeAutomatic: body.make_automatic,
		})
		if (result.ok) return c.json({ answer: result.answer, automatic: result.automatic }, 200)
		if (result.reason === 'not_found') {
			return c.json(createApiError('NOT_FOUND', result.message), 404)
		}
		if (result.reason === 'already_answered') {
			return c.json(createApiError('CONFLICT', result.message), 409)
		}
		return c.json(createApiError('BAD_REQUEST', result.message), 400)
	} catch (err) {
		if (err instanceof MandateWriteRefused) {
			return c.json(createApiError('FORBIDDEN', err.message), 403)
		}
		throw err
	}
})

/**
 * GET /api/mandates/who-may?thing=<integration id>
 *
 * The Who may sheet for one thing: for each capability it covers, the rules that narrow it, each
 * with its scope (agent or every agent, audience, who started the run), its caps and the sentence
 * the For You card uses. Reads only. Any member may read it; canEdit says whether this caller may
 * change a rule.
 */
app.get('/who-may', async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	const thing = c.req.query('thing')
	if (!thing || !z.string().uuid().safeParse(thing).success) {
		return c.json(createApiError('BAD_REQUEST', 'thing must be an integration id'), 400)
	}
	const actorId = c.get('actorId')
	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}
	const sheet = await buildWhoMay(db, workspaceId, actorId, thing)
	if (!sheet) return c.json(createApiError('NOT_FOUND', 'No such thing'), 404)
	return c.json(sheet)
})

const approveToolChangesRoute = createRoute({
	method: 'post',
	path: '/tools/{id}/approve-changes',
	'x-viewer-policy': 'writer',
	tags: ['Mandates'],
	summary: 'Approve the changed tools of one tool server',
	description:
		'The server is probed again with its own saved headers. What it lists now becomes the new baseline (not necessarily what the person saw listed) and the "changed since you approved it" mark is cleared. Only a human admin or owner. It never changes a rung: Keep on Ask is simply not tapping this.',
	request: { params: z.object({ id: z.string().uuid() }) },
	responses: {
		200: {
			description: 'Approved',
			content: { 'application/json': { schema: z.object({ cleared: z.array(z.string()) }) } },
		},
		400: {
			description: 'Could not approve',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: { description: 'A person only', content: { 'application/json': { schema: errorSchema } } },
		404: {
			description: 'No such tool server',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(approveToolChangesRoute, async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	const { id } = c.req.valid('param')
	const actorId = c.get('actorId')
	if (!(await isWorkspaceHumanAdminOrOwner(db, actorId, workspaceId))) {
		return c.json(createApiError('FORBIDDEN', 'Only a person who is an admin or owner'), 403)
	}
	const result = await approveToolChanges(db, { workspaceId, integrationId: id, callerId: actorId })
	if (!result.ok) {
		const notFound = result.reason === 'Tool server not found'
		return notFound
			? c.json(createApiError('NOT_FOUND', result.reason), 404)
			: c.json(createApiError('BAD_REQUEST', result.reason), 400)
	}
	return c.json({ cleared: result.cleared }, 200)
})

const trustToolServerRoute = createRoute({
	method: 'post',
	path: '/tools/{id}/trust',
	'x-viewer-policy': 'writer',
	tags: ['Mandates'],
	summary: 'Trust a tool server as it is now',
	description:
		'Stores the pin of every tool the server lists now (a hash and the text it came from) and who trusted it and when. A server that runs in the agent container is trusted by its exact command, and only when that command names one version. Only a human admin or owner. Nothing becomes trusted from what an agent read.',
	request: { params: z.object({ id: z.string().uuid() }) },
	responses: {
		200: {
			description: 'Trusted',
			content: { 'application/json': { schema: z.object({ ok: z.literal(true) }) } },
		},
		400: {
			description: 'Could not do it',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description: 'A person only',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'No such tool server',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(trustToolServerRoute, async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	const { id } = c.req.valid('param')
	const actorId = c.get('actorId')
	if (!(await isWorkspaceHumanAdminOrOwner(db, actorId, workspaceId))) {
		return c.json(createApiError('FORBIDDEN', 'Only a person who is an admin or owner'), 403)
	}
	const result = await trustToolServer(db, { workspaceId, integrationId: id, callerId: actorId })
	if (!result.ok) {
		return result.reason === 'Tool server not found'
			? c.json(createApiError('NOT_FOUND', result.reason), 404)
			: c.json(createApiError('BAD_REQUEST', result.reason), 400)
	}
	return c.json({ ok: true as const }, 200)
})

const toolNamesBody = z.object({ tools: z.array(z.string().min(1).max(200)).max(500).optional() })

const flagToolsRoute = createRoute({
	method: 'post',
	path: '/tools/{id}/flag',
	'x-viewer-policy': 'writer',
	tags: ['Mandates'],
	summary: 'Flag tools of a tool server',
	description:
		'A flagged tool is blocked at every access level and stays blocked until a person lifts the flag. A server that runs in the agent container is flagged whole. Only a human admin or owner.',
	request: {
		params: z.object({ id: z.string().uuid() }),
		body: { content: { 'application/json': { schema: toolNamesBody } }, required: true },
	},
	responses: {
		200: {
			description: 'Flagged',
			content: { 'application/json': { schema: z.object({ flagged: z.array(z.string()) }) } },
		},
		400: {
			description: 'Could not do it',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description: 'A person only',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'No such tool server',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(flagToolsRoute, async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	const { id } = c.req.valid('param')
	const { tools } = c.req.valid('json')
	const actorId = c.get('actorId')
	if (!(await isWorkspaceHumanAdminOrOwner(db, actorId, workspaceId))) {
		return c.json(createApiError('FORBIDDEN', 'Only a person who is an admin or owner'), 403)
	}
	const result = await flagTools(db, { workspaceId, integrationId: id, actorId, names: tools })
	if (!result.ok) {
		return result.reason === 'Tool server not found'
			? c.json(createApiError('NOT_FOUND', result.reason), 404)
			: c.json(createApiError('BAD_REQUEST', result.reason), 400)
	}
	return c.json({ flagged: result.flagged }, 200)
})

const liftFlagsRoute = createRoute({
	method: 'post',
	path: '/tools/{id}/lift-flag',
	'x-viewer-policy': 'writer',
	tags: ['Mandates'],
	summary: 'Lift the flag on tools of a tool server',
	description:
		'Only a human admin or owner. It does not approve: a tool that had changed stays paused until its change is approved.',
	request: {
		params: z.object({ id: z.string().uuid() }),
		body: { content: { 'application/json': { schema: toolNamesBody } }, required: true },
	},
	responses: {
		200: {
			description: 'Lifted',
			content: { 'application/json': { schema: z.object({ lifted: z.array(z.string()) }) } },
		},
		400: {
			description: 'Could not do it',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description: 'A person only',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'No such tool server',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(liftFlagsRoute, async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	const { id } = c.req.valid('param')
	const { tools } = c.req.valid('json')
	const actorId = c.get('actorId')
	if (!(await isWorkspaceHumanAdminOrOwner(db, actorId, workspaceId))) {
		return c.json(createApiError('FORBIDDEN', 'Only a person who is an admin or owner'), 403)
	}
	const result = await liftFlags(db, { workspaceId, integrationId: id, actorId, names: tools })
	if (!result.ok) return c.json(createApiError('BAD_REQUEST', result.reason), 400)
	return c.json({ lifted: result.lifted }, 200)
})

const setRowRoute = createRoute({
	method: 'post',
	path: '/rows',
	'x-viewer-policy': 'writer',
	tags: ['Mandates'],
	summary: 'Set one exception row',
	description:
		'Sets one rule for an agent, kind, audience or initiator. Only a human admin or owner; a second write for the same scope replaces the first. source earned is the one tap on the standing-rule offer.',
	request: { body: { content: { 'application/json': { schema: rowSchema } }, required: true } },
	responses: {
		201: {
			description: 'Saved',
			content: {
				'application/json': { schema: z.object({ id: z.string().uuid() }) },
			},
		},
		400: { description: 'Bad row', content: { 'application/json': { schema: errorSchema } } },
		403: { description: 'A person only', content: { 'application/json': { schema: errorSchema } } },
		409: {
			description: 'Moved to grants',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(setRowRoute, async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	const body = c.req.valid('json')
	try {
		const before = (await loadMandateRows(db, workspaceId)).find(
			(r) =>
				r.kind === body.kind &&
				r.agentId === (body.agent_id ?? null) &&
				r.audience === (body.audience ?? null) &&
				r.initiator === (body.initiator ?? null),
		)
		const id = await setMandateRow(db, {
			workspaceId,
			actorId: c.get('actorId'),
			agentId: body.agent_id ?? null,
			kind: body.kind,
			audience: body.audience ?? null,
			initiator: body.initiator ?? null,
			tier: body.tier,
			maxAmount: body.max_amount ?? null,
			maxPerDay: body.max_per_day ?? null,
			actionTypes: body.action_types,
			source: body.source,
			holdUntilDigest: body.hold_until_digest,
		})
		// One rung change, ids and counts only: no names, no text. Not sent when nothing moved.
		if (before?.tier !== body.tier) {
			void capturePosthogEvent('grant_changed', c.get('actorId'), {
				workspace_id: workspaceId,
				agent_id: body.agent_id ?? null,
				capability: body.kind,
				old_rung: before?.tier ?? null,
				new_rung: body.tier,
			})
		}
		return c.json({ id }, 201)
	} catch (err) {
		if (err instanceof MandateWriteRefused) {
			return c.json(createApiError('FORBIDDEN', err.message), 403)
		}
		if (err instanceof OldTablesReadOnly) {
			return c.json(createApiError('CONFLICT', err.message), 409)
		}
		throw err
	}
})

const revokeRowRoute = createRoute({
	method: 'delete',
	path: '/rows/{id}',
	'x-viewer-policy': 'writer',
	tags: ['Mandates'],
	summary: 'Revoke one exception row',
	description:
		'Removes the rule. A human admin or owner only. The next action runs with the group level alone, so this can only loosen what the row held.',
	request: { params: z.object({ id: z.string().uuid() }) },
	responses: {
		200: {
			description: 'Revoked',
			content: { 'application/json': { schema: z.object({ ok: z.literal(true) }) } },
		},
		400: { description: 'Bad request', content: { 'application/json': { schema: errorSchema } } },
		403: { description: 'A person only', content: { 'application/json': { schema: errorSchema } } },
		404: { description: 'No such rule', content: { 'application/json': { schema: errorSchema } } },
		409: {
			description: 'Moved to grants',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(revokeRowRoute, async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	const { id } = c.req.valid('param')
	try {
		const before = (await loadMandateRows(db, workspaceId)).find((r) => r.id === id)
		const removed = await removeMandateRow(db, {
			workspaceId,
			rowId: id,
			actorId: c.get('actorId'),
		})
		if (!removed) return c.json(createApiError('NOT_FOUND', 'No such rule.'), 404)
		if (before) {
			void capturePosthogEvent('grant_changed', c.get('actorId'), {
				workspace_id: workspaceId,
				agent_id: before.agentId,
				capability: before.kind,
				old_rung: before.tier,
				new_rung: null,
			})
		}
		return c.json({ ok: true as const }, 200)
	} catch (err) {
		if (err instanceof MandateWriteRefused) {
			return c.json(createApiError('FORBIDDEN', err.message), 403)
		}
		if (err instanceof OldTablesReadOnly) {
			return c.json(createApiError('CONFLICT', err.message), 409)
		}
		throw err
	}
})

const previewRoute = createRoute({
	method: 'post',
	path: '/replay-preview',
	'x-viewer-policy': 'writer',
	tags: ['Mandates'],
	summary: 'Replay an edited row against the last 30 decisions',
	description:
		'Reads only: the last 30 decisions of the kind, run against today’s rows with the edited row in place, and how many would go another way. Nothing is written, sent or released, and the checker is not called.',
	request: {
		body: { content: { 'application/json': { schema: previewSchema } }, required: true },
	},
	responses: {
		200: {
			description: 'The comparison',
			content: {
				'application/json': {
					schema: z.object({
						examined: z.number(),
						changed: z.number(),
						examples: z.array(
							z.object({
								eventId: z.number(),
								thenOutcome: z.string(),
								nowOutcome: z.string(),
								summary: z.string(),
							}),
						),
						summary: z.string(),
					}),
				},
			},
		},
		400: { description: 'Bad row', content: { 'application/json': { schema: errorSchema } } },
		403: { description: 'A person only', content: { 'application/json': { schema: errorSchema } } },
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
	},
})

app.openapi(previewRoute, async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	const actorId = c.get('actorId')
	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}
	if (!(await isWorkspaceHumanAdminOrOwner(db, actorId, workspaceId))) {
		return c.json(
			createApiError('FORBIDDEN', 'Only a human admin or owner can preview a rule change.'),
			403,
		)
	}
	const body = c.req.valid('json')
	const result = await previewRowEdit(db, {
		workspaceId,
		row: {
			agentId: body.agent_id ?? null,
			kind: body.kind,
			audience: body.audience ?? null,
			initiator: body.initiator ?? null,
			tier: body.tier,
			maxAmount: body.max_amount ?? null,
			maxPerDay: body.max_per_day ?? null,
			actionTypes: body.action_types ?? null,
		},
	})
	return c.json(result, 200)
})

export default app
