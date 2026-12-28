import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { conversations, files, objects, relationships, sessions } from '@maskin/db/schema'
import { createRelationshipSchema, relationshipQuerySchema } from '@maskin/shared'
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { maybeEmitKnowledgeReferenceFromEdge } from '../lib/analytics/knowledge-events'
import {
	buildCreatedAtCursorConditions,
	msCreatedAt,
	useKeysetSeek,
} from '../lib/cursor-pagination'
import { createApiError, validationFailureHook } from '../lib/errors'
import { capturePosthogRelationshipCreated, recordEvent } from '../lib/events/record-event'
import { resolveEndpointTitles } from '../lib/graph/endpoint-titles'
import { checkLinksAgainstTypeRules } from '../lib/link-pair-check'
import {
	errorSchema,
	idParamSchema,
	relationshipResponseSchema,
	workspaceIdHeader,
} from '../lib/openapi-schemas'
import { openLinkConflictTarget, openLinks } from '../lib/relationship-links'
import {
	derivePairEndpointKinds,
	findEndpointIdsInWorkspace,
} from '../lib/relationships-endpoint-kind'
import { systemDbOf } from '../lib/request-scope'
import { serialize } from '../lib/serialize'
import { moveToTrash } from '../lib/trash'
import { reportTypeRuleRefusals, typeRuleRefusalBody } from '../lib/type-rule-refusal'
import {
	assertWorkspaceWriterRole,
	isWorkspaceMember,
	isWorkspaceWriter,
} from '../lib/workspace-auth'

type Env = {
	Variables: {
		db: Database
		actorId: string
		/** Caller's role in the X-Workspace-Id workspace, set by authMiddleware. */
		workspaceRole?: string
		actorType: string
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

// POST /api/relationships
const createRelationshipRoute = createRoute({
	method: 'post',
	path: '/',
	'x-viewer-policy': 'writer',
	tags: ['relationships'],
	summary: 'Create relationship',
	request: {
		headers: workspaceIdHeader,
		body: {
			content: {
				'application/json': {
					schema: createRelationshipSchema,
				},
			},
		},
	},
	responses: {
		201: {
			description: 'Relationship created',
			content: { 'application/json': { schema: relationshipResponseSchema } },
		},
		400: {
			description: 'Missing workspace header',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Source or target not found in the workspace',
			content: { 'application/json': { schema: errorSchema } },
		},
		500: {
			description: 'Internal server error',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(createRelationshipRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))

	const body = c.req.valid('json')

	// Both endpoints must live in the caller's workspace: a foreign id answers 404 before
	// any row is written or read, and no foreign title can reach the response. The database
	// checks it again (a trigger on relationships refuses a link across workspaces).
	const knownEndpoints = await findEndpointIdsInWorkspace(db, workspaceId, [
		body.source_id,
		body.target_id,
	])
	if (!knownEndpoints.has(body.source_id) || !knownEndpoints.has(body.target_id)) {
		return c.json(createApiError('NOT_FOUND', 'Source or target not found'), 404)
	}

	// A type may list the types it can link to. The source type's list decides, and the links the
	// system writes itself are exempt. The refusal names the allowed types.
	const linkRefusals = await checkLinksAgainstTypeRules(db, workspaceId, [
		{ sourceId: body.source_id, targetId: body.target_id, type: body.type },
	])
	if (linkRefusals.length > 0) {
		reportTypeRuleRefusals(linkRefusals, {
			workspaceId,
			actorId,
			actorType: c.get('actorType'),
			header: (name) => c.req.header(name),
		})
		return c.json(typeRuleRefusalBody(linkRefusals), 400)
	}

	// Resolve sourceType/targetType server-side per T1 convention B:
	// 'file' when the endpoint id lives in files, 'object' otherwise.
	// Caller-supplied type labels are ignored. Centralised in
	// `lib/relationships-endpoint-kind.ts` so Slice 2 can widen the union to
	// conversation/session in one place, not five.
	const { sourceType, targetType } = await derivePairEndpointKinds(
		db,
		workspaceId,
		body.source_id,
		body.target_id,
	)

	// Idempotent on (source_id, target_id, type) — matches
	// `relationships_src_tgt_type_uniq`. A duplicate call returns 201 with the
	// existing row and does NOT re-fire the audit event or the
	// `workspace_knowledge_referenced` ship-metric emit (per T2 idempotency
	// clause — one edge, one emit).
	const insertedRows = await db
		.insert(relationships)
		.values({
			workspaceId,
			sourceType,
			sourceId: body.source_id,
			targetType,
			targetId: body.target_id,
			type: body.type,
			createdBy: actorId,
		})
		.onConflictDoNothing(openLinkConflictTarget)
		.returning()

	let created = insertedRows[0]
	const isNewInsert = Boolean(created)
	if (!created) {
		const [existing] = await db
			.select()
			.from(relationships)
			.where(
				and(
					openLinks,
					eq(relationships.sourceId, body.source_id),
					eq(relationships.targetId, body.target_id),
					eq(relationships.type, body.type),
				),
			)
			.limit(1)
		if (!existing) {
			return c.json(createApiError('INTERNAL_ERROR', 'Failed to create relationship'), 500)
		}
		created = existing
	}

	if (isNewInsert) {
		await recordEvent(db, {
			workspaceId,
			actorId,
			action: 'created',
			entityType: 'relationship',
			entityId: created.id,
			data: created,
		})

		// PostHog · one capture per relationship write, source of truth for
		// the ship-metric across every prod writer. Fire-and-forget.
		capturePosthogRelationshipCreated(actorId, {
			workspaceId,
			sourceType: created.sourceType,
			targetType: created.targetType,
			type: created.type,
		})

		// Auto-emit ship-metric when the new edge is a `derived_from` pointing at
		// a `knowledge` object. Best-effort — never blocks the response.
		await maybeEmitKnowledgeReferenceFromEdge(db, {
			workspaceId,
			actorId,
			edgeType: created.type,
			sourceId: created.sourceId,
			targetId: created.targetId,
		})
	}

	// Titles hydrate in parallel from `objects` and `files` — the UI attach
	// flow only writes object/file endpoints (spec §No-gos: users don't
	// hand-write conversation or session edges), so those two tables are the
	// full set for a POST response. Files win when an id somehow lives in both
	// tables; the derive helper's precedence rule (files > objects) is
	// mirrored here.
	const endpointIdSet = [created.sourceId, created.targetId]
	const [objectRows, fileRows] = await Promise.all([
		db
			.select({ id: objects.id, title: objects.title })
			.from(objects)
			.where(and(eq(objects.workspaceId, workspaceId), inArray(objects.id, endpointIdSet))),
		db
			.select({ id: files.id, name: files.name })
			.from(files)
			.where(and(eq(files.workspaceId, workspaceId), inArray(files.id, endpointIdSet))),
	])
	const titleById = new Map<string, string | null>()
	for (const r of objectRows) titleById.set(r.id, r.title ?? null)
	for (const r of fileRows) titleById.set(r.id, r.name ?? null)

	return c.json(
		{
			...serialize(created),
			sourceTitle: titleById.get(created.sourceId) ?? null,
			targetTitle: titleById.get(created.targetId) ?? null,
		} as z.infer<typeof relationshipResponseSchema>,
		201,
	)
})

// GET /api/relationships
const listRelationshipsRoute = createRoute({
	method: 'get',
	path: '/',
	tags: ['relationships'],
	summary: 'List relationships with filters',
	request: {
		headers: workspaceIdHeader,
		query: relationshipQuerySchema,
	},
	responses: {
		200: {
			description: 'List of relationships',
			content: { 'application/json': { schema: z.array(relationshipResponseSchema) } },
		},
		404: {
			description: 'Workspace not found',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(listRelationshipsRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const query = c.req.valid('query')

	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}

	// Edges carry no workspace column, so scope them the way DELETE does: by the
	// workspace that owns the source endpoint, whichever table it lives in.
	// The target must not live in another workspace. A target that no longer
	// exists anywhere stays visible (edges have no FK to their endpoints), so
	// cleanup flows that list dangling edges keep working.
	const conditions = [
		or(
			inArray(
				relationships.sourceId,
				db.select({ id: objects.id }).from(objects).where(eq(objects.workspaceId, workspaceId)),
			),
			inArray(
				relationships.sourceId,
				db.select({ id: files.id }).from(files).where(eq(files.workspaceId, workspaceId)),
			),
			inArray(
				relationships.sourceId,
				db
					.select({ id: conversations.id })
					.from(conversations)
					.where(eq(conversations.workspaceId, workspaceId)),
			),
			inArray(
				relationships.sourceId,
				db.select({ id: sessions.id }).from(sessions).where(eq(sessions.workspaceId, workspaceId)),
			),
		),
	]
	conditions.push(targetNotInOtherWorkspace(workspaceId))
	// Closed links (an end date) stay out unless the caller asks for them.
	if (!query.include_closed) conditions.push(openLinks)
	if (query.object_id) {
		conditions.push(
			or(eq(relationships.sourceId, query.object_id), eq(relationships.targetId, query.object_id)),
		)
	}
	if (query.source_id) conditions.push(eq(relationships.sourceId, query.source_id))
	if (query.target_id) conditions.push(eq(relationships.targetId, query.target_id))
	if (query.type) conditions.push(eq(relationships.type, query.type))
	if (query.target_type) conditions.push(eq(relationships.targetType, query.target_type))
	if (query.target_ids !== undefined) {
		const ids = query.target_ids === '' ? [] : query.target_ids.split(',')
		conditions.push(ids.length > 0 ? inArray(relationships.targetId, ids) : sql`false`)
	}
	conditions.push(
		...buildCreatedAtCursorConditions(
			{ createdAt: relationships.createdAt, id: relationships.id },
			query,
		),
	)

	// When `snapshot_at` engages the cursor path, switch to a stable
	// (createdAt, id) tuple so the keyset seek predicate agrees with the sort.
	const cursorOn = Boolean(query.snapshot_at)
	const orderBy = cursorOn
		? query.order === 'asc'
			? [asc(msCreatedAt(relationships.createdAt)), asc(relationships.id)]
			: [desc(msCreatedAt(relationships.createdAt)), asc(relationships.id)]
		: [relationships.createdAt]

	const skipOffset = useKeysetSeek(query)
	// The target check above looks for the target in another workspace, which this workspace's own
	// connection cannot see. The conditions name the workspace themselves, so this runs on the
	// system connection (the group this route is listed in, OWNER_ROUTES).
	const results = await systemDbOf(c, db)
		.select()
		.from(relationships)
		.where(conditions.length > 0 ? and(...conditions) : undefined)
		.limit(query.limit)
		.offset(skipOffset ? 0 : query.offset)
		.orderBy(...orderBy)

	// Partition endpoint ids by the stored `sourceType` / `targetType` label so
	// the batch lookup can hit the right table for each kind. Legacy edges
	// written with a specialised label (`'insight'`, `'bet'`, `'task'`,
	// `'knowledge'`) fall through to the object path — matches the same
	// fallback GET /api/objects/:id/graph uses for those rows.
	const objectIds = new Set<string>()
	const fileIds = new Set<string>()
	const conversationIds = new Set<string>()
	const sessionIds = new Set<string>()
	for (const r of results) {
		bucket(r.sourceType, r.sourceId, objectIds, fileIds, conversationIds, sessionIds)
		bucket(r.targetType, r.targetId, objectIds, fileIds, conversationIds, sessionIds)
	}
	// `resolveEndpointTitles` covers object / conversation / session; file
	// hydration is additive per the helper's contract — one extra workspace-
	// scoped `files.name` batch, then merge with files > objects precedence
	// (matches `deriveEndpointKinds`).
	const [titleById, fileRows] = await Promise.all([
		resolveEndpointTitles(db, workspaceId, {
			objectIds: [...objectIds],
			conversationIds: [...conversationIds],
			sessionIds: [...sessionIds],
		}),
		fileIds.size > 0
			? db
					.select({ id: files.id, name: files.name })
					.from(files)
					.where(and(eq(files.workspaceId, workspaceId), inArray(files.id, [...fileIds])))
			: Promise.resolve([] as { id: string; name: string }[]),
	])
	for (const row of fileRows) titleById.set(row.id, row.name ?? null)

	return c.json(
		results.map((r) => ({
			...serialize(r),
			sourceTitle: titleById.get(r.sourceId) ?? null,
			targetTitle: titleById.get(r.targetId) ?? null,
		})) as z.infer<typeof relationshipResponseSchema>[],
	)
}) as RouteHandler<typeof listRelationshipsRoute, Env>)

// Correlated NOT EXISTS over the four endpoint tables. Written as literal,
// table-qualified SQL on purpose: Drizzle column objects interpolated into a
// correlated sql template render unqualified (see known-pitfalls.md).
function targetNotInOtherWorkspace(workspaceId: string) {
	return sql`NOT EXISTS (
		SELECT 1 FROM objects WHERE objects.id = relationships.target_id AND objects.workspace_id <> ${workspaceId}
		UNION ALL
		SELECT 1 FROM files WHERE files.id = relationships.target_id AND files.workspace_id <> ${workspaceId}
		UNION ALL
		SELECT 1 FROM conversations WHERE conversations.id = relationships.target_id AND conversations.workspace_id <> ${workspaceId}
		UNION ALL
		SELECT 1 FROM sessions WHERE sessions.id = relationships.target_id AND sessions.workspace_id <> ${workspaceId}
	)`
}

function bucket(
	kind: string,
	id: string,
	objectIds: Set<string>,
	fileIds: Set<string>,
	conversationIds: Set<string>,
	sessionIds: Set<string>,
): void {
	if (kind === 'file') fileIds.add(id)
	else if (kind === 'conversation') conversationIds.add(id)
	else if (kind === 'session') sessionIds.add(id)
	else objectIds.add(id) // 'object', any legacy label
}

// POST /api/relationships/:id/close
const closeRelationshipRoute = createRoute({
	method: 'post',
	path: '/{id}/close',
	'x-viewer-policy': 'writer',
	tags: ['relationships'],
	summary: 'Close relationship',
	description:
		'Gives the link an end date instead of deleting it. A closed link drops out of lists, graph walks and search results unless include_closed is set, and the same link (source, target, type) can be added again. Closing an already closed link returns it unchanged.',
	request: {
		params: idParamSchema,
	},
	responses: {
		200: {
			description: 'Relationship closed',
			content: { 'application/json': { schema: relationshipResponseSchema } },
		},
		404: {
			description: 'Relationship not found',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(closeRelationshipRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const workspaceId = c.req.header('X-Workspace-Id')
	const { id } = c.req.valid('param')

	const [existing] = await db.select().from(relationships).where(eq(relationships.id, id)).limit(1)
	if (!existing) return c.json(createApiError('NOT_FOUND', 'Relationship not found'), 404)

	// Same ownership rule as DELETE: the actor must write in the workspace that owns the source.
	const [sourceObjectRows, sourceFileRows] = await Promise.all([
		db
			.select({ workspaceId: objects.workspaceId })
			.from(objects)
			.where(eq(objects.id, existing.sourceId))
			.limit(1),
		db
			.select({ workspaceId: files.workspaceId })
			.from(files)
			.where(eq(files.id, existing.sourceId))
			.limit(1),
	])
	const sourceWorkspaceId = sourceObjectRows[0]?.workspaceId ?? sourceFileRows[0]?.workspaceId
	if (!sourceWorkspaceId || !(await isWorkspaceWriter(db, actorId, sourceWorkspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Relationship not found'), 404)
	}

	// Only an open link is closed, so a repeat call keeps the first end date.
	const [closed] = await db
		.update(relationships)
		.set({ endedAt: new Date() })
		.where(and(eq(relationships.id, id), isNull(relationships.endedAt)))
		.returning()

	if (closed && workspaceId) {
		await recordEvent(db, {
			workspaceId,
			actorId,
			action: 'updated',
			entityType: 'relationship',
			entityId: id,
			data: closed,
		})
	}

	return c.json(serialize(closed ?? existing) as z.infer<typeof relationshipResponseSchema>)
}) as RouteHandler<typeof closeRelationshipRoute, Env>)

// DELETE /api/relationships/:id
const deleteRelationshipRoute = createRoute({
	method: 'delete',
	path: '/{id}',
	'x-viewer-policy': 'writer',
	tags: ['relationships'],
	summary: 'Delete relationship',
	request: {
		params: idParamSchema,
	},
	responses: {
		200: {
			description: 'Relationship deleted',
			content: { 'application/json': { schema: z.object({ deleted: z.boolean() }) } },
		},
		404: {
			description: 'Relationship not found',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(deleteRelationshipRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const workspaceId = c.req.header('X-Workspace-Id')
	const { id } = c.req.valid('param')

	const [existing] = await db.select().from(relationships).where(eq(relationships.id, id)).limit(1)

	if (!existing) return c.json(createApiError('NOT_FOUND', 'Relationship not found'), 404)

	// Verify actor is a member of the workspace that owns the source endpoint.
	// The endpoint may live in `objects` OR `files` (Slice 1) — a check that
	// hits `objects` only 404s on file-endpoint edges, which is the DELETE bug
	// the bet spec flagged. Fetch both in parallel and take the first hit.
	const [sourceObjectRows, sourceFileRows] = await Promise.all([
		db
			.select({ workspaceId: objects.workspaceId })
			.from(objects)
			.where(eq(objects.id, existing.sourceId))
			.limit(1),
		db
			.select({ workspaceId: files.workspaceId })
			.from(files)
			.where(eq(files.id, existing.sourceId))
			.limit(1),
	])
	const sourceWorkspaceId = sourceObjectRows[0]?.workspaceId ?? sourceFileRows[0]?.workspaceId
	if (!sourceWorkspaceId || !(await isWorkspaceWriter(db, actorId, sourceWorkspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Relationship not found'), 404)
	}

	// A relationship has no workspace column; sourceWorkspaceId is the workspace that owns
	// its source endpoint, and that is where the trash entry belongs.
	await db.transaction(async (tx) => {
		await moveToTrash(tx, {
			workspaceId: sourceWorkspaceId,
			kind: 'relationship',
			entityId: id,
			row: existing,
			deletedBy: actorId,
		})
		await tx.delete(relationships).where(eq(relationships.id, id))
	})

	if (workspaceId) {
		await recordEvent(db, {
			workspaceId,
			actorId,
			action: 'deleted',
			entityType: 'relationship',
			entityId: id,
			data: existing,
		})
	}

	return c.json({ deleted: true })
}) as RouteHandler<typeof deleteRelationshipRoute, Env>)

// POST /api/relationships/:id/confirm
// A possible duplicate is a `duplicates` link carrying `metadata.pending: true`. Confirming
// clears that flag so it reads as a normal duplicates link. Neither end item changes.
const confirmRelationshipRoute = createRoute({
	method: 'post',
	path: '/{id}/confirm',
	'x-viewer-policy': 'writer',
	tags: ['relationships'],
	summary: 'Confirm a possible duplicate',
	request: {
		params: idParamSchema,
	},
	responses: {
		200: {
			description: 'Link confirmed (already confirmed links are returned as they are)',
			content: { 'application/json': { schema: relationshipResponseSchema } },
		},
		400: {
			description: 'Only a duplicates link can be confirmed',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Relationship not found',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(confirmRelationshipRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const workspaceId = c.req.header('X-Workspace-Id')
	const { id } = c.req.valid('param')

	const [existing] = await db.select().from(relationships).where(eq(relationships.id, id)).limit(1)
	// A closed link is history, not something to confirm.
	if (!existing || existing.endedAt) {
		return c.json(createApiError('NOT_FOUND', 'Relationship not found'), 404)
	}

	// Same ownership rule as delete: the caller must write in the workspace that owns the source.
	const [sourceRow] = await db
		.select({ workspaceId: objects.workspaceId })
		.from(objects)
		.where(eq(objects.id, existing.sourceId))
		.limit(1)
	if (!sourceRow || !(await isWorkspaceWriter(db, actorId, sourceRow.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Relationship not found'), 404)
	}

	if (existing.type !== 'duplicates') {
		return c.json(createApiError('BAD_REQUEST', 'Only a duplicates link can be confirmed'), 400)
	}

	const { pending: wasPending, ...rest } = (existing.metadata ?? {}) as Record<string, unknown>
	if (wasPending === undefined) return c.json(serialize(existing), 200)

	const [updated] = await db
		.update(relationships)
		.set({ metadata: Object.keys(rest).length > 0 ? rest : null })
		.where(eq(relationships.id, id))
		.returning()
	if (!updated) return c.json(createApiError('NOT_FOUND', 'Relationship not found'), 404)

	if (workspaceId) {
		await recordEvent(db, {
			workspaceId,
			actorId,
			action: 'updated',
			entityType: 'relationship',
			entityId: id,
			data: { changes: [{ field: 'pending', old: wasPending, new: null }] },
		})
	}

	return c.json(serialize(updated), 200)
}) as RouteHandler<typeof confirmRelationshipRoute, Env>)

export default app
