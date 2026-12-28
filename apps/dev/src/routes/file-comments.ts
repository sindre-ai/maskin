import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	events,
	actors,
	fileComments,
	files,
	objects,
	relationships,
	workspaceMembers,
} from '@maskin/db/schema'
import {
	COMMENT_MAX_ATTACHMENTS,
	FILE_COMMENTS_ROUND_ERROR_CODES,
	type FileCommentAttachments,
	ROUND_MESSAGE_MAX_ATTACHMENTS,
	createFileCommentSchema,
	fileCommentSchema,
	fileRoundReceiversResponseSchema,
	sendRoundResponseSchema,
	sendRoundSchema,
	updateFileCommentSchema,
} from '@maskin/shared'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { trackDesignRoundSent } from '../lib/analytics/file-events'
import { postComment } from '../lib/comments'
import { designRoundCounts, designRoundList } from '../lib/design-round'
import { createApiError, validationFailureHook } from '../lib/errors'
import { hydrateAttachments } from '../lib/file-comment-attachments'
import { reserveRoundSlot } from '../lib/file-comment-round-limiter'
import { migrateLegacyAnnotationsIfNeeded } from '../lib/file-comments-migration'
import {
	listExtraReceivers,
	loadChatReceiver,
	loadFlowReceivers,
} from '../lib/file-round-receivers'
import { fileViewerUrl, frontendBaseUrl } from '../lib/file-urls'
import { logger } from '../lib/logger'
import { errorSchema } from '../lib/openapi-schemas'
import { openLinks } from '../lib/relationship-links'
import { type AfterCommit, runAfterCommit, systemDbOf } from '../lib/request-scope'
import { isWorkspaceMember, isWorkspaceWriter } from '../lib/workspace-auth'
import { insertConversationMessage } from '../services/conversation-messages'
import { evaluateAndRespond } from '../services/conversation-responder'
import { findOrCreateDirectChat } from '../services/direct-chat'
import type { SessionManager } from '../services/session-manager'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType?: string
		sessionManager: SessionManager
		/** The owner connection and the after-commit queue on the runtime login; see lib/request-scope.ts. */
		systemDb?: Database
		afterCommit?: AfterCommit
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

// -- Wire schemas -------------------------------------------------------------

const fileCommentParamSchema = z.object({
	id: z.string().uuid(),
})

const fileCommentIdParamsSchema = z.object({
	id: z.string().uuid(),
	cid: z.string().uuid(),
})

// Server-shape response — Drizzle returns Date instances; we serialize below.
function toDto(
	row: typeof fileComments.$inferSelect,
	attachments: FileCommentAttachments | null,
): z.infer<typeof fileCommentSchema> {
	return {
		id: row.id,
		fileId: row.fileId,
		page: row.page,
		positionDoc: row.positionDoc as { x: number; y: number },
		selector: row.selector,
		textAnchor: row.textAnchor ?? null,
		designMark: row.designMark ?? null,
		attachments,
		authorId: row.authorId,
		body: row.body,
		parentId: row.parentId,
		roundId: row.roundId,
		resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
		resolvedBy: row.resolvedBy,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	}
}

/** The rows as the API returns them, each with its attachments filled in from the workspace. */
async function toDtos(
	db: Database,
	workspaceId: string,
	rows: (typeof fileComments.$inferSelect)[],
) {
	const attachments = await hydrateAttachments(
		db,
		workspaceId,
		rows.map((r) => r.attachments),
	)
	return rows.map((row, i) => toDto(row, attachments[i] ?? null))
}

// The round's files as a chat message lists its attachments.
function messageAttachments(roundFiles: FileCommentAttachments['files']) {
	if (roundFiles.length === 0) return {}
	return {
		attachments: roundFiles.slice(0, ROUND_MESSAGE_MAX_ATTACHMENTS).map((f) => ({
			file_id: f.fileId,
			name: f.name,
			...(f.mimeType ? { mime_type: f.mimeType } : {}),
			...(f.sizeBytes !== undefined ? { size_bytes: f.sizeBytes } : {}),
		})),
	}
}

// Round-send error bodies. These are returned flat — not wrapped in the
// standard `error` envelope — with `code` (and `retryAfterMs` /
// `targetArchived` where relevant) at the top level. The web client's
// `request()` reads this shape and the send hook turns each `code` into a
// short message for the user. See tests for the full matrix.
function noAttacherBody() {
	return {
		code: FILE_COMMENTS_ROUND_ERROR_CODES.NO_ATTACHER,
		message: "This file isn't linked to anything yet.",
	}
}
function wrongTargetBody() {
	return {
		code: FILE_COMMENTS_ROUND_ERROR_CODES.WRONG_TARGET,
		message: "That item isn't linked to this file.",
	}
}
function targetArchivedBody() {
	return {
		code: FILE_COMMENTS_ROUND_ERROR_CODES.TARGET_ARCHIVED,
		message: 'That item was archived.',
		targetArchived: true as const,
	}
}
function rateLimitedBody(retryAfterMs: number) {
	const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000))
	return {
		code: FILE_COMMENTS_ROUND_ERROR_CODES.RATE_LIMITED,
		message: `Too many rounds sent. Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`,
		retryAfterMs,
	}
}
function unknownAgentBody() {
	return {
		code: FILE_COMMENTS_ROUND_ERROR_CODES.UNKNOWN_AGENT,
		message: "That isn't an agent of this workspace.",
	}
}
function staleCommentsBody() {
	return {
		code: FILE_COMMENTS_ROUND_ERROR_CODES.STALE_COMMENTS,
		message: 'Some of these comments have changed.',
	}
}

// -- GET /:id/comments — read + one-shot legacy port -------------------------

const getFileCommentsRoute = createRoute({
	method: 'get',
	path: '/{id}/comments',
	tags: ['Files'],
	summary: 'List all comments on a file. Ports legacy annotations on first read.',
	request: {
		params: fileCommentParamSchema,
		query: z.object({
			roundId: z.string().uuid().optional(),
		}),
	},
	responses: {
		200: {
			content: { 'application/json': { schema: z.array(fileCommentSchema) } },
			description: 'Comments on the file',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'File not found',
		},
	},
})

app.openapi(getFileCommentsRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id: fileId } = c.req.valid('param')
	const { roundId } = c.req.valid('query')

	const [file] = await db.select().from(files).where(eq(files.id, fileId)).limit(1)
	if (!file || !(await isWorkspaceMember(db, actorId, file.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'File not found'), 404 as never)
	}

	// One-shot legacy port. Idempotent — after the first read, subsequent
	// reads short-circuit inside the helper because a marker row with
	// `selector = 'legacy'` will exist for this file.
	try {
		await migrateLegacyAnnotationsIfNeeded(db, fileId, actorId)
	} catch (err) {
		// Read must not fail on migration hiccups — legacy pins are trace-level
		// per spec. Log and continue with whatever's already committed.
		logger.warn('Legacy annotation port failed; continuing with committed rows', {
			fileId,
			error: String(err),
		})
	}

	const conditions = [eq(fileComments.fileId, fileId)]
	if (roundId) conditions.push(eq(fileComments.roundId, roundId))
	const rows = await db
		.select()
		.from(fileComments)
		.where(and(...conditions))
		.orderBy(asc(fileComments.page), asc(fileComments.createdAt))

	return c.json(await toDtos(db, file.workspaceId, rows), 200)
}) as RouteHandler<typeof getFileCommentsRoute, Env>)

// -- POST /:id/comments — create draft ---------------------------------------

const createFileCommentRoute = createRoute({
	method: 'post',
	path: '/{id}/comments',
	'x-viewer-policy': 'writer',
	tags: ['Files'],
	summary: 'Create a draft comment on a file (no roundId until sent).',
	request: {
		params: fileCommentParamSchema,
		body: { content: { 'application/json': { schema: createFileCommentSchema } } },
	},
	responses: {
		201: {
			content: { 'application/json': { schema: fileCommentSchema } },
			description: 'Draft comment created',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'File not found',
		},
	},
})

app.openapi(createFileCommentRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id: fileId } = c.req.valid('param')
	const body = c.req.valid('json')

	const [file] = await db.select().from(files).where(eq(files.id, fileId)).limit(1)
	if (!file || !(await isWorkspaceWriter(db, actorId, file.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'File not found'), 404 as never)
	}

	// Every attached file must be a file of this workspace: an id from another workspace would let
	// the round hand a stranger's file to the agent.
	const attachedFileIds = body.attachments?.files.map((f) => f.fileId) ?? []
	if (attachedFileIds.length > 0) {
		const found = await db
			.select({ id: files.id })
			.from(files)
			.where(and(eq(files.workspaceId, file.workspaceId), inArray(files.id, attachedFileIds)))
		if (new Set(found.map((f) => f.id)).size !== new Set(attachedFileIds).size) {
			return c.json(createApiError('BAD_REQUEST', 'attachments reference an unknown file'), 400)
		}
	}

	// If parentId is set, verify the parent lives on this same file — the
	// panel's threading UI can't render a reply anchored to a different file.
	if (body.parentId) {
		const [parent] = await db
			.select({ id: fileComments.id, fileId: fileComments.fileId })
			.from(fileComments)
			.where(eq(fileComments.id, body.parentId))
			.limit(1)
		if (!parent || parent.fileId !== fileId) {
			return c.json(
				createApiError('BAD_REQUEST', 'parentId does not reference a comment on this file'),
				400,
			)
		}
	}

	const [created] = await db
		.insert(fileComments)
		.values({
			fileId,
			page: body.page ?? null,
			positionDoc: body.positionDoc,
			selector: body.selector ?? null,
			textAnchor: body.textAnchor ?? null,
			designMark: body.designMark ?? null,
			attachments:
				body.attachments && (body.attachments.files.length > 0 || body.attachments.refs.length > 0)
					? body.attachments
					: null,
			authorId: actorId,
			body: body.body,
			parentId: body.parentId ?? null,
		})
		.returning()

	if (!created) {
		return c.json(createApiError('INTERNAL_ERROR', 'Failed to create comment'), 500 as never)
	}

	const [dto] = await toDtos(db, file.workspaceId, [created])
	return c.json(dto as z.infer<typeof fileCommentSchema>, 201)
}) as RouteHandler<typeof createFileCommentRoute, Env>)

// -- PATCH /:id/comments/:cid — update body / resolve / reopen ---------------

const patchFileCommentRoute = createRoute({
	method: 'patch',
	path: '/{id}/comments/{cid}',
	'x-viewer-policy': 'writer',
	tags: ['Files'],
	summary: 'Update a comment body, or resolve / reopen it.',
	request: {
		params: fileCommentIdParamsSchema,
		body: { content: { 'application/json': { schema: updateFileCommentSchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: fileCommentSchema } },
			description: 'Comment updated',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: "Only the author can edit a comment's text or what it points at",
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Comment not found',
		},
		409: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'The comment is already in a round, so what it points at is fixed',
		},
	},
})

app.openapi(patchFileCommentRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id: fileId, cid } = c.req.valid('param')
	const body = c.req.valid('json')

	const [file] = await db.select().from(files).where(eq(files.id, fileId)).limit(1)
	if (!file || !(await isWorkspaceWriter(db, actorId, file.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Comment not found'), 404 as never)
	}

	const [existing] = await db
		.select()
		.from(fileComments)
		.where(and(eq(fileComments.id, cid), eq(fileComments.fileId, fileId)))
		.limit(1)
	if (!existing) {
		return c.json(createApiError('NOT_FOUND', 'Comment not found'), 404 as never)
	}

	// Anyone in the workspace can resolve or reopen a comment, but only the
	// author can change what it says.
	if (body.body !== undefined && existing.authorId !== actorId) {
		return c.json(
			createApiError('FORBIDDEN', 'Only the author can edit this comment'),
			403 as never,
		)
	}

	if (body.selector !== undefined) {
		if (existing.authorId !== actorId) {
			return c.json(
				createApiError('FORBIDDEN', 'Only the author can change what this comment points at'),
				403 as never,
			)
		}
		if (existing.roundId !== null) {
			return c.json(createApiError('CONFLICT', 'This comment is already in a round'), 409 as never)
		}
	}

	const patch: Partial<typeof fileComments.$inferInsert> = {}
	if (body.body !== undefined) patch.body = body.body
	if (body.selector !== undefined) patch.selector = body.selector
	if (body.resolved === true) {
		patch.resolvedAt = new Date()
		patch.resolvedBy = actorId
	} else if (body.resolved === false) {
		patch.resolvedAt = null
		patch.resolvedBy = null
	}

	const [updated] = await db
		.update(fileComments)
		.set(patch)
		.where(eq(fileComments.id, cid))
		.returning()

	if (!updated) {
		return c.json(createApiError('NOT_FOUND', 'Comment not found'), 404 as never)
	}

	const [dto] = await toDtos(db, file.workspaceId, [updated])
	return c.json(dto as z.infer<typeof fileCommentSchema>, 200)
}) as RouteHandler<typeof patchFileCommentRoute, Env>)

// -- GET /:id/comments/receivers — where a round can go besides the attached items --------

const getRoundReceiversRoute = createRoute({
	method: 'get',
	path: '/{id}/comments/receivers',
	tags: ['Files'],
	summary: 'The flow and chat a review round can go to, besides the items the file is attached to.',
	request: { params: fileCommentParamSchema },
	responses: {
		200: {
			content: { 'application/json': { schema: fileRoundReceiversResponseSchema } },
			description:
				'Flows the file is pinned to, then the chat it was made in (when the caller is in it)',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'File not found',
		},
	},
})

app.openapi(getRoundReceiversRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id: fileId } = c.req.valid('param')
	const [file] = await db.select().from(files).where(eq(files.id, fileId)).limit(1)
	if (!file || !(await isWorkspaceMember(db, actorId, file.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'File not found'), 404 as never)
	}
	return c.json({ receivers: await listExtraReceivers(db, file, actorId) }, 200)
}) as RouteHandler<typeof getRoundReceiversRoute, Env>)

// -- POST /:id/comments/rounds — transactional round-send --------------------

const sendRoundRoute = createRoute({
	method: 'post',
	path: '/{id}/comments/rounds',
	'x-viewer-policy': 'writer',
	tags: ['Files'],
	summary:
		'Send a batched review round to the driver of an attached item or a pinned flow, to the chat the file was made in, or to an agent picked by name.',
	request: {
		params: fileCommentParamSchema,
		body: { content: { 'application/json': { schema: sendRoundSchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: sendRoundResponseSchema } },
			description: 'Round sent (or idempotent replay).',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request or attaching-object mismatch',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'File not found',
		},
		409: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Target archived between validate and write',
		},
		429: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Rate limit exceeded',
		},
	},
})

app.openapi(sendRoundRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id: fileId } = c.req.valid('param')
	const {
		roundId,
		targetObjectId,
		commentIds,
		targetKind = 'object',
		mentionAgentId,
	} = c.req.valid('json')

	const [file] = await db.select().from(files).where(eq(files.id, fileId)).limit(1)
	if (!file || !(await isWorkspaceWriter(db, actorId, file.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'File not found'), 404 as never)
	}

	// The already-committed state of this round, or null if nothing has been
	// written under this roundId yet. The event is found by roundId alone, not
	// by the request's target, so a replay reports the event that was really
	// written even if the retry named a different target.
	const findCommittedRound = async () => {
		const committed = await db
			.select()
			.from(fileComments)
			.where(and(eq(fileComments.fileId, fileId), eq(fileComments.roundId, roundId)))
		if (committed.length === 0) return null
		const [rollupEvent] = await db
			.select({ id: events.id })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, file.workspaceId),
					eq(events.action, 'commented'),
					sql`(${events.data}->'metadata'->'file_comments_round'->>'roundId') = ${roundId}`,
				),
			)
			.limit(1)
		return {
			roundId,
			count: committed.length,
			rollupEventId: rollupEvent?.id ?? 0,
			comments: await toDtos(db, file.workspaceId, committed),
		}
	}

	// -- Idempotency short-circuit (must precede rate-limit slot reservation).
	// A retried Send from a wobbly client (same roundId) should be a no-op —
	// return the already-committed state without burning a rate-limit slot or
	// re-writing the rollup event.
	const replay = await findCommittedRound()
	if (replay) return c.json(replay, 200)

	// -- Rate limit (10 rounds / 60s / actor).
	const slot = reserveRoundSlot(actorId)
	if (!slot.allowed) {
		return c.json(rateLimitedBody(slot.retryAfterMs) as never, 429)
	}

	// -- Receiver validation (spec §Who receives it). An attached bet or task, a flow the file is
	// pinned to, or the chat it was made in. Archived items are filtered out, so a file whose only
	// receivers are archived behaves like one with none.
	// A bet, task or flow takes the round as one comment that mentions its driver.
	let target: { id: string; driver: string | null } | null = null
	let chatTarget: Awaited<ReturnType<typeof loadChatReceiver>> = null

	// An agent the reviewer picked in the To row. On its own (no bet, task, flow or chat to land on)
	// it is the receiver, through the sender's direct chat with it. Next to a bet, task or flow it is
	// woken in place of that item's driver.
	const pickedAgentId =
		targetKind === 'agent'
			? targetObjectId
			: targetKind === 'chat'
				? null
				: (mentionAgentId ?? null)
	let pickedAgent: { id: string; name: string } | null = null
	if (pickedAgentId) {
		const [found] = await db
			.select({ id: actors.id, name: actors.name })
			.from(actors)
			.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
			.where(
				and(
					eq(actors.id, pickedAgentId),
					eq(actors.type, 'agent'),
					eq(workspaceMembers.workspaceId, file.workspaceId),
				),
			)
			.limit(1)
		if (!found || found.id === actorId) {
			return c.json(unknownAgentBody() as never, 400)
		}
		pickedAgent = found
	}

	if (targetKind === 'agent') {
		// Nothing to validate: the agent above is the whole receiver.
	} else if (targetKind === 'chat') {
		chatTarget = await loadChatReceiver(db, file, actorId)
		if (!chatTarget || chatTarget.id !== targetObjectId) {
			return c.json(wrongTargetBody() as never, 400)
		}
	} else {
		let candidates: { id: string; driver: string | null }[]
		if (targetKind === 'flow') {
			candidates = await loadFlowReceivers(db, file)
		} else {
			const attachers = await db
				.select({ id: objects.id, status: objects.status, driver: objects.driver })
				.from(relationships)
				.innerJoin(objects, eq(objects.id, relationships.sourceId))
				.where(
					and(
						openLinks,
						eq(relationships.targetId, fileId),
						eq(relationships.type, 'attached'),
						eq(relationships.sourceType, 'object'),
						eq(objects.workspaceId, file.workspaceId),
					),
				)
			candidates = attachers.filter((a) => a.status !== 'archived')
		}
		if (candidates.length === 0) {
			return c.json(noAttacherBody() as never, 400)
		}
		target = candidates.find((a) => a.id === targetObjectId) ?? null
		if (!target) {
			return c.json(wrongTargetBody() as never, 400)
		}
	}

	// Constants, so the narrowing holds inside the transaction callback below.
	const objectTarget = target
	const chatReceiver = chatTarget
	const directReceiver = targetKind === 'agent' ? pickedAgent : null

	// Comments must all belong to this file, be unsent (roundId IS NULL), and
	// exist. Anything else is a stale client — STALE_COMMENTS so the caller
	// re-reads the file's panel before retrying.
	const targetComments = await db
		.select()
		.from(fileComments)
		.where(
			and(
				eq(fileComments.fileId, fileId),
				inArray(fileComments.id, commentIds),
				isNull(fileComments.roundId),
			),
		)
	if (targetComments.length !== commentIds.length) {
		return c.json(staleCommentsBody() as never, 400)
	}

	// -- Transactional round write: mark comments + rollup event or nothing.
	const filename = file.name
	const attention = commentIds.length >= 3 ? 4 : 3
	// Marks made in design mode are listed under their page, so the agent can tell which screen
	// each one is about. A round with none keeps the one-line comment.
	// What was attached is read from the workspace now: a file deleted since is skipped.
	const attached = await hydrateAttachments(
		db,
		file.workspaceId,
		targetComments.map((c) => c.attachments),
	)
	const marks = targetComments.map((c, i) => ({
		body: c.body,
		selector: c.selector,
		designMark: c.designMark ?? null,
		attachments: attached[i] ?? null,
	}))
	const markList = designRoundList(marks)
	// A message carries the file id, so the agent can open it. In a direct chat it is also a link.
	let fileLink: string | null = null
	if (directReceiver) {
		try {
			fileLink = fileViewerUrl(frontendBaseUrl(), file.workspaceId, fileId)
		} catch {
			// No public address configured: the file id below still names it.
		}
	}
	// The files reviewers attached to the round's comments, once each, in comment order. The
	// round carries as many as a comment or a message can hold; the per-item list above names
	// them all with their ids, and the line below says how many did not fit.
	const roundFiles = [
		...new Map(
			attached.flatMap((a) => (a?.files ?? []).map((f) => [f.fileId, f] as const)),
		).values(),
	]
	const leftOutFiles = Math.max(0, roundFiles.length - COMMENT_MAX_ATTACHMENTS)
	const rollupContent = `${commentIds.length} new comments on ${filename} — open review round${
		markList ? `\n\n${markList}` : ''
	}${
		leftOutFiles > 0
			? `\n\n${leftOutFiles} more attached file${leftOutFiles === 1 ? '' : 's'} not carried here: open the file to see them.`
			: ''
	}${fileLink ? `\n\nFile: [${filename}](${fileLink})` : ''}${
		chatReceiver || directReceiver ? `\n\nFile id: ${fileId}` : ''
	}`

	try {
		const result = await db.transaction(async (tx) => {
			// Re-check target archival inside the tx with a row lock so a
			// concurrent archive between validate-above and write-here is
			// caught. Spec: return 409 TARGET_ARCHIVED so the client renders
			// the archived-strip UX. A chat has no archive state to race.
			let driverId: string | null = null
			if (objectTarget) {
				const [targetLocked] = await tx
					.select({ id: objects.id, status: objects.status, driver: objects.driver })
					.from(objects)
					.where(eq(objects.id, targetObjectId))
					.for('update')
					.limit(1)
				if (!targetLocked || targetLocked.status === 'archived') {
					throw new TargetArchivedError()
				}
				driverId = targetLocked.driver ?? objectTarget.driver
			}

			// Conditional update: only touch rows still unsent. The idempotency
			// short-circuit above catches a retry of an already-committed round,
			// but two Sends can both pass it before either commits. The loser's
			// UPDATE waits on the winner's row locks and then matches fewer
			// rows than were asked for.
			const updated = await tx
				.update(fileComments)
				.set({ roundId })
				.where(
					and(
						eq(fileComments.fileId, fileId),
						inArray(fileComments.id, commentIds),
						isNull(fileComments.roundId),
					),
				)
				.returning()

			// Someone else took some or all of these comments first. Abort so
			// nothing is written — no rollup event, no second mention of the
			// driver, and no half-sent round. The catch below decides whether
			// this was a duplicate of our own round or a genuine conflict.
			if (updated.length !== commentIds.length) {
				throw new RoundRaceError()
			}

			// A chat gets the round as one message that tags the agent that wrote the file.
			if (chatReceiver) {
				const message = await insertConversationMessage(tx, {
					conversationId: chatReceiver.id,
					workspaceId: file.workspaceId,
					actorId,
					content: rollupContent,
					metadata: { mentions: [chatReceiver.agentId], ...messageAttachments(roundFiles) },
					sessionId: null,
				})
				if (!message) throw new Error('round message was not created')
				return {
					rollupEventId: message.id,
					comments: updated,
					messageId: message.id,
					conversationId: chatReceiver.id,
				}
			}

			// An agent picked with nothing else to land on gets the round in the sender's direct chat
			// with it, created when they have none yet.
			if (directReceiver) {
				const dm = await findOrCreateDirectChat(tx, {
					workspaceId: file.workspaceId,
					humanId: actorId,
					agentId: directReceiver.id,
					title: directReceiver.name,
					createdBy: actorId,
				})
				const message = await insertConversationMessage(tx, {
					conversationId: dm.id,
					workspaceId: file.workspaceId,
					actorId,
					content: rollupContent,
					metadata: { mentions: [directReceiver.id], ...messageAttachments(roundFiles) },
					sessionId: null,
				})
				if (!message) throw new Error('round message was not created')
				return {
					rollupEventId: message.id,
					comments: updated,
					messageId: message.id,
					conversationId: dm.id,
				}
			}

			// ONE rollup event on the target object — see spec §Comment→timeline
			// write model, Option B. `postComment` handles the mentions +
			// subscription semantics inside the same tx (nested savepoint).
			// mentions is `[driverId]` when set; the driver may legitimately be
			// null on very fresh objects — in that case ship an empty mentions
			// array so the row still commits.
			const mentions = pickedAgent ? [pickedAgent.id] : driverId ? [driverId] : []
			const { comment } = await postComment(tx, {
				workspaceId: file.workspaceId,
				actorId,
				entityId: targetObjectId,
				entityType: 'object',
				content: rollupContent,
				mentions,
				attention,
				attachmentFileIds: roundFiles.slice(0, COMMENT_MAX_ATTACHMENTS).map((f) => f.fileId),
				metadata: {
					file_comments_round: {
						fileId,
						roundId,
						count: commentIds.length,
					},
				},
			})

			return { rollupEventId: comment.id, comments: updated, messageId: null, conversationId: null }
		})

		// The message is committed, so the agent it tags can be woken. Best effort: the round is sent.
		if (result.conversationId !== null && result.messageId !== null) {
			const conversationId = result.conversationId
			const messageId = result.messageId
			const sessionManager = c.get('sessionManager')
			// After the request commits, on the owner connection: the message is the request's own row,
			// and its transaction is closed by the time the agent starts (lib/request-scope.ts).
			runAfterCommit(c.get('afterCommit'), () =>
				evaluateAndRespond({
					db: systemDbOf(c, db),
					sessionManager,
					workspaceId: file.workspaceId,
					conversationId,
					messageId,
				}).catch((err: unknown) =>
					logger.error('file-comments round: waking the chat agent failed', {
						fileId,
						roundId,
						conversationId,
						error: String(err),
					}),
				),
			)
		}

		// design_round_sent: once, here, after the commit. A replayed retry returns at the
		// short-circuit above and a lost race returns from the catch below, so neither gets here.
		// Counts only.
		const counts = designRoundCounts(marks)
		if (counts) {
			void trackDesignRoundSent({
				workspaceId: file.workspaceId,
				fileId,
				actorId,
				actorType: c.get('actorType') === 'agent' ? 'agent' : 'human',
				changes: counts.changes,
				comments: counts.comments,
				kinds: counts.kinds,
			})
		}

		return c.json(
			{
				roundId,
				count: commentIds.length,
				rollupEventId: result.rollupEventId,
				comments: await toDtos(db, file.workspaceId, result.comments),
			},
			200,
		)
	} catch (err) {
		if (err instanceof TargetArchivedError) {
			return c.json(targetArchivedBody() as never, 409)
		}
		if (err instanceof RoundRaceError) {
			// The transaction rolled back, so anything under this roundId was
			// written by the winning Send. Same round → report it as a replay.
			// Otherwise another round took the comments first.
			const winner = await findCommittedRound()
			if (winner) return c.json(winner, 200)
			return c.json(staleCommentsBody() as never, 400)
		}
		logger.error('file-comments round-send failed', {
			fileId,
			roundId,
			targetObjectId,
			error: String(err),
		})
		return c.json(createApiError('INTERNAL_ERROR', 'Round send failed'), 500 as never)
	}
}) as RouteHandler<typeof sendRoundRoute, Env>)

class TargetArchivedError extends Error {
	constructor() {
		super('target archived mid-round')
		this.name = 'TargetArchivedError'
	}
}

class RoundRaceError extends Error {
	constructor() {
		super('comments were sent by another request')
		this.name = 'RoundRaceError'
	}
}

export default app
