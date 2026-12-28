import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { actors, objects } from '@maskin/db/schema'
import { ANSWER_REASONS, objectPreviewSchema } from '@maskin/shared'
import { eq } from 'drizzle-orm'
import { checkApprovalOwner } from '../lib/approval-owner'
import { approveDraftFromChat, rejectDraftFromChat } from '../lib/chat-approval'
import { recordShadowForApproval } from '../lib/check/shadow'
import { createApiError, validationFailureHook } from '../lib/errors'
import { recordObjectApproval, withDeliveryState } from '../lib/object-delivery'
import { buildApprovalPreview } from '../lib/object-preview'
import { errorSchema } from '../lib/openapi-schemas'
import { type AfterCommit, runAfterCommit, systemDbOf } from '../lib/request-scope'
import { isWorkspaceWriter } from '../lib/workspace-auth'
import { approvedInstruction, wakeAgentFromCard } from '../services/chat-card-wake'
import type { SessionManager } from '../services/session-manager'

/**
 * A person's yes to sending a drafted object (an email, a LinkedIn message) exactly as it
 * reads now. Provider-agnostic: any kind an integration declares in `deliverables` is
 * approved here, and the integration's own send tool checks the approval before it sends.
 *
 * Only a person can approve. An agent that calls this is refused, so an approval in the
 * log always means a human saw this text. The approval is bound to the preview's
 * `content_hash`; editing the draft changes the hash, which withdraws the approval.
 *
 * A person can also say yes in a chat message. The agent then names that message
 * (`/{id}/chat-approval`) and the server checks who wrote it and where (lib/chat-approval.ts);
 * the agent's own claim that the person agreed is never enough.
 *
 * Approved from a card in a chat, the request names that chat and the agent behind the card,
 * and the agent is told to send it there. No message is posted in the person's name.
 */

type Env = {
	Variables: {
		db: Database
		actorId: string
		sessionManager: SessionManager
		/** The owner connection and the after-commit queue on the runtime login; see lib/request-scope.ts. */
		systemDb?: Database
		afterCommit?: AfterCommit
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const approveRoute = createRoute({
	method: 'post',
	path: '/{id}/approval',
	'x-viewer-policy': 'writer',
	tags: ['Objects'],
	summary: 'Approve a drafted object for sending',
	description:
		'Records that the calling person approved the draft exactly as it reads now. Humans only. Pass the preview’s content_hash so a draft that changed since it was shown is refused.',
	request: {
		params: z.object({ id: z.string().uuid() }),
		body: {
			content: {
				'application/json': {
					schema: z.object({
						content_hash: z.string().min(1).max(100).optional(),
						/** The chat card this was approved from: the agent behind it is told to send. */
						chat: z
							.object({ conversation_id: z.string().uuid(), agent_id: z.string().uuid() })
							.optional(),
					}),
				},
			},
			required: false,
		},
	},
	responses: {
		200: {
			description: 'Approved',
			content: {
				'application/json': {
					schema: z.object({ approval_id: z.number(), preview: objectPreviewSchema }),
				},
			},
		},
		400: {
			description: 'Cannot be approved yet',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: { description: 'Not a person', content: { 'application/json': { schema: errorSchema } } },
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
		409: { description: 'Draft changed', content: { 'application/json': { schema: errorSchema } } },
	},
})

app.openapi(approveRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const body = c.req.valid('json') ?? {}

	const [object] = await db.select().from(objects).where(eq(objects.id, id)).limit(1)
	if (!object || !(await isWorkspaceWriter(db, actorId, object.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)
	}

	const [actor] = await db
		.select({ type: actors.type })
		.from(actors)
		.where(eq(actors.id, actorId))
		.limit(1)
	if (actor?.type !== 'human') {
		return c.json(
			createApiError(
				'FORBIDDEN',
				'Only a person can approve a draft for sending.',
				undefined,
				'Ask the person to approve it from the card, then call the send tool.',
			),
			403,
		)
	}

	const preview = await buildApprovalPreview(db, object)
	if (!preview) {
		return c.json(
			createApiError('BAD_REQUEST', 'This object is not a draft an integration can send.'),
			400,
		)
	}
	const owner = await checkApprovalOwner(db, {
		workspaceId: object.workspaceId,
		actorId,
		metadata: object.metadata,
	})
	if (!owner.ok) {
		return c.json(
			createApiError(
				'FORBIDDEN',
				owner.message,
				undefined,
				'Ask the owner of the account to approve it.',
			),
			403,
		)
	}
	if (preview.missing.length > 0) {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				`It cannot be approved yet. Missing: ${preview.missing.join(', ')}.`,
			),
			400,
		)
	}
	if (body.content_hash && body.content_hash !== preview.content_hash) {
		return c.json(
			createApiError(
				'CONFLICT',
				'The draft changed after you opened it. Read it again before approving.',
			),
			409,
		)
	}

	const approval = await recordObjectApproval(db, {
		workspaceId: object.workspaceId,
		actorId,
		objectId: object.id,
		objectType: object.type,
		preview,
		via: 'approval',
	})
	await recordShadowForApproval(db, {
		workspaceId: object.workspaceId,
		objectId: object.id,
		kind: preview.kind,
		actorId,
	})

	if (body.chat) {
		// Not awaited: the approval is saved, and waking the agent may start its session. After the
		// request commits, on the owner connection (the request's own ends with it).
		const sessionManager = c.get('sessionManager')
		const card = body.chat
		const instruction = approvedInstruction(object, preview.body)
		runAfterCommit(c.get('afterCommit'), () =>
			wakeAgentFromCard({
				db: systemDbOf(c, db),
				sessionManager,
				workspaceId: object.workspaceId,
				callerId: actorId,
				card,
				instruction,
			}),
		)
	}

	return c.json(
		{
			approval_id: Number(approval.id),
			preview: await withDeliveryState(db, object.workspaceId, object.id, preview),
		},
		200,
	)
})

const chatApproveRoute = createRoute({
	method: 'post',
	path: '/{id}/chat-approval',
	'x-viewer-policy': 'writer',
	tags: ['Objects'],
	summary: "Count a person's chat message as the approval of a draft",
	description:
		"Agents only. Names the chat message where a person said yes. The server records the approval only if a person wrote that message in a chat the agent is in, after the draft's last edit and after the draft was shown in that chat. Works for any draft kind that has a send tool (email, LinkedIn kinds, Slack message).",
	request: {
		params: z.object({ id: z.string().uuid() }),
		body: {
			content: {
				'application/json': {
					schema: z.object({ message_id: z.number().int().positive() }).strict(),
				},
			},
			required: true,
		},
	},
	responses: {
		200: {
			description: 'Approved',
			content: {
				'application/json': {
					schema: z.object({
						approval_id: z.number(),
						already_approved: z.boolean(),
						preview: objectPreviewSchema,
					}),
				},
			},
		},
		400: {
			description: 'Not approvable',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: { description: 'Refused', content: { 'application/json': { schema: errorSchema } } },
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
	},
})

app.openapi(chatApproveRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { message_id: messageId } = c.req.valid('json')

	const [object] = await db.select().from(objects).where(eq(objects.id, id)).limit(1)
	if (!object || !(await isWorkspaceWriter(db, actorId, object.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)
	}

	// A person has the Approve button; this route is how an agent points at a person's words.
	const [actor] = await db
		.select({ type: actors.type })
		.from(actors)
		.where(eq(actors.id, actorId))
		.limit(1)
	if (actor?.type !== 'agent') {
		return c.json(
			createApiError(
				'FORBIDDEN',
				'This is for agents. A person approves a draft with the Approve button.',
			),
			403,
		)
	}

	const result = await approveDraftFromChat(db, {
		workspaceId: object.workspaceId,
		callerId: actorId,
		objectId: object.id,
		messageId,
	})
	if (!result.ok) {
		const { status, code, message, suggestion } = result.failure
		return c.json(createApiError(code, message, undefined, suggestion), status)
	}
	if (!result.alreadyApproved && result.approverId) {
		await recordShadowForApproval(db, {
			workspaceId: object.workspaceId,
			objectId: object.id,
			kind: result.preview.kind,
			actorId: result.approverId,
		})
	}
	return c.json(
		{
			approval_id: result.approvalId,
			already_approved: result.alreadyApproved,
			preview: await withDeliveryState(db, object.workspaceId, object.id, result.preview),
		},
		200,
	)
})

const chatRejectRoute = createRoute({
	method: 'post',
	path: '/{id}/chat-rejection',
	'x-viewer-policy': 'writer',
	tags: ['Objects'],
	summary: "Count a person's chat no as the rejection of a draft",
	description:
		"Agents only. Names the chat message where a person said no to a draft. The server records the rejection only if a person wrote that message in a chat the agent is in, after the draft's last edit and after the draft was shown in that chat. It is a record for the rejection history, it does not change whether the draft can be sent. The reason is optional.",
	request: {
		params: z.object({ id: z.string().uuid() }),
		body: {
			content: {
				'application/json': {
					schema: z
						.object({
							message_id: z.number().int().positive(),
							reason: z.enum(ANSWER_REASONS).optional(),
						})
						.strict(),
				},
			},
			required: true,
		},
	},
	responses: {
		200: {
			description: 'Rejection recorded',
			content: {
				'application/json': {
					schema: z.object({
						rejection_id: z.number(),
						already_rejected: z.boolean(),
						preview: objectPreviewSchema,
					}),
				},
			},
		},
		400: {
			description: 'Not a draft that can be rejected',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: { description: 'Refused', content: { 'application/json': { schema: errorSchema } } },
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
	},
})

app.openapi(chatRejectRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { message_id: messageId, reason } = c.req.valid('json')

	const [object] = await db.select().from(objects).where(eq(objects.id, id)).limit(1)
	if (!object || !(await isWorkspaceWriter(db, actorId, object.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)
	}

	// A person has Skip on the card; this route is how an agent points at a person's words.
	const [actor] = await db
		.select({ type: actors.type })
		.from(actors)
		.where(eq(actors.id, actorId))
		.limit(1)
	if (actor?.type !== 'agent') {
		return c.json(
			createApiError('FORBIDDEN', 'This is for agents. A person says no with Skip on the card.'),
			403,
		)
	}

	const result = await rejectDraftFromChat(db, {
		workspaceId: object.workspaceId,
		callerId: actorId,
		objectId: object.id,
		messageId,
		reason,
	})
	if (!result.ok) {
		const { status, code, message, suggestion } = result.failure
		return c.json(createApiError(code, message, undefined, suggestion), status)
	}
	return c.json(
		{
			rejection_id: result.rejectionId,
			already_rejected: result.alreadyRejected,
			preview: await withDeliveryState(db, object.workspaceId, object.id, result.preview),
		},
		200,
	)
})

export default app
