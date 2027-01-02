import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { actors, heldSends, objects } from '@maskin/db/schema'
import {
	HELD_SEND_CANCEL_REASONS,
	HELD_SEND_STATUSES,
	heldSendActions,
	heldSendStatusLine,
} from '@maskin/shared'
import { and, desc, eq, gte, inArray, isNull, or } from 'drizzle-orm'
import { createApiError, validationFailureHook } from '../lib/errors'
import { cancelHeldSend, markNotGone, putBackRow } from '../lib/held-sends/cancel'
import { buildAutoActionDigest, timezoneOf } from '../lib/held-sends/digest'
import { errorSchema, workspaceIdHeader } from '../lib/openapi-schemas'
import { isWorkspaceMember } from '../lib/workspace-auth'

/**
 * The undo window's three taps: see what waits, cancel a held send, put a dropped row back.
 *
 * Cancel is a person's tap (a human member who can write; an agent is refused, so an agent never
 * cancels its own send). One cancel drops its mandate row one tier in the same transaction as the
 * cancel, once per action. Put back restores that tier and is only for a human owner or admin,
 * since it raises a row. See lib/held-sends/cancel.ts.
 */

type Env = { Variables: { db: Database; actorId: string } }

/** How long a settled action (sent, cancelled, asked, failed) stays on the access page. */
const RECENTLY_SETTLED_MS = 7 * 24 * 60 * 60_000

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })
/** Mounted under /api/objects: the list of one draft's held sends. */
export const objectHeldSendsRoutes = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const heldSendSchema = z.object({
	id: z.string().uuid(),
	object_id: z.string().uuid(),
	kind: z.string(),
	status: z.enum(HELD_SEND_STATUSES),
	tier: z.enum(['check_then_do', 'do_and_tell']),
	release_at: z.string(),
	cancel_reason: z.enum(HELD_SEND_CANCEL_REASONS).nullable(),
	ask_cause: z.string().nullable(),
	dropped_from_tier: z.string().nullable(),
	dropped_to_tier: z.string().nullable(),
	put_back_at: z.string().nullable(),
	/** One honest sentence: "Waiting, cancel until 14:20" or "Sent 14:20". */
	status_line: z.string(),
	/** The taps open now. Cancel only while it waits, Mark wrong only after it went. */
	actions: z.object({ cancel: z.boolean(), mark_wrong: z.boolean() }),
	released_at: z.string().nullable(),
	hold_until_digest: z.boolean(),
	digest_opened_at: z.string().nullable(),
})

type HeldRow = typeof heldSends.$inferSelect

const present = (r: HeldRow, timezone: string | null) => ({
	id: r.id,
	object_id: r.objectId,
	kind: r.kind,
	status: r.status,
	tier: r.tier,
	release_at: r.releaseAt.toISOString(),
	cancel_reason: r.cancelReason ?? null,
	ask_cause: r.askCause ?? null,
	dropped_from_tier: r.droppedFromTier ?? null,
	dropped_to_tier: r.droppedToTier ?? null,
	put_back_at: r.putBackAt?.toISOString() ?? null,
	status_line: heldSendStatusLine({
		status: r.status,
		releaseAt: r.releaseAt,
		settledAt: r.settledAt,
		timezone,
	}),
	actions: heldSendActions(r.status),
	released_at: r.status === 'released' ? (r.settledAt?.toISOString() ?? null) : null,
	hold_until_digest: r.holdUntilDigest,
	digest_opened_at: r.digestOpenedAt?.toISOString() ?? null,
})

const listRoute = createRoute({
	method: 'get',
	path: '/{id}/held-sends',
	tags: ['Objects'],
	summary: 'List the held sends of a draft',
	description:
		'The sends of this draft that waited in the undo window, newest first: when each releases, and how it ended.',
	request: { params: z.object({ id: z.string().uuid() }) },
	responses: {
		200: {
			description: 'Held sends',
			content: {
				'application/json': { schema: z.object({ held_sends: z.array(heldSendSchema) }) },
			},
		},
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
	},
})

objectHeldSendsRoutes.openapi(listRoute, async (c) => {
	const db = c.get('db')
	const { id } = c.req.valid('param')
	const [object] = await db
		.select({ workspaceId: objects.workspaceId })
		.from(objects)
		.where(eq(objects.id, id))
		.limit(1)
	if (!object || !(await isWorkspaceMember(db, c.get('actorId'), object.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)
	}
	const rows = await db
		.select()
		.from(heldSends)
		.where(and(eq(heldSends.objectId, id), eq(heldSends.workspaceId, object.workspaceId)))
		.orderBy(desc(heldSends.createdAt))
		.limit(50)
	const timezone = await timezoneOf(db, c.get('actorId'))
	return c.json({ held_sends: rows.map((r) => present(r, timezone)) }, 200)
})

const workspaceHeldSchema = heldSendSchema.extend({
	agent_id: z.string().uuid(),
	agent_name: z.string().nullable(),
})

const workspaceListRoute = createRoute({
	method: 'get',
	path: '/',
	tags: ['Held sends'],
	summary: 'The held actions of a workspace',
	description:
		'Every action waiting in its undo window, then those that settled (sent, cancelled, asked, failed) in the last 7 days. Each carries its one honest sentence (status_line) and the taps open for it (actions), exactly as the digest does. Ids, kinds and times only, never message text.',
	request: { headers: workspaceIdHeader },
	responses: {
		200: {
			description: 'Held actions',
			content: {
				'application/json': { schema: z.object({ held_sends: z.array(workspaceHeldSchema) }) },
			},
		},
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
	},
})

app.openapi(workspaceListRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}
	const since = new Date(Date.now() - RECENTLY_SETTLED_MS)
	const rows = await db
		.select()
		.from(heldSends)
		.where(
			and(
				eq(heldSends.workspaceId, workspaceId),
				or(
					inArray(heldSends.status, ['held', 'claimed']),
					and(
						inArray(heldSends.status, ['released', 'cancelled', 'asked', 'failed']),
						// A row that never got a settled time counts from its release time.
						or(
							gte(heldSends.settledAt, since),
							and(isNull(heldSends.settledAt), gte(heldSends.releaseAt, since)),
						),
					),
				),
			),
		)
		.orderBy(desc(heldSends.createdAt))
		.limit(100)
	const agentIds = [...new Set(rows.map((r) => r.agentId))]
	const names = new Map<string, string>()
	if (agentIds.length > 0) {
		const found = await db
			.select({ id: actors.id, name: actors.name })
			.from(actors)
			.where(inArray(actors.id, agentIds))
		for (const a of found) names.set(a.id, a.name)
	}
	const timezone = await timezoneOf(db, actorId)
	// Waiting first, soonest release on top. Then everything that settled, newest first. The order
	// follows the clock, not the names, because it is a timeline.
	const isWaiting = (status: string) => status === 'held' || status === 'claimed'
	const waiting = rows
		.filter((r) => isWaiting(r.status))
		.sort((a, b) => a.releaseAt.getTime() - b.releaseAt.getTime())
	const sent = rows
		.filter((r) => !isWaiting(r.status))
		.sort((a, b) => (b.settledAt ?? b.releaseAt).getTime() - (a.settledAt ?? a.releaseAt).getTime())
	return c.json(
		{
			held_sends: [...waiting, ...sent].map((r) => ({
				...present(r, timezone),
				agent_id: r.agentId,
				agent_name: names.get(r.agentId) ?? null,
			})),
		},
		200,
	)
})

const idParam = z.object({ id: z.string().uuid() })

async function workspaceOfHeldSend(db: Database, id: string): Promise<string | null> {
	const [row] = await db
		.select({ workspaceId: heldSends.workspaceId })
		.from(heldSends)
		.where(eq(heldSends.id, id))
		.limit(1)
	return row?.workspaceId ?? null
}

const cancelRoute = createRoute({
	method: 'post',
	path: '/{id}/cancel',
	'x-viewer-policy': 'writer',
	tags: ['Held sends'],
	summary: 'Cancel a held send',
	description:
		'A person cancels a send that is still waiting in the undo window. It never goes out. The rule row it came from drops one tier in the same step, and the optional reason (wrong or changed_mind) becomes a case in the eval set.',
	request: {
		params: idParam,
		body: {
			content: {
				'application/json': {
					schema: z.object({ reason: z.enum(HELD_SEND_CANCEL_REASONS).optional() }).strict(),
				},
			},
			required: false,
		},
	},
	responses: {
		200: {
			description: 'Cancelled',
			content: {
				'application/json': {
					schema: z.object({
						held_send: heldSendSchema,
						drop: z.enum(['dropped', 'already_dropped', 'nothing_to_drop']),
						dropped_from_tier: z.string().nullable(),
						dropped_to_tier: z.string().nullable(),
					}),
				},
			},
		},
		403: { description: 'A person only', content: { 'application/json': { schema: errorSchema } } },
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
		409: { description: 'Too late', content: { 'application/json': { schema: errorSchema } } },
	},
})

app.openapi(cancelRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const body = c.req.valid('json')
	const workspaceId = await workspaceOfHeldSend(db, id)
	if (!workspaceId || !(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Held send not found'), 404)
	}
	const outcome = await cancelHeldSend(db, {
		workspaceId,
		heldSendId: id,
		actorId,
		reason: body?.reason ?? null,
	})
	if (!outcome.ok) {
		if (outcome.reason === 'not_allowed') {
			return c.json(
				createApiError('FORBIDDEN', 'Only a person on this workspace can cancel a held send.'),
				403,
			)
		}
		if (outcome.reason === 'not_found') {
			return c.json(createApiError('NOT_FOUND', 'Held send not found'), 404)
		}
		return c.json(
			createApiError(
				'CONFLICT',
				outcome.reason === 'already_cancelled'
					? 'This send was already cancelled.'
					: 'Too late to cancel: this send has already been released or is being released.',
			),
			409,
		)
	}
	return c.json(
		{
			held_send: present(outcome.held, await timezoneOf(db, actorId)),
			drop: outcome.drop.result,
			dropped_from_tier: outcome.drop.result === 'dropped' ? outcome.drop.from : null,
			dropped_to_tier: outcome.drop.result === 'dropped' ? outcome.drop.to : null,
		},
		200,
	)
})

const putBackRoute = createRoute({
	method: 'post',
	path: '/{id}/put-back',
	'x-viewer-policy': 'writer',
	tags: ['Held sends'],
	summary: 'Put a dropped rule back',
	description:
		'Restores the tier a cancel took from a rule row. A human owner or admin only, because it raises a row. Nothing is restored if the row was edited since the drop.',
	request: { params: idParam },
	responses: {
		200: {
			description: 'Restored',
			content: { 'application/json': { schema: z.object({ tier: z.string() }) } },
		},
		403: { description: 'Not allowed', content: { 'application/json': { schema: errorSchema } } },
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
		409: {
			description: 'Nothing to put back',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(putBackRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const workspaceId = await workspaceOfHeldSend(db, id)
	if (!workspaceId || !(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Held send not found'), 404)
	}
	const outcome = await putBackRow(db, { workspaceId, heldSendId: id, actorId })
	if (outcome.ok) return c.json({ tier: outcome.tier }, 200)
	if (outcome.reason === 'not_allowed') {
		return c.json(
			createApiError(
				'FORBIDDEN',
				'Only a person who owns or administers this workspace can put a rule back.',
			),
			403,
		)
	}
	if (outcome.reason === 'not_found') {
		return c.json(createApiError('NOT_FOUND', 'Held send not found'), 404)
	}
	const why: Record<string, string> = {
		nothing_to_restore: 'No rule was dropped for this send, so there is nothing to put back.',
		already_put_back: 'This rule was already put back.',
		row_changed: 'The rule was changed after it dropped, so it was left as it is.',
	}
	return c.json(createApiError('CONFLICT', why[outcome.reason] ?? 'Nothing to put back.'), 409)
})

const notGoneRoute = createRoute({
	method: 'post',
	path: '/{id}/not-gone',
	'x-viewer-policy': 'writer',
	tags: ['Held sends'],
	summary: 'Mark a released send wrong',
	description:
		'The Mark wrong tap. A person says a send that already went out should not have. The rule row it came from drops one tier, once per action (a cancel, a bounce or a complaint on the same action does not drop it twice). The optional reason (wrong or changed_mind) is kept on the decision record.',
	request: {
		params: idParam,
		body: {
			content: {
				'application/json': {
					schema: z.object({ reason: z.enum(HELD_SEND_CANCEL_REASONS).optional() }).strict(),
				},
			},
			required: false,
		},
	},
	responses: {
		200: {
			description: 'Dropped, or already dropped',
			content: {
				'application/json': {
					schema: z.object({
						drop: z.enum(['dropped', 'already_dropped', 'nothing_to_drop']),
						dropped_from_tier: z.string().nullable(),
						dropped_to_tier: z.string().nullable(),
					}),
				},
			},
		},
		403: { description: 'A person only', content: { 'application/json': { schema: errorSchema } } },
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
		409: { description: 'Not released', content: { 'application/json': { schema: errorSchema } } },
	},
})

app.openapi(notGoneRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const workspaceId = await workspaceOfHeldSend(db, id)
	if (!workspaceId || !(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Held send not found'), 404)
	}
	const body = c.req.valid('json')
	const outcome = await markNotGone(db, {
		workspaceId,
		heldSendId: id,
		actorId,
		reason: body?.reason ?? null,
	})
	if (outcome.ok) {
		return c.json(
			{
				drop: outcome.drop.result,
				dropped_from_tier: outcome.drop.result === 'dropped' ? outcome.drop.from : null,
				dropped_to_tier: outcome.drop.result === 'dropped' ? outcome.drop.to : null,
			},
			200,
		)
	}
	if (outcome.reason === 'not_allowed') {
		return c.json(
			createApiError(
				'FORBIDDEN',
				'Only a person on this workspace can tap that a send should not have gone.',
			),
			403,
		)
	}
	if (outcome.reason === 'not_found') {
		return c.json(createApiError('NOT_FOUND', 'Held send not found'), 404)
	}
	return c.json(
		createApiError('CONFLICT', 'This send has not gone out yet. Cancel is the tap while it waits.'),
		409,
	)
})

const lineSchema = z.object({
	action_id: z.string().uuid(),
	object_id: z.string().uuid(),
	kind: z.string(),
	agent_id: z.string().uuid(),
	agent_name: z.string().nullable(),
	tier: z.enum(['check_then_do', 'do_and_tell']),
	at: z.string(),
	why_path: z.string(),
	status_line: z.string(),
	release_at: z.string(),
	actions: z.object({ cancel: z.boolean(), mark_wrong: z.boolean() }),
	hold_until_digest: z.boolean(),
	digest_opened_at: z.string().nullable(),
	taps: z.object({ not_gone: z.string().nullable(), put_back: z.string().nullable() }),
	cancel_reason: z.enum(HELD_SEND_CANCEL_REASONS).nullable().optional(),
	ask_cause: z.string().nullable().optional(),
	dropped_from_tier: z.string().nullable().optional(),
	dropped_to_tier: z.string().nullable().optional(),
	drop_cause: z.string().nullable().optional(),
})

const digestRoute = createRoute({
	method: 'get',
	path: '/digest',
	tags: ['Held sends'],
	summary: 'The daily digest of auto-actions',
	description:
		'What was done, checked, cancelled and sent back to a person in the last 24 hours, the rows that dropped, and on Mondays five released actions to judge blind. Each line has its Why path and the taps open for it. Ids, categories and times only, never message text.',
	request: {
		headers: workspaceIdHeader,
		query: z.object({ timezone: z.string().max(64).optional() }),
	},
	responses: {
		200: {
			description: 'The digest',
			content: {
				'application/json': {
					schema: z.object({
						workspace_id: z.string().uuid(),
						since: z.string(),
						until: z.string(),
						is_monday: z.boolean(),
						done: z.array(lineSchema),
						checked: z.array(lineSchema),
						cancelled: z.array(lineSchema),
						back_to_ask: z.array(lineSchema),
						row_drops: z.array(lineSchema),
						monday_sample: z.array(
							z.object({
								action_id: z.string().uuid(),
								object_id: z.string().uuid(),
								kind: z.string(),
								agent_id: z.string().uuid(),
								agent_name: z.string().nullable(),
								released_at: z.string(),
								why_path: z.string(),
								blind: z.literal(true),
							}),
						),
						offers: z.array(
							z.object({
								key: z.string(),
								agentId: z.string().uuid(),
								agentName: z.string(),
								kind: z.string(),
								kindLabel: z.string(),
								audience: z.string(),
								clean: z.number(),
								tier: z.enum(['check_then_do', 'do_and_tell']),
							}),
						),
						counts: z.record(z.string(), z.number()),
					}),
				},
			},
		},
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
	},
})

app.openapi(digestRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { timezone } = c.req.valid('query')
	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}
	const digest = await buildAutoActionDigest(db, {
		workspaceId,
		timezone: timezone ?? (await timezoneOf(db, actorId)),
	})
	return c.json(digest, 200)
})

export default app
