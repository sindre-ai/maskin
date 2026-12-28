import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { events, files, objects, subscriptions } from '@maskin/db/schema'
import {
	type DecisionDraft,
	commentDecisionSchema,
	markReadBodySchema,
	markUnreadBodySchema,
	objectPreviewSchema,
	parseCommentDecision,
	subscribeBodySchema,
	subscribersQuerySchema,
	unreadQuerySchema,
	unsubscribeBodySchema,
} from '@maskin/shared'
import { and, count, eq, gt, inArray, max, ne, sql } from 'drizzle-orm'
import { foldCommentAmendments } from '../lib/comment-amendments'
import { createApiError, validationFailureHook } from '../lib/errors'
import { findFinishedDraftCards } from '../lib/for-you-visibility'
import { withDeliveryStates } from '../lib/object-delivery'
import { buildObjectPreview } from '../lib/object-preview'
import { errorSchema, objectResponseSchema, workspaceIdHeader } from '../lib/openapi-schemas'
import { serialize } from '../lib/serialize'
import { unreadCandidateEntityIds } from '../lib/unread-candidates'
import {
	autoSubscribe,
	getSubscribers,
	markRead as markReadService,
	markUnread as markUnreadService,
	unsubscribe as unsubscribeService,
} from '../services/subscriptions'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

/**
 * Per-entity-type workspace membership check. Returns true if the entity
 * exists in the given workspace. Every value of `subscribableEntityTypeSchema`
 * MUST have a verifier here — otherwise `verifyEntityInWorkspace` throws and
 * the route fails loud (500), preventing a silent cross-workspace info leak
 * when new entity types are added to the schema but not wired up here.
 */
const entityWorkspaceVerifiers: Record<
	string,
	(db: Database, workspaceId: string, entityId: string) => Promise<boolean>
> = {
	object: async (db, workspaceId, entityId) => {
		const [row] = await db
			.select({ id: objects.id })
			.from(objects)
			.where(and(eq(objects.id, entityId), eq(objects.workspaceId, workspaceId)))
			.limit(1)
		return Boolean(row)
	},
}

async function verifyEntityInWorkspace(
	db: Database,
	workspaceId: string,
	entityType: string,
	entityId: string,
): Promise<boolean> {
	const verifier = entityWorkspaceVerifiers[entityType]
	if (!verifier) {
		throw new Error(
			`No workspace verifier registered for entity_type='${entityType}'. Add one to entityWorkspaceVerifiers in routes/subscriptions.ts before exposing this type via the API.`,
		)
	}
	return verifier(db, workspaceId, entityId)
}

const subscribersResponseSchema = z.object({
	actors: z.array(
		z.object({
			id: z.string().uuid(),
			type: z.string(),
			name: z.string(),
		}),
	),
})

// The decision as the feed returns it: each draft also carries the `preview` of the
// object behind it. Response only, so it is not part of what an agent can write.
const feedDraftSchema = z.object({
	id: z.string().optional(),
	object_id: z.string().optional(),
	file_id: z.string().optional(),
	label: z.string().optional(),
	to: z.string().optional(),
	body: z.string().optional(),
	preview: objectPreviewSchema.optional(),
	// What the card needs to draw a file without a second lookup of its metadata. The
	// content itself is fetched by the client, so a large file never rides in the feed.
	file: z
		.object({
			id: z.string().uuid(),
			name: z.string(),
			mime_type: z.string(),
			size_bytes: z.number(),
		})
		.optional(),
})
export const feedDecisionSchema = commentDecisionSchema.extend({
	draft: feedDraftSchema.optional(),
	drafts: z.array(feedDraftSchema).optional(),
})
type FeedDraft = z.infer<typeof feedDraftSchema>

const unreadItemSchema = z.object({
	entity_type: z.string(),
	entity_id: z.string().uuid(),
	// Total unread activity count. For You only surfaces comments that actually
	// @-mention the current actor (action='commented', data.mentions contains
	// their actor id) — see the query below. The one exception is an
	// onboarding_session object, whose coach replies all count as unread
	// regardless of mention, since the coach doesn't @-mention on every turn.
	unread_count: z.number(),
	// Count of unread events that actually @-mention the current actor. Equal to
	// unread_count for every entity except onboarding_session objects, where a
	// coach reply can be unread (non-zero unread_count) without mentioning the
	// actor (mentioning_unread_count stays 0).
	mentioning_unread_count: z.number(),
	// Highest attention score (1-5) among this entity's unread comments — same
	// join scope as unread_count (so an onboarding coach reply's score counts
	// even without a mention). null when none of the unread comments carry an
	// attention score — the Priority sort on For You treats that as the lowest
	// tier, below any scored comment.
	max_unread_attention: z.number().nullable(),
	latest_event_id: z.number().nullable(),
	latest_activity_at: z.string().nullable(),
	object: objectResponseSchema.optional(),
	// The comment that put this card in the feed. Every For You item exists
	// because an agent @-mentioned the reader (see the join predicate below), so
	// the card leads with this rather than with the object's own title and
	// description — those are stable across every mention on the object, and are
	// one click away on the object page.
	latest_mention: z
		.object({
			event_id: z.number(),
			actor_id: z.string().uuid().nullable(),
			created_at: z.string(),
			// The whole comment. For You is where the reader decides, so the card
			// must not send them elsewhere to finish reading the ask; the body is
			// bounded by createCommentSchema's COMMENT_MAX_LENGTH cap.
			content: z.string(),
			attention: z.number().nullable(),
			// Present only when the agent asked for a structured decision. The
			// card renders its options as the buttons the reader taps.
			decision: feedDecisionSchema.nullable(),
			// The run that wrote the comment; null when a person wrote it. Analytics only.
			session_id: z.string().uuid().nullable().optional(),
		})
		.optional(),
})

type LatestMention = NonNullable<z.infer<typeof unreadItemSchema>['latest_mention']>

/**
 * Projects a `commented` event row into the feed's mention payload.
 *
 * The decision block is re-parsed rather than trusted: it was validated on the
 * way in, but rows predating that gate — or written by a future caller that
 * skips it — would otherwise reach the card as a malformed set of buttons. A
 * block that no longer parses degrades to `null`, and the card falls back to
 * rendering the comment body.
 */
export function toLatestMention(event: typeof events.$inferSelect): LatestMention {
	const data = (event.data ?? {}) as Record<string, unknown>
	const rawContent = typeof data.content === 'string' ? data.content : ''
	const attention = Number(data.attention)
	const decision = parseCommentDecision(data.decision)

	return {
		event_id: Number(event.id),
		actor_id: event.actorId ?? null,
		created_at:
			event.createdAt instanceof Date ? event.createdAt.toISOString() : String(event.createdAt),
		content: rawContent,
		attention: Number.isFinite(attention) ? attention : null,
		decision,
		session_id: typeof data.authorSessionId === 'string' ? data.authorSessionId : null,
	}
}

/** Longest draft body the card is sent. The schema caps a stored body at the same length. */
const DRAFT_BODY_MAX = 20_000

/**
 * Fills `decision.draft.body` from the draft object's CURRENT description, so the
 * card shows what the object says now, not what it said when the comment was
 * posted. Objects the feed already loaded for its cards are reused; the rest
 * come in one keyed query, scoped to the workspace so a draft cannot point at a
 * foreign object. A draft whose object is gone or empty falls back to a stored
 * `body`, and with neither it is dropped rather than sent as an empty box.
 */
export async function fillDraftBodies(
	db: Database,
	workspaceId: string,
	mentions: LatestMention[],
	loaded: Map<string, typeof objects.$inferSelect>,
): Promise<void> {
	const allDrafts = mentions.flatMap((m) => [
		...(m.decision?.draft ? [m.decision.draft] : []),
		...(m.decision?.drafts ?? []),
	])
	const missing = [
		...new Set(
			allDrafts.flatMap((d) => (d.object_id && !loaded.has(d.object_id) ? [d.object_id] : [])),
		),
	]
	const fetched = new Map<string, { content: string | null; metadata: unknown }>()
	if (missing.length > 0) {
		const rows = await db
			.select({ id: objects.id, content: objects.content, metadata: objects.metadata })
			.from(objects)
			.where(and(eq(objects.workspaceId, workspaceId), inArray(objects.id, missing)))
		for (const row of rows) fetched.set(row.id, row)
	}

	// Files a card is about: only the metadata, scoped to the workspace, so a card cannot
	// point at another workspace's file. The client fetches the bytes when it draws it.
	const fileIds = [...new Set(allDrafts.flatMap((d) => (d.file_id ? [d.file_id] : [])))]
	const fileById = new Map<string, NonNullable<FeedDraft['file']>>()
	if (fileIds.length > 0) {
		const rows = await db
			.select({
				id: files.id,
				name: files.name,
				mimeType: files.mimeType,
				sizeBytes: files.sizeBytes,
			})
			.from(files)
			.where(and(eq(files.workspaceId, workspaceId), inArray(files.id, fileIds)))
		for (const row of rows) {
			fileById.set(row.id, {
				id: row.id,
				name: row.name,
				mime_type: row.mimeType,
				size_bytes: row.sizeBytes,
			})
		}
	}

	// One draft, filled from its object's live text, or null when there is nothing
	// to show (object gone or empty, and no stored body).
	const fill = (draft: DecisionDraft): FeedDraft | null => {
		// A card about a file shows the file. It needs no text of its own, and a file that is
		// gone or in another workspace falls through to the stored body, if there is one.
		const file = draft.file_id ? fileById.get(draft.file_id) : undefined
		if (file) {
			return { ...draft, label: (draft.label ?? file.name).slice(0, 30), file }
		}
		const source = draft.object_id
			? (loaded.get(draft.object_id) ?? fetched.get(draft.object_id) ?? null)
			: null
		const live = source?.content ?? null
		const preview = source ? buildObjectPreview(source) : null
		// A previewable object shows its parsed text (the subject line is its own field);
		// anything else keeps showing the description as before.
		const text = preview ? preview.body : live
		const body = (text?.trim() ? text : draft.body)?.slice(0, DRAFT_BODY_MAX)
		if (!body) return null
		return {
			...draft,
			label: draft.label ?? preview?.label ?? 'Draft',
			body,
			...(preview ? { preview } : {}),
		}
	}

	for (const mention of mentions) {
		const decision = mention.decision
		if (!decision) continue
		if (decision.draft) decision.draft = fill(decision.draft) ?? undefined
		if (decision.drafts) {
			// A message with nothing to show is left out, the rest of the stack stays.
			const filled = decision.drafts.flatMap((d) => {
				const f = fill(d)
				return f ? [f] : []
			})
			decision.drafts = filled.length > 0 ? filled : undefined
		}
	}

	// Where each previewable draft stands (draft, approved, sent), so the card can show a
	// receipt instead of a Send button for a message that has already gone.
	const previewed = mentions.flatMap((m) =>
		[...(m.decision?.draft ? [m.decision.draft] : []), ...(m.decision?.drafts ?? [])].filter(
			(d) => d.preview && d.object_id,
		),
	)
	// One read of the events log for every draft on the page, not one per draft.
	const withState = await withDeliveryStates(
		db,
		workspaceId,
		previewed.flatMap((d) =>
			d.preview && d.object_id ? [{ objectId: d.object_id, preview: d.preview }] : [],
		),
	)
	let next = 0
	for (const d of previewed) {
		if (d.preview && d.object_id) d.preview = withState[next++]
	}
}

const unreadResponseSchema = z.object({
	items: z.array(unreadItemSchema),
})

// POST /api/subscriptions — manually subscribe the current actor.
const subscribeRoute = createRoute({
	method: 'post',
	path: '/',
	tags: ['Subscriptions'],
	summary: 'Subscribe current actor to an entity',
	request: {
		headers: workspaceIdHeader,
		body: { content: { 'application/json': { schema: subscribeBodySchema } } },
	},
	responses: {
		201: {
			description: 'Subscribed',
			content: { 'application/json': { schema: z.object({ subscribed: z.literal(true) }) } },
		},
		404: {
			description: 'Entity not found',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(subscribeRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const body = c.req.valid('json')

	const exists = await verifyEntityInWorkspace(db, workspaceId, body.entity_type, body.entity_id)
	if (!exists) return c.json(createApiError('NOT_FOUND', 'Entity not found'), 404)

	await autoSubscribe(db, {
		workspaceId,
		actorId,
		entityType: body.entity_type,
		entityId: body.entity_id,
		source: 'manual',
	})

	return c.json({ subscribed: true as const }, 201)
})

// DELETE /api/subscriptions — unsubscribe the current actor.
const unsubscribeRoute = createRoute({
	method: 'delete',
	path: '/',
	tags: ['Subscriptions'],
	summary: 'Unsubscribe current actor from an entity',
	request: {
		headers: workspaceIdHeader,
		body: { content: { 'application/json': { schema: unsubscribeBodySchema } } },
	},
	responses: {
		200: {
			description: 'Unsubscribed',
			content: { 'application/json': { schema: z.object({ unsubscribed: z.literal(true) }) } },
		},
	},
})

app.openapi(unsubscribeRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const body = c.req.valid('json')

	await unsubscribeService(db, {
		actorId,
		entityType: body.entity_type,
		entityId: body.entity_id,
	})

	return c.json({ unsubscribed: true as const }, 200)
})

// GET /api/subscriptions/subscribers?entity_type=…&entity_id=…
const listSubscribersRoute = createRoute({
	method: 'get',
	path: '/subscribers',
	tags: ['Subscriptions'],
	summary: 'List actors subscribed to an entity',
	request: {
		headers: workspaceIdHeader,
		query: subscribersQuerySchema,
	},
	responses: {
		200: {
			description: 'Subscribers',
			content: { 'application/json': { schema: subscribersResponseSchema } },
		},
		404: {
			description: 'Entity not found in this workspace',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(listSubscribersRoute, (async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { entity_type, entity_id } = c.req.valid('query')

	// Verify the entity belongs to the caller's workspace before exposing
	// its subscriber list — otherwise any workspace member could probe
	// cross-workspace entity IDs and read back W2's subscriber actors.
	const exists = await verifyEntityInWorkspace(db, workspaceId, entity_type, entity_id)
	if (!exists) return c.json(createApiError('NOT_FOUND', 'Entity not found'), 404)

	const rows = await getSubscribers(db, {
		workspaceId,
		entityType: entity_type,
		entityId: entity_id,
	})
	return c.json({ actors: rows })
}) as RouteHandler<typeof listSubscribersRoute, Env>)

// POST /api/subscriptions/read — advance the high-water-mark.
const markReadRoute = createRoute({
	method: 'post',
	path: '/read',
	tags: ['Subscriptions'],
	summary: 'Mark an entity as read up to a given event id',
	request: {
		headers: workspaceIdHeader,
		body: { content: { 'application/json': { schema: markReadBodySchema } } },
	},
	responses: {
		200: {
			description: 'Read state updated',
			content: { 'application/json': { schema: z.object({ updated: z.literal(true) }) } },
		},
		404: {
			description: 'Entity not found',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(markReadRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const body = c.req.valid('json')

	// Verify the entity belongs to the caller's workspace before writing a
	// read_state row — otherwise any workspace member could pollute the table
	// with rows pointing at foreign entity_ids they can't actually see.
	const exists = await verifyEntityInWorkspace(db, workspaceId, body.entity_type, body.entity_id)
	if (!exists) return c.json(createApiError('NOT_FOUND', 'Entity not found'), 404)

	await markReadService(db, {
		workspaceId,
		actorId,
		entityType: body.entity_type,
		entityId: body.entity_id,
		lastReadEventId: body.last_event_id,
	})

	return c.json({ updated: true as const }, 200)
})

// POST /api/subscriptions/unread — Slack-style toggle back to unread.
// Deletes the actor's read_state row so every event on the entity reappears
// in their unread feed on the next read. Mirrors the shape of `POST /read`
// (same entity_type + entity_id validation, same workspace-membership
// guard) but carries no last_event_id.
const markUnreadRoute = createRoute({
	method: 'post',
	path: '/unread',
	tags: ['Subscriptions'],
	summary: 'Mark an entity as unread (clear the actor’s read high-water-mark)',
	request: {
		headers: workspaceIdHeader,
		body: { content: { 'application/json': { schema: markUnreadBodySchema } } },
	},
	responses: {
		200: {
			description: 'Read state cleared',
			content: { 'application/json': { schema: z.object({ updated: z.literal(true) }) } },
		},
		404: {
			description: 'Entity not found',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(markUnreadRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const body = c.req.valid('json')

	// Same cross-workspace guard as POST /read — refuse to touch a row
	// pointing at an entity_id the caller can't actually see in this
	// workspace, even though the delete is scoped to the actor.
	const exists = await verifyEntityInWorkspace(db, workspaceId, body.entity_type, body.entity_id)
	if (!exists) return c.json(createApiError('NOT_FOUND', 'Entity not found'), 404)

	await markUnreadService(db, {
		actorId,
		entityType: body.entity_type,
		entityId: body.entity_id,
	})

	return c.json({ updated: true as const }, 200)
})

// GET /api/subscriptions/unread — entities the actor is subscribed to with unread > 0.
const listUnreadRoute = createRoute({
	method: 'get',
	path: '/unread',
	tags: ['Subscriptions'],
	summary: 'List entities with unread activity for the current actor',
	request: {
		headers: workspaceIdHeader,
		query: unreadQuerySchema,
	},
	responses: {
		200: {
			description: 'Unread items',
			content: { 'application/json': { schema: unreadResponseSchema } },
		},
	},
})

app.openapi(listUnreadRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { entity_type, include_recently_read: includeRecentlyRead } = c.req.valid('query')

	// Single query: for each (entity_type, entity_id) the actor is subscribed to
	// in this workspace, join the events that count as unread (id > last_read
	// and not by the viewer) plus, when the caller opted in, any read events
	// still within the recently-read window. `unread_count` is computed via
	// FILTER so a recently-read card returns unread_count = 0 while still
	// appearing in the feed.
	const lastReadExpr = sql<number>`coalesce(
		(select last_read_event_id from read_state
			where actor_id = ${actorId}
				and entity_type = ${subscriptions.entityType}
				and entity_id = ${subscriptions.entityId}),
		0
	)`

	const subConditions = [
		eq(subscriptions.workspaceId, workspaceId),
		eq(subscriptions.actorId, actorId),
	]
	if (entity_type) subConditions.push(eq(subscriptions.entityType, entity_type))

	// Only subscriptions that could produce an unread item are worth aggregating over; the join
	// below can match nothing else, so this changes the cost, never the answer.
	const candidateEntityIds = await unreadCandidateEntityIds(db, workspaceId, actorId)
	if (candidateEntityIds !== null) {
		if (candidateEntityIds.length === 0) return c.json({ items: [] })
		subConditions.push(inArray(subscriptions.entityId, candidateEntityIds))
	}

	// Restricts the join to events that could contribute a row: unread ones,
	// plus (when opted in) read events still inside a 48h window. Read events
	// outside the window drop here so aggregates don't scan the whole entity
	// history on hot threads. 48h covers the Today and Yesterday buckets the
	// ForYouDashboard renders (mirrors iOS Mail's mark-unread horizon).
	const readOrRecentPredicate = includeRecentlyRead
		? sql`(${events.id} > ${lastReadExpr} or ${events.createdAt} >= now() - interval '48 hours')`
		: sql`${events.id} > ${lastReadExpr}`

	// Per-event mention count: how many of the *unread* events on this entity
	// actually @-mention the current actor. Recently-read events never count
	// toward the mention pill even when they're joined.
	const mentioningUnreadCountExpr = sql<number>`coalesce(count(*) filter (where ${events.id} > ${lastReadExpr} and ${events.data}->'mentions' @> jsonb_build_array(${actorId}::text)), 0)::int`

	// True unread count regardless of whether recently-read events are joined.
	const unreadCountExpr = sql<number>`coalesce(count(${events.id}) filter (where ${events.id} > ${lastReadExpr}), 0)::int`

	// Highest attention score among this entity's *joined* unread comments, for
	// the Priority sort on For You — same join scope as unread_count (mentioning
	// comments, plus any onboarding_session coach reply regardless of mention;
	// see the join predicate below), not the narrower mentioning_unread_count
	// scope. Comments without an attention score don't contribute a value —
	// max() over an all-null filtered set returns null, which the frontend
	// sorts below any scored comment.
	const maxUnreadAttentionExpr = sql<
		number | null
	>`max((${events.data}->>'attention')::int) filter (where ${events.id} > ${lastReadExpr})`

	// Two surfaces land in the unread feed, both scoped to comments only (status-change,
	// terminal-bet and commitment-attention signals were dropped from For You, mentions are the
	// only trigger now):
	// (1) a comment that actually @-mentions this actor specifically. `data.mentions` is the
	//     per-comment array of actor ids passed on POST /api/events, checked with `@>`
	//     containment against this actor's own id, so a comment that mentions a different actor
	//     in the same workspace never counts.
	// (2) the onboarding coach conversation: any comment on an onboarding_session object the
	//     actor owns counts as unread regardless of mention, since the coach doesn't @-mention
	//     the human on every turn. Carve-out for a pre-existing, unrelated feature; everything
	//     else in the feed is mentions-only.
	//
	// They run as two queries and are merged below. Written as one join with an OR between the
	// two, the planner could not use events_commented_mentions_idx and read every comment on every
	// candidate thread (about 20,000 rows to keep 3,100, 3 to 5 s for one person).
	const mentionsActor = sql`${events.data}->'mentions' @> jsonb_build_array(${actorId}::text)`
	const aggregates = {
		entityType: subscriptions.entityType,
		entityId: subscriptions.entityId,
		unreadCount: unreadCountExpr,
		mentioningUnreadCount: mentioningUnreadCountExpr,
		maxUnreadAttention: maxUnreadAttentionExpr,
		latestEventId: max(events.id),
		latestActivityAt: max(events.createdAt),
	}
	// Implied by both branches; stated outright so the planner can use the comments-only partial
	// indexes events_ws_entity_commented_idx and events_commented_mentions_idx.
	const eventScope = and(
		eq(events.workspaceId, subscriptions.workspaceId),
		eq(events.entityId, subscriptions.entityId),
		ne(events.actorId, actorId),
		eq(events.action, 'commented'),
		readOrRecentPredicate,
	)

	const [mentionRows, onboardingRows] = await Promise.all([
		db
			.select(aggregates)
			.from(subscriptions)
			.innerJoin(
				events,
				and(eventScope, eq(events.entityType, subscriptions.entityType), mentionsActor),
			)
			.where(and(...subConditions))
			.groupBy(subscriptions.entityType, subscriptions.entityId)
			.having(gt(count(events.id), 0)),
		db
			.select(aggregates)
			.from(subscriptions)
			.innerJoin(
				objects,
				and(
					eq(subscriptions.entityType, 'object'),
					eq(objects.id, subscriptions.entityId),
					eq(objects.type, 'onboarding_session'),
				),
			)
			.innerJoin(
				events,
				and(
					eventScope,
					eq(events.entityType, 'object'),
					// A coach reply that also mentions the actor is already counted by the mention
					// query; leaving it out here keeps the two counts from overlapping when summed.
					sql`${mentionsActor} is not true`,
				),
			)
			.where(and(...subConditions))
			.groupBy(subscriptions.entityType, subscriptions.entityId)
			.having(gt(count(events.id), 0)),
	])

	// The two row sets cover disjoint events, so counts add. An entity in both (an onboarding
	// thread with a mention in it) becomes one row, as it was with the single query.
	const merged = new Map<string, (typeof mentionRows)[number]>()
	for (const r of [...mentionRows, ...onboardingRows]) {
		const key = `${r.entityType}:${r.entityId}`
		const prev = merged.get(key)
		if (!prev) {
			merged.set(key, r)
			continue
		}
		merged.set(key, {
			...prev,
			unreadCount: Number(prev.unreadCount) + Number(r.unreadCount),
			mentioningUnreadCount: Number(prev.mentioningUnreadCount) + Number(r.mentioningUnreadCount),
			maxUnreadAttention:
				prev.maxUnreadAttention == null
					? r.maxUnreadAttention
					: r.maxUnreadAttention == null
						? prev.maxUnreadAttention
						: Math.max(Number(prev.maxUnreadAttention), Number(r.maxUnreadAttention)),
			latestEventId:
				prev.latestEventId == null || (r.latestEventId ?? -1) > prev.latestEventId
					? r.latestEventId
					: prev.latestEventId,
			latestActivityAt:
				prev.latestActivityAt == null || (r.latestActivityAt ?? 0) > prev.latestActivityAt
					? r.latestActivityAt
					: prev.latestActivityAt,
		})
	}
	// Newest activity first, as the single query's ORDER BY max(events.id) DESC did.
	const rows = [...merged.values()].sort((a, b) => (b.latestEventId ?? 0) - (a.latestEventId ?? 0))

	// Hydrate object summaries for entity_type='object'. Other entity types just
	// return the raw counts in v1 — UI consumers add their own loader when they
	// become subscribable. Scoped to workspaceId so a stale subscription row
	// pointing at a foreign object can never expose it cross-workspace.
	const objectIds = rows.filter((r) => r.entityType === 'object').map((r) => r.entityId)
	const objectsById = new Map<string, typeof objects.$inferSelect>()
	if (objectIds.length > 0) {
		const fetched = await db
			.select()
			.from(objects)
			.where(and(eq(objects.workspaceId, workspaceId), inArray(objects.id, objectIds)))
		for (const o of fetched) objectsById.set(o.id, o)
	}

	// Hydrate the mention comment itself. `latest_event_id` is max(events.id)
	// over the join scope above, and that scope is mentions-only, so the newest
	// joined event *is* the newest comment mentioning this actor — fetching
	// those ids directly is exact. Deliberately a second keyed query rather than
	// a correlated subquery inside the aggregate: Drizzle column objects
	// interpolated into a correlated `sql` template render unqualified and bind
	// to the wrong table, which fails silently (see .claude/rules/known-pitfalls.md).
	const mentionEventIds = rows
		.map((r) => r.latestEventId)
		.filter((id): id is number => typeof id === 'number')
	const mentionsByEventId = new Map<number, typeof events.$inferSelect>()
	if (mentionEventIds.length > 0) {
		const fetched = await foldCommentAmendments(
			db,
			await db
				.select()
				.from(events)
				.where(and(eq(events.workspaceId, workspaceId), inArray(events.id, mentionEventIds))),
		)
		for (const e of fetched) mentionsByEventId.set(Number(e.id), e)
	}

	const mentions = new Map<number, LatestMention>()
	for (const [eventId, event] of mentionsByEventId) mentions.set(eventId, toLatestMention(event))
	await fillDraftBodies(db, workspaceId, [...mentions.values()], objectsById)

	// A decision whose every draft has been sent or skipped has nothing left to approve, so it
	// leaves the feed. Older app builds read this list, not GET /api/for-you.
	const finishedDraftCards = await findFinishedDraftCards(db, workspaceId, [
		...mentionsByEventId.values(),
	])

	const liveRows = rows.filter(
		(r) => r.latestEventId == null || !finishedDraftCards.has(Number(r.latestEventId)),
	)

	const items = liveRows.map((r) => {
		const obj = r.entityType === 'object' ? objectsById.get(r.entityId) : undefined
		const mentionEvent =
			r.latestEventId == null ? undefined : mentionsByEventId.get(Number(r.latestEventId))
		return {
			entity_type: r.entityType,
			entity_id: r.entityId,
			unread_count: Number(r.unreadCount),
			mentioning_unread_count: Number(r.mentioningUnreadCount),
			max_unread_attention: r.maxUnreadAttention == null ? null : Number(r.maxUnreadAttention),
			latest_event_id: r.latestEventId,
			latest_activity_at:
				r.latestActivityAt instanceof Date ? r.latestActivityAt.toISOString() : r.latestActivityAt,
			...(obj ? { object: serialize(obj) as z.infer<typeof objectResponseSchema> } : {}),
			...(mentionEvent ? { latest_mention: mentions.get(Number(mentionEvent.id)) } : {}),
		}
	})

	return c.json({ items })
}) as RouteHandler<typeof listUnreadRoute, Env>)

export default app
