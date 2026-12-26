import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { objects, triggers } from '@maskin/db/schema'
import {
	batchWindowError,
	configSchemaForType,
	createTriggerSchema,
	itemDriverTargetError,
	updateTriggerSchema,
	usesItemDriverTarget,
} from '@maskin/shared'
import { Cron } from 'croner'
import { and, asc, count, desc, eq, getTableColumns, sql } from 'drizzle-orm'
import {
	checkAgentModelForWorkspace,
	listRunnableModelsForWorkspace,
} from '../lib/agent-model-check'
import { trackLockSet } from '../lib/analytics/edit-lock-events'
import { CLIENT_SOURCE_HEADER, resolveCreatedVia } from '../lib/analytics/knowledge-events'
import { trackTriggerCreated } from '../lib/analytics/trigger-created-event'
import {
	detectSuspiciousFilterEntries,
	trackTriggerConfigSuspicious,
} from '../lib/analytics/trigger-matcher-events'
import {
	buildCreatedAtCursorConditions,
	msCreatedAt,
	useKeysetSeek,
} from '../lib/cursor-pagination'
import { guardEdit } from '../lib/edit-lock'
import { createApiError, validationFailureHook } from '../lib/errors'
import { recordEvent, recordEvents } from '../lib/events/record-event'
import {
	errorSchema,
	idParamSchema,
	triggerResponseSchema,
	workspaceIdHeader,
} from '../lib/openapi-schemas'
import { type ApplyResult, proposeChange, voidPendingIfStale } from '../lib/pending-item-changes'
import { serialize, serializeArray } from '../lib/serialize'
import { moveToTrash } from '../lib/trash'
import { stampEnabledChange } from '../lib/trigger-enabled-change'
import { buildTriggerMetadataUpdate } from '../lib/trigger-metadata'
import {
	fetchActiveBackoff,
	fetchLastRunAt,
	fetchRegistrationFailures,
	triggerSearchCondition,
} from '../lib/trigger-queries'
import { assertWorkspaceWriterRole, isWorkspaceWriter } from '../lib/workspace-auth'
import { assertInWorkspace } from '../lib/workspace-scope'
import { assertScheduledWorkWithinCap } from '../services/self-start-limits'
import { extractSlackChannelIds, runSlackTriggerSetup } from '../services/slack-trigger-setup'

type Env = {
	Variables: {
		db: Database
		actorId: string
		/** Caller's role in the X-Workspace-Id workspace, set by authMiddleware. */
		workspaceRole?: string
		actorType: string
		/** Set by app-factory when the request carried a well-formed `X-Maskin-Session-Id` header. */
		maskinSessionId?: string
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

// The model route is stamped on the session at dispatch (from the target agent
// and workspace settings), never read from the trigger. The config schemas
// strip unknown keys, so without this check a caller who sends one of these
// gets a 200 and the field silently vanishes. Read from the raw request body:
// by the time the handler runs, `c.req.valid('json')` has already dropped them.
const MODEL_ROUTE_CONFIG_KEYS = ['llm_route', 'llm_oauth_slot'] as const

async function findModelRouteKeyInConfig(c: {
	req: { json: () => Promise<unknown> }
}): Promise<string | undefined> {
	const raw = (await c.req.json()) as { config?: unknown } | null
	const config = raw?.config
	if (typeof config !== 'object' || config === null) return undefined
	return MODEL_ROUTE_CONFIG_KEYS.find((key) => key in config)
}

// Same reason for the item's driver: a cron or reminder config that sends
// `target` would otherwise have it stripped and be saved as if it never asked.
async function readRawConfig(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
	return ((await c.req.json()) as { config?: unknown } | null)?.config
}

/** The model asked for in a trigger config, or undefined when it names none. */
function configModel(config: unknown): string | undefined {
	const model = (config as { model?: unknown } | null | undefined)?.model
	return typeof model === 'string' && model.trim() ? model.trim() : undefined
}

/**
 * Why this workspace cannot run the trigger's model, as a 400, or null when it can (or none is
 * set). A model the workspace cannot run is refused now rather than saved and ignored at fire
 * time. Only a changed model is judged, so a stored one is never re-checked on an unrelated edit.
 */
async function triggerModelRefusal(
	db: Database,
	workspaceId: string,
	config: unknown,
	storedConfig?: unknown,
) {
	const refusal = await checkAgentModelForWorkspace(db, {
		workspaceId,
		model: configModel(config),
		storedModel: configModel(storedConfig),
		hasAgentKey: false,
	})
	if (!refusal) return null
	return createApiError('BAD_REQUEST', refusal, [{ field: 'config.model', message: refusal }])
}

function modelRouteConfigError(key: string) {
	return createApiError(
		'VALIDATION_ERROR',
		`config.${key} is not a trigger setting: the model route is resolved at dispatch from the target agent and workspace settings`,
	)
}

/**
 * Kick off the Slack trigger setup service after the DB commit — never inside
 * the transaction (spec §2). `row.type !== 'event'` excludes cron and reminder
 * triggers; `extractSlackChannelIds` returning an empty array excludes every
 * other event trigger, since only Slack ones carry `event.channel` /
 * `event.item.channel` conditions.
 *
 * The one case where an empty channel list still runs: a trigger that already
 * has `metadata.slack_setup`. That is a Slack trigger whose last channel was
 * just removed, and the service needs to run to clear the outcomes the form
 * would otherwise keep showing.
 */
/**
 * Write-time warning for filters whose values the matcher will never resolve
 * (a non-array object, or `null`). Emits one `trigger_config_suspicious`
 * PostHog row per suspicious entry so bet #8's dashboard catches bad configs
 * at save time instead of after they sit dead in the runtime. Non-blocking on
 * purpose — `triggers.config` is `jsonb` and hard-rejecting on save could
 * strand triggers whose author already relied on the config being writable
 * (tech spec §2.3, last paragraph). Fire-and-forget: the PostHog helper
 * swallows its own errors, so a rejected promise here would be a code bug.
 */
function warnOnSuspiciousFilter(
	actorId: string,
	row: { id: string; workspaceId: string; config: unknown },
): void {
	const config = row.config as { filter?: Record<string, unknown> } | null
	const filter = config?.filter
	if (!filter) return
	for (const entry of detectSuspiciousFilterEntries(filter)) {
		void trackTriggerConfigSuspicious({
			workspaceId: row.workspaceId,
			triggerId: row.id,
			actorId,
			filterKey: entry.key,
			filterShape: entry.shape,
		})
	}
}

function kickOffSlackSetup(
	db: Database,
	actorId: string,
	row: {
		id: string
		workspaceId: string
		name: string
		type: string
		config: unknown
		metadata?: unknown
	},
): void {
	if (row.type !== 'event') return
	const channelIds = extractSlackChannelIds(row.config as Record<string, unknown> | null)
	const hasStaleSetup =
		(row.metadata as Record<string, unknown> | null | undefined)?.slack_setup !== undefined
	if (channelIds.length === 0 && !hasStaleSetup) return
	// Fire-and-forget — the route response is what the frontend awaits, not the
	// setup outcome. `runSlackTriggerSetup` swallows its own errors so a
	// rejected promise here would be a runtime bug, not a Slack API failure.
	void runSlackTriggerSetup(db, {
		triggerId: row.id,
		workspaceId: row.workspaceId,
		channelIds,
		triggerName: row.name,
		actorId,
	})
}

// POST /api/triggers
const createTriggerRoute = createRoute({
	method: 'post',
	path: '/',
	'x-viewer-policy': 'writer',
	tags: ['triggers'],
	summary: 'Create a trigger',
	request: {
		headers: workspaceIdHeader,
		body: {
			content: {
				'application/json': {
					schema: createTriggerSchema,
				},
			},
		},
	},
	responses: {
		201: {
			description: 'Trigger created',
			content: { 'application/json': { schema: triggerResponseSchema } },
		},
		400: {
			description: 'Missing workspace ID',
			content: { 'application/json': { schema: errorSchema } },
		},
		500: {
			description: 'Internal server error',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(createTriggerRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))

	const body = c.req.valid('json')

	const modelRouteKey = await findModelRouteKeyInConfig(c)
	if (modelRouteKey) return c.json(modelRouteConfigError(modelRouteKey), 400)

	const modelError = await triggerModelRefusal(db, workspaceId, body.config)
	if (modelError) return c.json(modelError, 400)

	// Validate cron expression eagerly so users get immediate feedback
	if (body.type === 'cron') {
		try {
			new Cron(body.config.expression, { maxRuns: 0 })
		} catch {
			return c.json(createApiError('VALIDATION_ERROR', 'Invalid cron expression'), 400)
		}
	}

	const rawConfig = await readRawConfig(c)
	const itemDriverError = itemDriverTargetError(body.type, rawConfig)
	if (itemDriverError) return c.json(createApiError('VALIDATION_ERROR', itemDriverError), 400)
	const batchError = batchWindowError(body.type, rawConfig)
	if (batchError) return c.json(createApiError('VALIDATION_ERROR', batchError), 400)
	// A trigger that starts the item's driver has no fixed agent; the column still
	// needs an actor, so it keeps the caller as a placeholder the runner ignores.
	const targetActorId = usesItemDriverTarget(body.config) ? actorId : body.target_actor_id
	if (!targetActorId) {
		return c.json(
			createApiError(
				'VALIDATION_ERROR',
				"target_actor_id is required unless config.target is 'item_driver'",
			),
			400,
		)
	}

	// The trigger starts its target agent on every fire, so the agent has to be a
	// member of this workspace.
	await assertInWorkspace(db, workspaceId, { actors: [targetActorId] })

	// A run an agent started for itself may leave only a few new triggers waiting.
	const { createdFromStartReason } =
		c.get('actorType') === 'human'
			? { createdFromStartReason: null }
			: await assertScheduledWorkWithinCap(db, {
					workspaceId,
					actorId,
					sessionId: c.get('maskinSessionId'),
				})

	const created = await db.transaction(async (tx) => {
		const [row] = await tx
			.insert(triggers)
			.values({
				...(body.id && { id: body.id }),
				workspaceId,
				name: body.name,
				type: body.type,
				config: body.config,
				actionPrompt: body.action_prompt,
				targetActorId,
				enabled: body.enabled,
				createdBy: actorId,
			})
			.returning()

		if (!row) throw new Error('Failed to create trigger')

		await recordEvent(tx, {
			workspaceId,
			actorId,
			action: 'created',
			entityType: 'trigger',
			entityId: row.id,
			data: {
				trigger_name: row.name,
				type: row.type,
				...(createdFromStartReason ? { created_from_start_reason: createdFromStartReason } : {}),
			},
		})

		return row
	})

	// Post-commit — the transaction is done, the row exists. Kick off the
	// Slack setup service (join channels + post confirmations) if the trigger
	// is Slack-shaped. Never blocks the response.
	kickOffSlackSetup(db, actorId, created)
	// Emit `trigger_config_suspicious` for any filter entry whose value is a
	// non-array object or `null` — matcher will never resolve those.
	warnOnSuspiciousFilter(actorId, created)
	void trackTriggerCreated({
		workspaceId,
		actorId,
		actorType: c.get('actorType'),
		triggerId: created.id,
		triggerType: created.type,
		createdVia: resolveCreatedVia(c.req.header(CLIENT_SOURCE_HEADER), c.get('actorType')),
	})

	return c.json(serialize(created) as z.infer<typeof triggerResponseSchema>, 201)
})

// Pagination is opt-in: when `limit`/`offset` are absent, the endpoint returns
// every trigger (preserving the historical frontend behaviour). When `limit`
// is present, the result is capped at min(limit, 100) and `X-Total-Count`
// surfaces the real total so MCP/widget callers can render an accurate
// `+N more` footer without changing the array body shape.
const listTriggersQuerySchema = z.object({
	limit: z.coerce.number().int().min(1).max(100).optional(),
	offset: z.coerce.number().int().min(0).optional(),
	order: z.enum(['asc', 'desc']).optional(),
	// Snapshot-consistent cursor pagination — mirrors `objectQuerySchema`.
	snapshot_at: z.string().datetime().optional(),
	cursor_created_at: z.string().datetime().optional(),
	cursor_id: z.string().uuid().optional(),
	// Filters combine with AND and apply to the rows and to X-Total-Count alike.
	target_actor_id: z.string().uuid().optional(),
	enabled: z.enum(['true', 'false']).optional(),
	// Case-insensitive words, each of which must match the name, agent name or id,
	// kind, status, schedule or a loop name. Never the prompt.
	q: z.string().trim().min(1).max(200).optional(),
	// Adds `lastRunAt` to each row. Off by default: it is one extra query.
	include_last_run: z.enum(['true', 'false']).optional(),
	// Cuts each `actionPrompt` to its first PROMPT_PREVIEW_CHARS characters. Off by default. A
	// workspace's prompts can run to megabytes, and a list that only names triggers (the flow
	// pages) has no use for them. Never send a previewed row back to PATCH.
	prompt_preview: z.enum(['true', 'false']).optional(),
})

/** How much of a prompt `prompt_preview` keeps: enough for the first line a flow step shows. */
const PROMPT_PREVIEW_CHARS = 200

// GET /api/triggers
const listTriggersRoute = createRoute({
	method: 'get',
	path: '/',
	tags: ['triggers'],
	summary: 'List triggers in workspace',
	request: {
		headers: workspaceIdHeader,
		query: listTriggersQuerySchema,
	},
	responses: {
		200: {
			description: 'List of triggers',
			content: { 'application/json': { schema: z.array(triggerResponseSchema) } },
			headers: z.object({
				'x-total-count': z
					.string()
					.describe('Total trigger count for this workspace, ignoring limit/offset'),
			}),
		},
		400: {
			description: 'Missing workspace ID',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(listTriggersRoute, (async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const query = c.req.valid('query')
	const { limit, offset } = query

	const filterConditions = [eq(triggers.workspaceId, workspaceId)]
	if (query.target_actor_id)
		filterConditions.push(eq(triggers.targetActorId, query.target_actor_id))
	if (query.enabled) filterConditions.push(eq(triggers.enabled, query.enabled === 'true'))
	const searchCondition = query.q ? triggerSearchCondition(query.q) : undefined
	if (searchCondition) filterConditions.push(searchCondition)

	const withLastRun = async <T extends { id: string }>(rows: T[]) => {
		if (query.include_last_run !== 'true') return rows
		const ids = rows.map((r) => r.id)
		const [lastRun, backoff, registrationFailure] = await Promise.all([
			fetchLastRunAt(db, workspaceId, ids),
			fetchActiveBackoff(db, ids),
			fetchRegistrationFailures(db, workspaceId, ids),
		])
		return rows.map((r) => ({
			...r,
			lastRunAt: lastRun.get(r.id) ?? null,
			backoff: backoff.get(r.id) ?? null,
			registrationFailure: registrationFailure.get(r.id) ?? null,
		}))
	}

	// The cut happens in SQL so the long prompts never leave the database.
	const columns =
		query.prompt_preview === 'true'
			? {
					...getTableColumns(triggers),
					actionPrompt: sql<string>`left(${triggers.actionPrompt}, ${PROMPT_PREVIEW_CHARS})`,
				}
			: getTableColumns(triggers)

	if (limit === undefined) {
		const results = await db
			.select(columns)
			.from(triggers)
			.where(and(...filterConditions))
		c.header('X-Total-Count', String(results.length))
		return c.json(
			serializeArray(await withLastRun(results)) as z.infer<typeof triggerResponseSchema>[],
		)
	}

	const cursorOn = Boolean(query.snapshot_at)
	const cursorConditions = buildCreatedAtCursorConditions(
		{ createdAt: triggers.createdAt, id: triggers.id },
		query,
	)
	const listWhere = and(...filterConditions, ...cursorConditions)

	const orderBy = cursorOn
		? query.order === 'asc'
			? [asc(msCreatedAt(triggers.createdAt)), asc(triggers.id)]
			: [desc(msCreatedAt(triggers.createdAt)), asc(triggers.id)]
		: []

	const skipOffset = useKeysetSeek(query)
	const listQuery = db.select(columns).from(triggers).where(listWhere)
	const listQueryOrdered = orderBy.length ? listQuery.orderBy(...orderBy) : listQuery

	// X-Total-Count reflects the workspace's total under the snapshot upper
	// bound so a caller walking pages sees a stable count. The keyset seek is
	// intentionally left out — the header should not shrink as the cursor
	// advances.
	const totalWhere = query.snapshot_at
		? and(
				...filterConditions,
				...buildCreatedAtCursorConditions(
					{ createdAt: triggers.createdAt, id: triggers.id },
					{ snapshot_at: query.snapshot_at },
				),
			)
		: and(...filterConditions)

	const [results, totalRow] = await Promise.all([
		listQueryOrdered.limit(limit).offset(skipOffset ? 0 : (offset ?? 0)),
		db.select({ value: count() }).from(triggers).where(totalWhere),
	])

	c.header('X-Total-Count', String(totalRow[0]?.value ?? 0))
	return c.json(
		serializeArray(await withLastRun(results)) as z.infer<typeof triggerResponseSchema>[],
	)
}) as RouteHandler<typeof listTriggersRoute, Env>)

// GET /api/triggers/models
// Registered before '/{id}' so 'models' is not read as a trigger id.
const listTriggerModelsRoute = createRoute({
	method: 'get',
	path: '/models',
	tags: ['triggers'],
	summary: 'List the models a trigger in this workspace can run on',
	request: { headers: workspaceIdHeader },
	responses: {
		200: {
			description: 'The models this workspace can run',
			content: {
				'application/json': {
					schema: z.array(z.object({ id: z.string(), displayName: z.string() })),
				},
			},
		},
	},
})

app.openapi(listTriggerModelsRoute, (async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	return c.json(await listRunnableModelsForWorkspace(db, workspaceId))
}) as RouteHandler<typeof listTriggerModelsRoute, Env>)

// GET /api/triggers/:id
const getTriggerRoute = createRoute({
	method: 'get',
	path: '/{id}',
	tags: ['triggers'],
	summary: 'Get a trigger',
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
	},
	responses: {
		200: {
			description: 'The trigger, with when it last fired',
			content: { 'application/json': { schema: triggerResponseSchema } },
		},
		404: {
			description: 'Trigger not found',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(getTriggerRoute, (async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')

	const [row] = await db
		.select()
		.from(triggers)
		.where(and(eq(triggers.id, id), eq(triggers.workspaceId, workspaceId)))
		.limit(1)
	if (!row) return c.json(createApiError('NOT_FOUND', 'Trigger not found'), 404)

	const [lastRun, backoff, registrationFailure] = await Promise.all([
		fetchLastRunAt(db, workspaceId, [id]),
		fetchActiveBackoff(db, [id]),
		fetchRegistrationFailures(db, workspaceId, [id]),
	])
	return c.json(
		serialize({
			...row,
			lastRunAt: lastRun.get(id) ?? null,
			backoff: backoff.get(id) ?? null,
			registrationFailure: registrationFailure.get(id) ?? null,
		}) as z.infer<typeof triggerResponseSchema>,
	)
}) as RouteHandler<typeof getTriggerRoute, Env>)

// PATCH /api/triggers/:id
const updateTriggerRoute = createRoute({
	method: 'patch',
	path: '/{id}',
	'x-viewer-policy': 'writer',
	tags: ['triggers'],
	summary: 'Update a trigger',
	request: {
		params: idParamSchema,
		body: {
			content: {
				'application/json': {
					schema: updateTriggerSchema,
				},
			},
		},
	},
	responses: {
		200: {
			description: 'Trigger updated',
			content: { 'application/json': { schema: triggerResponseSchema } },
		},
		404: {
			description: 'Trigger not found',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

export interface TriggerUpdateContext {
	/** The caller. For an approval, the person who tapped Approve. */
	actorId: string
	actorType: string | undefined
	sessionId?: string | undefined
	id: string
	body: z.infer<typeof updateTriggerSchema>
	/** The request body before the schema stripped unknown keys. For an approval, the stored one. */
	raw: unknown
	/** True when a person's approval is applying a stored proposal: it must not void itself. */
	approval?: boolean
}

/**
 * The whole of PATCH /api/triggers/:id, authorisation included, as a function. The route calls it
 * for the caller; an approval calls it for the approver with the stored proposal as the body.
 */
export async function applyTriggerUpdate(
	db: Database,
	ctx: TriggerUpdateContext,
): Promise<ApplyResult> {
	const { actorId, id, body } = ctx
	const reply = (payload: unknown, status = 200): ApplyResult => ({ status, body: payload })
	// The raw request body, for the checks that need keys the schema strips (see readRawConfig).
	const c = { req: { json: async () => ctx.raw } }

	// Verify trigger exists and actor is a workspace member
	const [trigger] = await db.select().from(triggers).where(eq(triggers.id, id)).limit(1)
	if (!trigger || !(await isWorkspaceWriter(db, actorId, trigger.workspaceId))) {
		return reply(createApiError('NOT_FOUND', 'Trigger not found'), 404)
	}

	// The lock: an agent cannot change a locked trigger, and cannot turn the lock on or off.
	const guard = await guardEdit(db, {
		kind: 'trigger',
		id,
		caller: { actorId, actorType: ctx.actorType },
		operation: 'update',
		payload: body,
		entity: { workspaceId: trigger.workspaceId, metadata: trigger.metadata },
		deferProposal: true,
	})
	if (guard.refusal) return reply(guard.refusal.body, guard.refusal.status)

	const modelRouteKey = await findModelRouteKeyInConfig(c)
	if (modelRouteKey) return reply(modelRouteConfigError(modelRouteKey), 400)

	if (body.config) {
		const modelError = await triggerModelRefusal(
			db,
			trigger.workspaceId,
			body.config,
			trigger.config,
		)
		if (modelError) return reply(modelError, 400)
	}

	// Validate config against the effective post-update type — the type in the
	// body if changing it, otherwise the stale DB value — so a config-only PATCH
	// can't silently persist a shape mismatched with the trigger's type (e.g. an
	// event-shaped config on a still-cron-typed row).
	const effectiveType = body.type ?? trigger.type
	if (body.config) {
		const configSchema = configSchemaForType[effectiveType as keyof typeof configSchemaForType]
		if (configSchema && !configSchema.safeParse(body.config).success) {
			return reply(
				createApiError('VALIDATION_ERROR', `config does not match ${effectiveType} trigger shape`),
				400,
			)
		}
		if (effectiveType === 'cron') {
			const expr = (body.config as Record<string, unknown>).expression
			if (expr != null) {
				try {
					new Cron(expr as string, { maxRuns: 0 })
				} catch {
					return reply(createApiError('VALIDATION_ERROR', 'Invalid cron expression'), 400)
				}
			}
		}
	}

	// Checked against the trigger's own workspace, which is where it will fire.
	await assertInWorkspace(db, trigger.workspaceId, { actors: [body.target_actor_id] })

	// Same rules as create: the item's driver is for event triggers on object events,
	// and a trigger moved off it has to name the agent to start.
	const rawConfig = await readRawConfig(c)
	const itemDriverError = itemDriverTargetError(effectiveType, rawConfig)
	if (itemDriverError) return reply(createApiError('VALIDATION_ERROR', itemDriverError), 400)
	const batchError = batchWindowError(effectiveType, rawConfig)
	if (batchError) return reply(createApiError('VALIDATION_ERROR', batchError), 400)
	if (
		body.config &&
		!usesItemDriverTarget(body.config) &&
		usesItemDriverTarget(trigger.config) &&
		!body.target_actor_id
	) {
		return reply(
			createApiError('VALIDATION_ERROR', "target_actor_id is required when leaving 'item_driver'"),
			400,
		)
	}

	// A locked trigger and an agent caller: everything above passed, so keep the change as a pending
	// change a person can approve instead of writing it.
	if (guard.propose) {
		const refusal = await proposeChange(db, {
			kind: 'trigger',
			id,
			workspaceId: trigger.workspaceId,
			proposedBy: actorId,
			operation: 'update',
			payload: body,
		})
		return reply(refusal.body, refusal.status)
	}

	const updateData: Record<string, unknown> = { updatedAt: new Date() }
	if (body.name) updateData.name = body.name
	if (body.type) updateData.type = body.type
	if (body.config) updateData.config = body.config
	if (body.action_prompt) updateData.actionPrompt = body.action_prompt
	if (body.target_actor_id) updateData.targetActorId = body.target_actor_id
	// On the item's driver the column is only a placeholder (see create).
	if (body.config && usesItemDriverTarget(body.config)) updateData.targetActorId = actorId
	if (body.enabled !== undefined) updateData.enabled = body.enabled

	// PR D — Slack auto-resume. When the resume UX flips a trigger back on it
	// also passes `clear_auto_paused: true` so the row's `metadata.auto_paused`
	// is REMOVED (not just skipped). Removal matters: PR C's
	// `handleMemberLeftChannel` stamps a fresh `previous_enabled` on the next
	// kick, and a stale `auto_paused` object would keep the red banner
	// rendering even after the trigger is re-enabled. Sibling metadata keys
	// (notably PR B's `slack_setup`) are preserved by picking off only
	// `auto_paused` from the existing object. Safe when metadata is null/empty.
	// One metadata write for every key this PATCH touches, so Resume and Lock sent together keep both.
	const metadataUpdate = buildTriggerMetadataUpdate({
		clearAutoPaused: body.clear_auto_paused === true,
		editLocked: body.edit_locked,
	})
	if (metadataUpdate) updateData.metadata = metadataUpdate

	const updated = await db.transaction(async (tx) => {
		// The stored value under the row lock, not the pre-transaction read: whether
		// `enabled` really changes decides if the change is stamped and recorded.
		const [before] = await tx
			.select({ enabled: triggers.enabled })
			.from(triggers)
			.where(eq(triggers.id, id))
			.for('update')
			.limit(1)
		if (!before) return null

		const [row] = await tx.update(triggers).set(updateData).where(eq(triggers.id, id)).returning()
		if (!row) return null

		if (body.enabled !== undefined && body.enabled !== before.enabled) {
			// Stamps metadata.last_enabled_change and records the update event with
			// enabled from/to, so this event stands in for the plain one below.
			const stamped = await stampEnabledChange(tx, {
				workspaceId: trigger.workspaceId,
				triggerId: id,
				to: body.enabled,
				source: {
					actorId,
					actorType: ctx.actorType,
					sessionId: ctx.sessionId,
					via: 'trigger_patch',
				},
			})
			return stamped ?? row
		}

		await recordEvent(tx, {
			workspaceId: trigger.workspaceId,
			actorId,
			action: 'updated',
			entityType: 'trigger',
			entityId: row.id,
			data: { trigger_name: row.name, type: row.type },
		})

		return row
	})

	if (!updated) return reply(createApiError('NOT_FOUND', 'Trigger not found'), 404)

	// Post-commit — same rules as create. Fires when the PATCH touched
	// `config` (channel list may have changed) or `name` (confirmation copy
	// uses the trigger name). Body.enabled toggles don't need a re-run, but
	// we skip via the empty-channel-list short-circuit anyway.
	kickOffSlackSetup(db, actorId, updated)
	// A person's own write that makes a waiting proposal stale (the lock turned off, or a field it
	// changes edited) voids it. The write an approval makes is not that.
	if (!ctx.approval) {
		await voidPendingIfStale(db, {
			kind: 'trigger',
			id,
			actorId,
			writtenFields: Object.keys(body).filter(
				(key) => body[key as keyof typeof body] !== undefined,
			),
			lockTurnedOff: guard.lockChangedTo === false,
		})
	}
	if (guard.lockChangedTo !== null) {
		void trackLockSet({
			workspaceId: trigger.workspaceId,
			actorId,
			kind: 'trigger',
			entityId: id,
			locked: guard.lockChangedTo,
		})
	}
	// Re-check for suspicious filter shapes only when the config actually
	// changed — otherwise a plain enable/disable would spam PostHog with the
	// same suspicious entry every toggle.
	if (body.config) warnOnSuspiciousFilter(actorId, updated)

	return reply(serialize(updated) as z.infer<typeof triggerResponseSchema>)
}

app.openapi(updateTriggerRoute, (async (c) => {
	const result = await applyTriggerUpdate(c.get('db'), {
		actorId: c.get('actorId'),
		actorType: c.get('actorType'),
		sessionId: c.get('maskinSessionId'),
		id: c.req.valid('param').id,
		body: c.req.valid('json'),
		raw: await c.req.json(),
	})
	return c.json(result.body as never, result.status as never)
}) as RouteHandler<typeof updateTriggerRoute, Env>)

// DELETE /api/triggers/:id
const deleteTriggerRoute = createRoute({
	method: 'delete',
	path: '/{id}',
	'x-viewer-policy': 'writer',
	tags: ['triggers'],
	summary: 'Delete a trigger',
	request: {
		params: idParamSchema,
	},
	responses: {
		200: {
			description: 'Trigger deleted',
			content: { 'application/json': { schema: z.object({ deleted: z.boolean() }) } },
		},
		404: {
			description: 'Trigger not found',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(deleteTriggerRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')

	const [existing] = await db.select().from(triggers).where(eq(triggers.id, id)).limit(1)
	if (!existing || !(await isWorkspaceWriter(db, actorId, existing.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Trigger not found'), 404)
	}

	const guard = await guardEdit(db, {
		kind: 'trigger',
		id,
		caller: { actorId, actorType: c.get('actorType') },
		operation: 'delete',
		entity: { workspaceId: existing.workspaceId, metadata: existing.metadata },
	})
	if (guard.refusal) return c.json(guard.refusal.body, guard.refusal.status)

	await db.transaction(async (tx) => {
		// Capture the flows whose step list the prune below will drop this trigger from, so
		// a restore can put the id back in them.
		const affectedFlows = await tx
			.select({ id: objects.id })
			.from(objects)
			.where(
				and(
					eq(objects.workspaceId, existing.workspaceId),
					eq(objects.type, 'loop'),
					sql`${objects.metadata} -> 'trigger_ids' ? ${id}`,
				),
			)

		await moveToTrash(tx, {
			workspaceId: existing.workspaceId,
			kind: 'trigger',
			entityId: id,
			row: existing,
			extra: affectedFlows.length > 0 ? { flow_ids: affectedFlows.map((flow) => flow.id) } : null,
			deletedBy: actorId,
		})
		await tx.delete(triggers).where(eq(triggers.id, id))

		// Cascade-prune the deleted trigger's id from every loop's
		// metadata.trigger_ids in the same workspace, in the same transaction.
		// Without this, `get_loop` keeps rendering an orphaned step slot per
		// deleted id (triggerName/agent all null) and the setup check reads
		// "no agent assigned" for a trigger that no longer exists. Single
		// atomic UPDATE — jsonb_agg over the array minus this id, coalesced
		// to '[]' so an array of one becomes an empty array (not null).
		const prunedLoops = await tx
			.update(objects)
			.set({
				metadata: sql`jsonb_set(
					${objects.metadata},
					'{trigger_ids}',
					COALESCE(
						(
							SELECT jsonb_agg(elem)
							FROM jsonb_array_elements(${objects.metadata} -> 'trigger_ids') AS elem
							WHERE elem <> to_jsonb(${id}::text)
						),
						'[]'::jsonb
					)
				)`,
				updatedAt: new Date(),
			})
			.where(
				and(
					eq(objects.workspaceId, existing.workspaceId),
					eq(objects.type, 'loop'),
					sql`${objects.metadata} -> 'trigger_ids' ? ${id}`,
				),
			)
			.returning({ id: objects.id })

		await recordEvent(tx, {
			workspaceId: existing.workspaceId,
			actorId,
			action: 'deleted',
			entityType: 'trigger',
			entityId: id,
			data: { trigger_name: existing.name, type: existing.type },
		})

		// Emit an `updated` event per affected loop so the SSE feed invalidates
		// the loop rows the cascade just changed (matches the every-mutation-
		// gets-an-event convention in .claude/rules/known-pitfalls.md).
		if (prunedLoops.length > 0) {
			await recordEvents(
				tx,
				prunedLoops.map((loop) => ({
					workspaceId: existing.workspaceId,
					actorId,
					action: 'updated' as const,
					entityType: 'object' as const,
					entityId: loop.id,
					data: { cascade: 'trigger_deleted', trigger_id: id },
				})),
			)
		}
	})

	return c.json({ deleted: true })
}) as RouteHandler<typeof deleteTriggerRoute, Env>)

export default app
