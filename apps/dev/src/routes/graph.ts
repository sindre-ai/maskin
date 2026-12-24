import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { objects, relationships, workspaces } from '@maskin/db/schema'
import { getAllValidTypes, getEnabledModuleIds } from '@maskin/module-sdk'
import { type TypeRules, createGraphSchema } from '@maskin/shared'
import { and, eq, inArray } from 'drizzle-orm'
import {
	CLIENT_SOURCE_HEADER,
	maybeEmitKnowledgeReferenceFromEdge,
	resolveCreatedVia,
} from '../lib/analytics/knowledge-events'
import {
	trackDuplicateCandidatesReturned,
	trackObjectCreated,
} from '../lib/analytics/object-events'
import { trackSupportItemOpened } from '../lib/analytics/support-events'
import {
	contactDuplicateConflict,
	contactLinkedinSlug,
	findContactDuplicate,
} from '../lib/contact-dedup'
import { createApiError, createInvalidTypeError, validationFailureHook } from '../lib/errors'
import { capturePosthogRelationshipCreated, recordEvent } from '../lib/events/record-event'
import {
	findKnowledgeDuplicate,
	isDuplicateTitle,
	isKnowledgeTitleUniqueViolation,
	normalizeTitle,
} from '../lib/knowledge-dedup'
import { checkLinksAgainstTypeRules } from '../lib/link-pair-check'
import { logger } from '../lib/logger'
import { draftMailboxWarning } from '../lib/mailbox-gap'
import {
	errorSchema,
	objectResponseSchema,
	relationshipResponseSchema,
	workspaceIdHeader,
} from '../lib/openapi-schemas'
import { openLinkConflictTarget, openLinks } from '../lib/relationship-links'
import { deriveEndpointKinds, findEndpointIdsInWorkspace } from '../lib/relationships-endpoint-kind'
import { runLimited } from '../lib/run-limited'
import { serialize } from '../lib/serialize'
import {
	checkPossibleDuplicateTarget,
	findSimilarItems,
	insertPendingDuplicateLink,
} from '../lib/similar-items'
import { checkTaskInitialStatus } from '../lib/task-initial-status'
import { reportTypeRuleRefusals, typeRuleRefusalBody } from '../lib/type-rule-refusal'
import type { WorkspaceSettings } from '../lib/types'
import { assertWorkspaceWriterRole } from '../lib/workspace-auth'
import { autoSubscribe } from '../services/subscriptions'

type Env = {
	Variables: {
		db: Database
		actorId: string
		/** Caller's role in the X-Workspace-Id workspace, set by authMiddleware. */
		workspaceRole?: string
		actorType: string
		/** Set by app-factory when the request carried a well-formed
		 * `X-Maskin-Session-Id` header — the S2 writer hook reads it to attribute
		 * batched object creations to their originating session. */
		maskinSessionId?: string
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const graphResponseSchema = z.object({
	nodes: z.array(objectResponseSchema.extend({ $id: z.string() })),
	edges: z.array(relationshipResponseSchema),
})

const createGraphRoute = createRoute({
	method: 'post',
	path: '/',
	'x-viewer-policy': 'writer',
	tags: ['Graph'],
	summary: 'Create objects and relationships in a single atomic operation',
	description:
		'Accepts a graph of nodes (objects) and edges (relationships) with client-side temporary IDs ($id) for cross-referencing. All operations run in a single database transaction.',
	request: {
		headers: workspaceIdHeader,
		body: {
			content: {
				'application/json': {
					schema: createGraphSchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: { 'application/json': { schema: graphResponseSchema } },
			description: 'Graph created',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Workspace, or an edge source or target, not found',
		},
		409: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'A knowledge node duplicates an existing or sibling knowledge object',
		},
		500: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Internal server error',
		},
	},
})

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

app.openapi(createGraphRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const body = c.req.valid('json')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))

	// Validate workspace exists
	const [workspace] = await db
		.select()
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.limit(1)

	if (!workspace) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}

	// Validate unique $ids
	const ids = body.nodes.map((n) => n.$id)
	if (new Set(ids).size !== ids.length) {
		return c.json(
			createApiError('BAD_REQUEST', 'Duplicate $id values in nodes', [
				{ field: 'nodes.$id', message: 'Each node must have a unique $id' },
			]),
			400,
		)
	}

	// Validate object types against enabled extensions
	const settings = workspace.settings as WorkspaceSettings
	const enabledModules = getEnabledModuleIds(settings as Record<string, unknown>)
	const validTypes = getAllValidTypes(enabledModules, settings)
	for (const node of body.nodes) {
		if (!validTypes.includes(node.type)) {
			return c.json(createInvalidTypeError(node.type, `nodes[${node.$id}].type`, validTypes), 400)
		}
	}

	// Resolve each node's effective status:
	//   - Bets always land at `opportunity` (the founders' go/no-go gate) — the caller
	//     value is ignored. Prevents agents from programmatically skipping intake
	//     by creating bets already in `define`/`active`/etc.
	//   - Every other type requires a caller-supplied status.
	// Values are then validated against the workspace's configured status list.
	const statuses = settings?.statuses
	const resolvedStatuses = new Map<string, string>()
	for (const node of body.nodes) {
		const resolved = node.type === 'bet' ? 'opportunity' : node.status
		if (resolved === undefined) {
			return c.json(
				createApiError(
					'BAD_REQUEST',
					`Missing status for type '${node.type}' on node '${node.$id}'`,
					[
						{
							field: `nodes[${node.$id}].status`,
							message: `status is required for type '${node.type}'`,
						},
					],
				),
				400,
			)
		}
		resolvedStatuses.set(node.$id, resolved)

		const taskStatusError = checkTaskInitialStatus({
			type: node.type,
			status: resolved,
			actorId,
			field: `nodes[${node.$id}].status`,
		})
		if (taskStatusError) return c.json(taskStatusError, 400)

		const validStatuses = statuses?.[node.type]
		if (validStatuses && !validStatuses.includes(resolved)) {
			return c.json(
				createApiError(
					'BAD_REQUEST',
					`Invalid status '${resolved}' for type '${node.type}' on node '${node.$id}'`,
					[
						{
							field: `nodes[${node.$id}].status`,
							message: `'${resolved}' is not valid for type '${node.type}'`,
							expected: validStatuses.map((s) => `'${s}'`).join(' | '),
							received: `'${resolved}'`,
						},
					],
					`Valid statuses for '${node.type}': ${validStatuses.join(', ')}`,
				),
				400,
			)
		}
	}

	// Reject knowledge nodes that duplicate an existing (non-archived) knowledge
	// object, or a sibling knowledge node earlier in this same batch.
	const seenKnowledgeTitles: { $id: string; normalized: string }[] = []
	for (const node of body.nodes) {
		if (node.type !== 'knowledge') continue
		const normalized = normalizeTitle(node.title ?? '')
		if (!normalized) continue

		const sibling = seenKnowledgeTitles.find((seen) =>
			isDuplicateTitle(seen.normalized, normalized),
		)
		if (sibling) {
			return c.json(
				createApiError(
					'CONFLICT',
					`Node '${node.$id}' duplicates node '${sibling.$id}' in the same request`,
					[
						{
							field: `nodes[${node.$id}].title`,
							message: 'Title matches or overlaps another knowledge node in this batch',
							received: `'${node.title}'`,
						},
					],
					'Merge the two knowledge nodes into one, or give them distinct titles.',
				),
				409,
			)
		}
		seenKnowledgeTitles.push({ $id: node.$id, normalized })

		const duplicate = await findKnowledgeDuplicate(db, workspaceId, node.title)
		if (duplicate) {
			return c.json(
				createApiError(
					'CONFLICT',
					`Node '${node.$id}' duplicates an existing knowledge object: '${duplicate.title}' (${duplicate.id})`,
					[
						{
							field: `nodes[${node.$id}].title`,
							message: 'Title matches or overlaps an existing, non-archived knowledge object',
							received: `'${node.title}'`,
						},
					],
					`Update the existing object (PATCH /api/objects/${duplicate.id}) or link them with a 'duplicates' relationship instead of creating a new one.`,
				),
				409,
			)
		}
	}

	// Reject contact nodes whose LinkedIn profile already belongs to an existing
	// (non-archived) contact, or to a sibling contact node earlier in this batch.
	const seenContactSlugs = new Map<string, string>()
	for (const node of body.nodes) {
		if (node.type !== 'contact') continue
		const slug = contactLinkedinSlug(node.metadata)
		if (!slug) continue
		const received = (node.metadata as Record<string, unknown>).linkedin_url

		const siblingId = seenContactSlugs.get(slug)
		if (siblingId) {
			return c.json(
				createApiError(
					'CONFLICT',
					`Node '${node.$id}' has the same LinkedIn profile as node '${siblingId}' in the same request`,
					[
						{
							field: `nodes[${node.$id}].metadata.linkedin_url`,
							message: 'LinkedIn profile matches another contact node in this batch',
							received: `'${String(received)}'`,
						},
					],
					'Merge the two contact nodes into one.',
				),
				409,
			)
		}
		seenContactSlugs.set(slug, node.$id)

		const duplicate = await findContactDuplicate(db, workspaceId, node.metadata)
		if (duplicate) {
			return c.json(
				contactDuplicateConflict(duplicate, {
					field: `nodes[${node.$id}].metadata.linkedin_url`,
					received,
					prefix: `Node '${node.$id}' has the LinkedIn profile of an existing contact`,
				}),
				409,
			)
		}
	}

	// Validate edge references
	const nodeIds = new Set(ids)
	for (const edge of body.edges) {
		const sourceIsRef = nodeIds.has(edge.source)
		const sourceIsUuid = UUID_REGEX.test(edge.source)
		if (!sourceIsRef && !sourceIsUuid) {
			return c.json(
				createApiError('BAD_REQUEST', `Edge source '${edge.source}' is not a valid $id or UUID`, [
					{
						field: 'edges.source',
						message: 'Must reference a node $id or be a valid UUID',
						received: `'${edge.source}'`,
					},
				]),
				400,
			)
		}

		const targetIsRef = nodeIds.has(edge.target)
		const targetIsUuid = UUID_REGEX.test(edge.target)
		if (!targetIsRef && !targetIsUuid) {
			return c.json(
				createApiError('BAD_REQUEST', `Edge target '${edge.target}' is not a valid $id or UUID`, [
					{
						field: 'edges.target',
						message: 'Must reference a node $id or be a valid UUID',
						received: `'${edge.target}'`,
					},
				]),
				400,
			)
		}
	}

	// Every pre-existing endpoint must live in the caller's workspace. Node $id
	// references resolve to rows created below, so only bare UUIDs are checked.
	// A foreign id answers 404 before any node or edge is written.
	const externalRefs = new Set<string>()
	for (const edge of body.edges) {
		if (!nodeIds.has(edge.source)) externalRefs.add(edge.source)
		if (!nodeIds.has(edge.target)) externalRefs.add(edge.target)
	}
	if (externalRefs.size > 0) {
		const known = await findEndpointIdsInWorkspace(db, workspaceId, [...externalRefs])
		for (const ref of externalRefs) {
			if (!known.has(ref)) {
				return c.json(createApiError('NOT_FOUND', 'Edge source or target not found'), 404)
			}
		}
	}

	// A node may name an existing item of the same type it possibly repeats. Checked before anything
	// is written, so a bad id answers 404 or 400 with nothing created.
	for (const node of body.nodes) {
		if (!node.possible_duplicate_of) continue
		const target = await checkPossibleDuplicateTarget(db, {
			workspaceId,
			targetId: node.possible_duplicate_of,
			type: node.type,
		})
		if (!target.ok && target.reason === 'not_found') {
			return c.json(
				createApiError('NOT_FOUND', `Node '${node.$id}': possible_duplicate_of object not found`),
				404,
			)
		}
		if (!target.ok && target.reason === 'type_mismatch') {
			return c.json(
				createApiError(
					'BAD_REQUEST',
					`Node '${node.$id}': possible_duplicate_of must be an existing '${node.type}', not a '${target.actualType}'`,
					[
						{
							field: `nodes[${node.$id}].possible_duplicate_of`,
							message: 'The item this one may repeat must be of the same type',
							received: `'${target.actualType}'`,
						},
					],
				),
				400,
			)
		}
	}

	// The closest existing items of the same type for each node, found before the insert so a node
	// cannot match itself or a sibling. Listed in the answer; the create goes ahead whatever it finds.
	const similarByNode = new Map<string, Awaited<ReturnType<typeof findSimilarItems>>>()
	await runLimited(
		4,
		body.nodes.map((node) => async () => {
			similarByNode.set(
				node.$id,
				await findSimilarItems(db, { workspaceId, type: node.type, title: node.title }),
			)
		}),
	)

	// A type may list the types it can link to. Checked before anything is written, so a refused
	// edge leaves no node behind. A node made in this batch is known by its $id and its type.
	const linkRefusals = await checkLinksAgainstTypeRules(
		db,
		workspaceId,
		body.edges.map((e) => ({ sourceId: e.source, targetId: e.target, type: e.type })),
		new Map(body.nodes.map((n) => [n.$id, n.type])),
		(workspace.settings as { type_rules?: TypeRules } | null)?.type_rules ?? {},
	)
	if (linkRefusals.length > 0) {
		reportTypeRuleRefusals(linkRefusals, {
			workspaceId,
			actorId,
			actorType: c.get('actorType'),
			header: (name) => c.req.header(name),
		})
		return c.json(typeRuleRefusalBody(linkRefusals), 400)
	}

	// Execute everything in a transaction
	let result: {
		nodes: (typeof objects.$inferSelect & { $id: string })[]
		edges: (typeof relationships.$inferSelect)[]
	}
	try {
		result = await db.transaction(async (tx) => {
			// 1. Create all nodes
			const idMap = new Map<string, string>()
			const createdNodes: (typeof objects.$inferSelect & { $id: string })[] = []

			for (const node of body.nodes) {
				const status = resolvedStatuses.get(node.$id)
				if (status === undefined) {
					throw new Error(`Missing resolved status for node '${node.$id}'`)
				}
				const [created] = await tx
					.insert(objects)
					.values({
						workspaceId,
						type: node.type,
						title: node.title,
						content: node.content,
						status,
						metadata: node.metadata,
						driver: node.driver,
						createdBy: actorId,
					})
					.returning()

				if (!created) {
					throw new Error(`Failed to create node '${node.$id}'`)
				}
				idMap.set(node.$id, created.id)
				createdNodes.push({ ...created, $id: node.$id })

				await recordEvent(tx, {
					workspaceId,
					actorId,
					action: 'created',
					entityType: node.type,
					entityId: created.id,
					data: created,
					provenance: { sessionId: c.get('maskinSessionId'), entityKind: 'object' },
				})

				if (node.possible_duplicate_of) {
					const link = await insertPendingDuplicateLink(tx, {
						newId: created.id,
						existingId: node.possible_duplicate_of,
						actorId,
					})
					if (link) {
						await recordEvent(tx, {
							workspaceId,
							actorId,
							action: 'created',
							entityType: 'relationship',
							entityId: link.id,
							data: link,
						})
					}
				}
			}

			// 2. Resolve edge references and create relationships
			const createdEdges: (typeof relationships.$inferSelect)[] = []

			// Collect pre-existing endpoint ids and derive their kind via the
			// centralised helper. Newly-created nodes in this batch are always
			// objects (the batch spec doesn't accept file $ids); external ids may
			// resolve to files. Precedence: newly-created > files > objects.
			const externalEndpointIds = new Set<string>()
			for (const edge of body.edges) {
				const sourceId = idMap.get(edge.source) ?? edge.source
				const targetId = idMap.get(edge.target) ?? edge.target
				if (!createdNodes.find((n) => n.id === sourceId)) externalEndpointIds.add(sourceId)
				if (!createdNodes.find((n) => n.id === targetId)) externalEndpointIds.add(targetId)
			}
			const externalKindById = await deriveEndpointKinds(tx, workspaceId, [...externalEndpointIds])

			for (const edge of body.edges) {
				const sourceId = idMap.get(edge.source) ?? edge.source
				const targetId = idMap.get(edge.target) ?? edge.target

				const isSourceNew = createdNodes.find((n) => n.id === sourceId)
				const isTargetNew = createdNodes.find((n) => n.id === targetId)
				const sourceType = isSourceNew ? 'object' : (externalKindById.get(sourceId) ?? 'object')
				const targetType = isTargetNew ? 'object' : (externalKindById.get(targetId) ?? 'object')

				// Idempotent on (source_id, target_id, type). A duplicate edge in the
				// same graph payload — or one already present in the DB — resolves to
				// the existing row without re-firing the audit event or T2's
				// `workspace_knowledge_referenced` ship-metric emit.
				const insertedEdges = await tx
					.insert(relationships)
					.values({
						sourceType,
						sourceId,
						targetType,
						targetId,
						type: edge.type,
						createdBy: actorId,
					})
					.onConflictDoNothing(openLinkConflictTarget)
					.returning()

				let created = insertedEdges[0]
				const isNewInsert = Boolean(created)
				if (!created) {
					const [existing] = await tx
						.select()
						.from(relationships)
						.where(
							and(
								openLinks,
								eq(relationships.sourceId, sourceId),
								eq(relationships.targetId, targetId),
								eq(relationships.type, edge.type),
							),
						)
						.limit(1)
					if (!existing) {
						throw new Error(`Failed to create edge from '${edge.source}' to '${edge.target}'`)
					}
					created = existing
				}
				createdEdges.push(created)

				if (isNewInsert) {
					await recordEvent(tx, {
						workspaceId,
						actorId,
						action: 'created',
						entityType: 'relationship',
						entityId: created.id,
						data: created,
					})

					// PostHog · same ship-metric as the flat POST /relationships path,
					// so `relationship_created` fires once per new edge regardless of
					// the surface that wrote it. Fire-and-forget.
					capturePosthogRelationshipCreated(actorId, {
						workspaceId,
						sourceType: created.sourceType,
						targetType: created.targetType,
						type: created.type,
					})

					// Ship-metric auto-emit when a fresh `derived_from` edge points at
					// a `knowledge` object.
					await maybeEmitKnowledgeReferenceFromEdge(tx, {
						workspaceId,
						actorId,
						edgeType: created.type,
						sourceId: created.sourceId,
						targetId: created.targetId,
					})
				}
			}

			return { nodes: createdNodes, edges: createdEdges }
		})
	} catch (err) {
		// TOCTOU backstop: concurrent graph batches whose knowledge nodes share a
		// title can both pass findKnowledgeDuplicate(); the partial unique index
		// in migration 0047 rejects the loser inside the tx. Look up the winning
		// row so the 409 body still points at a concrete existing object.
		if (isKnowledgeTitleUniqueViolation(err)) {
			const conflicting = body.nodes.find((n) => n.type === 'knowledge' && n.title)
			const existing = conflicting
				? await findKnowledgeDuplicate(db, workspaceId, conflicting.title)
				: null
			return c.json(
				createApiError(
					'CONFLICT',
					existing
						? `A knowledge node in this batch duplicates an existing knowledge object: '${existing.title}' (${existing.id})`
						: 'A concurrent write produced a duplicate knowledge title',
					[
						{
							field: conflicting ? `nodes[${conflicting.$id}].title` : 'nodes',
							message:
								'Title matches an existing, non-archived knowledge object (concurrent-write backstop)',
							received: conflicting ? `'${conflicting.title}'` : undefined,
						},
					],
					existing
						? `Update the existing object (PATCH /api/objects/${existing.id}) or link them with a 'duplicates' relationship instead of creating a new one.`
						: 'Retry the request; a concurrent write claimed this title.',
				),
				409,
			)
		}
		logger.error('Graph transaction failed', { error: String(err) })
		return c.json(createApiError('INTERNAL_ERROR', 'Failed to create graph'), 500)
	}

	// Auto-subscribe the creator to every node so they're notified about future
	// comments. Mirrors POST /api/objects; runs outside the transaction for the
	// same reason — a subscription failure must not roll back graph creation.
	for (const node of result.nodes) {
		await autoSubscribe(db, {
			workspaceId,
			actorId,
			entityType: 'object',
			entityId: node.id,
			source: 'author',
		})
	}

	// One object_created per node, same as POST /api/objects.
	const createdVia = resolveCreatedVia(c.req.header(CLIENT_SOURCE_HEADER), c.get('actorType'))
	for (const node of result.nodes) {
		void trackObjectCreated({
			workspaceId,
			actorId,
			objectId: node.id,
			objectType: node.type,
			createdVia,
		})
		void trackDuplicateCandidatesReturned({
			workspaceId,
			actorId,
			objectId: node.id,
			objectType: node.type,
			matchCount: similarByNode.get(node.$id)?.length ?? 0,
		})
		void trackSupportItemOpened({
			workspaceId,
			actorId,
			objectId: node.id,
			objectType: node.type,
			metadata: node.metadata,
		})
	}

	// Build a title lookup for every object referenced by an edge. Newly created
	// nodes already have titles in-hand; for edges that point at pre-existing
	// objects, fetch their titles in a single batch so the response can include
	// sourceTitle/targetTitle on every edge.
	const titleById = new Map<string, string | null>()
	for (const node of result.nodes) {
		titleById.set(node.id, node.title ?? null)
	}
	const externalIds = new Set<string>()
	for (const edge of result.edges) {
		if (!titleById.has(edge.sourceId)) externalIds.add(edge.sourceId)
		if (!titleById.has(edge.targetId)) externalIds.add(edge.targetId)
	}
	if (externalIds.size > 0) {
		const externalRows = await db
			.select({ id: objects.id, title: objects.title })
			.from(objects)
			.where(and(eq(objects.workspaceId, workspaceId), inArray(objects.id, [...externalIds])))
		for (const row of externalRows) titleById.set(row.id, row.title ?? null)
	}

	// An agent that saves an email draft it could not send is told now, not when the approved send
	// fails. A warning only: the draft is saved either way.
	const actorType = c.get('actorType')
	const mailboxWarnings = await Promise.all(
		result.nodes.map((n) =>
			draftMailboxWarning(db, { workspaceId, actorId, actorType, object: n }),
		),
	)

	const response = {
		nodes: result.nodes.map((n, i) => ({
			...serialize(n),
			$id: n.$id,
			similar_items: similarByNode.get(n.$id) ?? [],
			...(mailboxWarnings[i] ? { warnings: [mailboxWarnings[i]] } : {}),
		})),
		edges: result.edges.map((e) => ({
			...serialize(e),
			sourceTitle: titleById.get(e.sourceId) ?? null,
			targetTitle: titleById.get(e.targetId) ?? null,
		})),
	}

	return c.json(response as z.infer<typeof graphResponseSchema>, 201)
})

export default app
