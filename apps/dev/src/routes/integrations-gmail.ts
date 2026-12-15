import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { events, actors, objects } from '@maskin/db/schema'
import { type DecisionDraft, commentDecisionSchema, readChanges } from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm'
import { trackSendExecuted } from '../lib/analytics/send-events'
import { checkRefusalMessage } from '../lib/check/results'
import {
	EmailAttachmentError,
	loadEmailAttachments,
	readAttachmentIds,
} from '../lib/email-attachments'
import { createApiError, validationFailureHook } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { fileViewerUrl, frontendBaseUrl } from '../lib/file-urls'
import { heldSendMessage, holdAllowedSend } from '../lib/held-sends/window'
import {
	canDraft,
	canRead,
	canWrite,
	resolveEffectiveLevel,
} from '../lib/integrations/agent-access'
import { resolveCallerChat } from '../lib/integrations/chat-lift'
import { IntegrationAuthRevokedError, ScopeDeniedError } from '../lib/integrations/errors'
import {
	getCredential,
	getIntegrationCredential,
	listActiveIntegrationRows,
} from '../lib/integrations/lookup'
import { TokenManager } from '../lib/integrations/oauth/token-manager'
import { contentHash, shownDraftText } from '../lib/integrations/providers/gmail/approval-hash'
import {
	GmailAttachmentError,
	fetchGmailAttachment,
	storeAttachmentFile,
} from '../lib/integrations/providers/gmail/attachment'
import {
	GmailMailError,
	changeThreadLabels,
	readThread,
	searchThreads,
} from '../lib/integrations/providers/gmail/mail'
import {
	GmailSendError,
	type OutgoingEmail,
	type Recipient,
	parseRecipients,
	sendEmail,
	splitSubject,
} from '../lib/integrations/providers/gmail/send'
import {
	type ApprovalRef,
	approvalSendState,
	claimApprovalForSend,
	settleApprovalSend,
} from '../lib/integrations/providers/gmail/send-claim'
import { readContextFor } from '../lib/integrations/read-context'
import { getProvider } from '../lib/integrations/registry'
import { accessDeniedMessage, refusedGroupOf } from '../lib/integrations/tool-gate'
import { logger } from '../lib/logger'
import { checkReleaseAtDraft } from '../lib/mandates/release-rules'
import {
	type AllowedSendHold,
	decideSendByRules,
	emailAudienceFacts,
} from '../lib/mandates/send-rules'
import { DELIVERED_ACTION, findCurrentApproval, hasDelivered } from '../lib/object-delivery'
import { buildObjectPreview } from '../lib/object-preview'
import { errorSchema, workspaceIdHeader } from '../lib/openapi-schemas'
import { RehearsalCapped, RehearsalUnavailable, rehearseSend } from '../lib/rehearsal/capture'
import { recordSendOutcome } from '../lib/send-closure'
import {
	decideSend,
	deniedMessage,
	pilotIsReason,
	recordAutoSent,
	withPilotReason,
} from '../lib/send-gate'
import { callingSessionId } from '../lib/session-flow'
import { assertWorkspaceWriterRole } from '../lib/workspace-auth'

/**
 * Send an email from the workspace's connected Gmail. Behind the `gmail_send_email`
 * MCP tool: Google's hosted Gmail tool can only create drafts.
 *
 * Who may send, in one place: the agent's level on Gmail. Read, or no access, cannot send at
 * all. Draft sends only an email a person approved (that exact text). Full sends the email as
 * given (`to`, `subject`, `body`, or an `object_id` draft). A flow in pilot caps Full at Draft.
 *
 * "Approve" is the For You decision card: the agent posts a comment with a `decision` whose
 * `draft` holds the email and whose one destructive option is the send, and a person taps it.
 * That tap is stored as a reply comment under the card, written by a person. This route reads
 * it back instead of trusting the agent's word that it happened:
 *  - the card must be the caller's own, and a person (never an agent) must have answered it
 *    with the send option, as their latest answer;
 *  - what goes out is the draft as the card shows it. If the draft object was changed after the
 *    person answered, nothing is sent, because they approved different text;
 *  - one approval sends one email, claimed before Gmail is called.
 */

type Env = {
	Variables: {
		db: Database
		actorId: string
		workspaceRole?: string
		storageProvider?: StorageProvider
		apiKeySessionId?: string | null
		maskinSessionId?: string
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const TOOL_NAME = 'gmail_send_email'
const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000

/** The Gmail address of one connected account. Left out, the first connected account is used. */
const accountSchema = z.string().trim().min(3).max(320).optional()

const sendBodySchema = z
	.object({
		account: accountSchema,
		to: z.string().min(1).max(2000).optional(),
		cc: z.string().max(2000).optional(),
		subject: z.string().min(1).max(998).optional(),
		body: z.string().min(1).max(100_000).optional(),
		approval_comment_id: z.number().int().positive().optional(),
		draft_id: z.string().min(1).max(40).optional(),
		object_id: z.string().uuid().optional(),
	})
	.refine(
		(v) => {
			if (v.object_id) {
				return !v.approval_comment_id && !v.draft_id && !v.to && !v.cc && !v.subject && !v.body
			}
			return v.approval_comment_id
				? !v.to && !v.cc && !v.subject && !v.body
				: Boolean(v.to && v.subject && v.body)
		},
		{
			message:
				'Pass object_id (to send the email an object holds), approval_comment_id (to send an email a person approved on a card) or to, subject and body (to send a new email). Not a mix.',
		},
	)
	.refine((v) => !v.draft_id || v.approval_comment_id, {
		message: 'draft_id only goes with approval_comment_id.',
	})

const sendRoute = createRoute({
	method: 'post',
	path: '/send',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Send an email from the connected Gmail account',
	description:
		'Irreversible and never retried. Needs Draft or Full access. With Full access, pass to, subject and body (or object_id) and it sends. With Draft access, the email must be one a person approved: an object draft they approved (object_id) or an approval card they answered (approval_comment_id).',
	request: {
		headers: workspaceIdHeader,
		body: { content: { 'application/json': { schema: sendBodySchema } }, required: true },
	},
	responses: {
		200: {
			description: 'Sent, or captured because the flow is rehearsing (recorded true, nothing sent)',
			content: {
				'application/json': {
					schema: z.union([
						z.object({
							message_id: z.string(),
							thread_id: z.string().nullable(),
							mode: z.enum(['approved_draft', 'direct']),
						}),
						z.object({ recorded: z.boolean(), message: z.string() }),
						z.object({
							held: z.boolean(),
							message: z.string(),
							release_at: z.string().nullable(),
						}),
					]),
				},
			},
		},
		400: { description: 'Invalid', content: { 'application/json': { schema: errorSchema } } },
		403: { description: 'Not allowed', content: { 'application/json': { schema: errorSchema } } },
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
		409: { description: 'Conflict', content: { 'application/json': { schema: errorSchema } } },
		422: { description: 'Refused', content: { 'application/json': { schema: errorSchema } } },
		502: { description: 'Gmail error', content: { 'application/json': { schema: errorSchema } } },
	},
})

type Fail = {
	status: 400 | 403 | 404 | 409 | 422 | 502
	body: ReturnType<typeof createApiError>
}

const fail = (
	status: Fail['status'],
	code: Parameters<typeof createApiError>[0],
	message: string,
	suggestion?: string,
): Fail => ({ status, body: createApiError(code, message, undefined, suggestion) })

/** The agent named a Gmail account it cannot use here. The message lists the ones it can. */
class GmailAccountError extends Error {}

/** The tool an agent calls for each kind of Gmail read: the level is judged for that tool. */
function gmailToolFor(
	target: 'gmail:send' | 'gmail:read-attachment' | 'gmail:read-mail' | 'gmail:modify-labels',
): string {
	switch (target) {
		case 'gmail:send':
			return TOOL_NAME
		case 'gmail:read-attachment':
			return SAVE_TOOL_NAME
		case 'gmail:read-mail':
			return SEARCH_TOOL_NAME
		case 'gmail:modify-labels':
			return LABEL_TOOL_NAME
	}
}

/**
 * The workspace's Gmail login, read through Keychain so the read is gated and audited. With
 * an account (the address it was connected under) that account is read; without one, the
 * first connected account, as before.
 */
async function readGmailCredential(
	db: Database,
	workspaceId: string,
	actorId: string,
	target:
		| 'gmail:send'
		| 'gmail:read-attachment'
		| 'gmail:read-mail'
		| 'gmail:modify-labels' = 'gmail:send',
	account?: string,
) {
	const ctx = readContextFor(actorId, target)
	if (!account) {
		return getIntegrationCredential(db, workspaceId, 'gmail', actorId, {
			fallbackToAnyActor: true,
			ctx,
		})
	}
	const rows = await listActiveIntegrationRows(db, workspaceId, 'gmail')
	const wanted = account.trim().toLowerCase()
	const chosen = rows.find((r) => r.externalId?.toLowerCase() === wanted)
	// Said the same way for an address that is not connected and one this agent may not use,
	// so the answer does not confirm whose inbox is connected.
	const allowed: string[] = []
	let usable = false
	for (const row of rows) {
		const access =
			(await resolveEffectiveLevel(db, workspaceId, row.id, actorId, gmailToolFor(target))) ??
			'none'
		const ok =
			target === 'gmail:send'
				? canDraft(access)
				: target === 'gmail:modify-labels'
					? canWrite(access)
					: canRead(access)
		if (!ok || !row.externalId) continue
		allowed.push(row.externalId)
		if (row.id === chosen?.id) usable = true
	}
	if (!chosen || !usable) {
		throw new GmailAccountError(
			`No Gmail account ${account} is available to you here. ${
				allowed.length > 0
					? `Accounts you can use: ${allowed.join(', ')}.`
					: 'You have no Gmail account you can use for this.'
			}`,
		)
	}
	return getCredential(db, workspaceId, chosen.id, ctx)
}

/** The failure to answer with when reading the credential threw one of the expected errors. */
function credentialFailureFor(err: unknown): Fail | null {
	if (err instanceof ScopeDeniedError) {
		return fail(
			403,
			'FORBIDDEN',
			'You do not have access to Gmail in this workspace. A workspace admin can grant it under Settings → Integrations.',
		)
	}
	if (err instanceof GmailAccountError) return fail(404, 'NOT_FOUND', err.message)
	return null
}

function sendFailureFor(err: GmailSendError): Fail {
	switch (err.code) {
		case 'INVALID_EMAIL':
			return fail(400, 'BAD_REQUEST', err.message)
		case 'RECONSENT_REQUIRED':
		case 'INSUFFICIENT_SCOPE':
			return fail(409, 'CONFLICT', err.message)
		case 'REJECTED':
			return fail(422, 'BAD_REQUEST', err.message)
		default:
			return fail(502, 'INTERNAL_ERROR', err.message)
	}
}

const SEND_APPROVAL_HOWTO =
	'This agent has Draft access, so a person approves each email first. Save the email as a task or object with metadata.kind email (to, subject; the text as its content) and call this tool with object_id once a person approved it: they approve from its card, or say yes in the chat (then call approve_draft_from_chat). Or post a decision comment (create_comment with `decision` and the person in `mentions`) whose `draft` holds the email: `to` with the real address ("Mette Holm <mette@northwind.dk>"), and the text starting with a line "Subject: ..." then the body. Mark the option that sends as destructive. End your turn; when the person has chosen it, call gmail_send_email with approval_comment_id set to the id of your comment. For several emails on one card use `drafts` (each with its own `id`, `to` and Subject line) and call once per email with approval_comment_id and that email\'s draft_id; the person approves each with its own Send.'

/**
 * Whether the draft's text changed after the person's tap. Moving the task to another
 * status, changing its driver or an agent touching it does not change what they approved,
 * so only a logged change to `content` counts. Every object update logs a per-field diff.
 * A write nobody logged (the object moved on, but no event explains it) is treated as a
 * change, because then there is no way to tell.
 */
async function textChangedAfter(
	db: Database,
	workspaceId: string,
	draftObjectId: string,
	answer: { id: number; createdAt: Date | null },
	updatedAt: Date | null,
): Promise<boolean> {
	const later = await db
		.select({ data: events.data })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, workspaceId),
				eq(events.entityId, draftObjectId),
				gt(events.id, answer.id),
				inArray(events.action, ['updated', 'status_changed']),
			),
		)
		.limit(100)
	for (const e of later) {
		const changes = readChanges(e.data)
		// An entry in a shape we cannot read may have touched the text.
		if (changes === null || changes.some((c) => c.field === 'content')) return true
	}
	return later.length === 0 && !!updatedAt && !!answer.createdAt && updatedAt > answer.createdAt
}

const changedAfterApproval = () =>
	fail(
		409,
		'CONFLICT',
		'The draft was changed after the person approved it (or emptied, or their answer does not record what they saw), so this is not the text they approved. Do not send it.',
		'Post a new approval card with the current text and wait for the person to approve it again.',
	)

/** The email an approval card asks about, once a person has chosen to send it. */
async function loadApproval(
	db: Database,
	workspaceId: string,
	callerId: string,
	approvalCommentId: number,
	draftId?: string,
): Promise<{ email: OutgoingEmail } | { failure: Fail }> {
	const [card] = await db
		.select()
		.from(events)
		.where(
			and(
				eq(events.id, approvalCommentId),
				eq(events.workspaceId, workspaceId),
				eq(events.action, 'commented'),
			),
		)
		.limit(1)
	if (!card) return { failure: fail(404, 'NOT_FOUND', 'That approval card does not exist.') }
	if (card.actorId !== callerId) {
		return { failure: fail(409, 'CONFLICT', 'That approval card was posted by someone else.') }
	}

	const decision = commentDecisionSchema.safeParse(
		(card.data as { decision?: unknown } | null)?.decision,
	)
	const stack = decision.success ? decision.data.drafts : undefined
	if (!decision.success || (!decision.data.draft && !stack?.length)) {
		return {
			failure: fail(
				409,
				'CONFLICT',
				'That comment is not an approval card with a draft attached.',
				SEND_APPROVAL_HOWTO,
			),
		}
	}

	let draft: DecisionDraft
	let answer: {
		id: number
		content: string | null
		createdAt: Date | null
		approvedHash: string | null
	}

	if (stack?.length) {
		// One card, several messages. Each message is approved on its own: the person's tap
		// on it is a reply "Send: <label> to <to> (<id>)", and the latest reply for THAT id
		// is its answer, whatever they did with the others.
		const ids = stack.flatMap((d) => (d.id ? [d.id] : []))
		const known = ids.length > 0 ? `Messages on this card: ${ids.join(', ')}.` : ''
		if (!draftId) {
			return {
				failure: fail(
					409,
					'CONFLICT',
					`That card carries several messages, so say which one: pass draft_id. ${known}`,
				),
			}
		}
		const picked = stack.find((d) => d.id === draftId)
		if (!picked) {
			return {
				failure: fail(
					409,
					'CONFLICT',
					`That card has no message with the id "${draftId}". ${known}`,
				),
			}
		}
		draft = picked
		const replies = await db
			.select({
				id: events.id,
				content: sql<string | null>`${events.data}->>'content'`,
				createdAt: events.createdAt,
				approvedHash: sql<string | null>`${events.data}->>'approved_send_hash'`,
			})
			.from(events)
			.innerJoin(actors, eq(actors.id, events.actorId))
			.where(
				and(
					eq(events.workspaceId, workspaceId),
					eq(events.entityId, card.entityId),
					eq(events.action, 'commented'),
					sql`${events.data}->>'parentEventId' = ${String(card.id)}`,
					eq(actors.type, 'human'),
				),
			)
			.orderBy(desc(events.id))
			.limit(200)
		const suffix = ` (${draftId})`
		const mine = replies.find((r) => {
			const text = r.content?.trim() ?? ''
			return (text.startsWith('Send: ') || text.startsWith('Skip: ')) && text.endsWith(suffix)
		})
		if (!mine) {
			return {
				failure: fail(
					409,
					'CONFLICT',
					'No person has answered that message yet. Do not send.',
					'End your turn and wait for them to choose.',
				),
			}
		}
		if (!mine.content?.trim().startsWith('Send: ')) {
			return {
				failure: fail(409, 'CONFLICT', 'The person skipped that message. Do not send it.'),
			}
		}
		answer = mine
	} else {
		if (draftId) {
			return {
				failure: fail(
					409,
					'CONFLICT',
					'That card carries one draft, not several. Leave out draft_id.',
				),
			}
		}
		const single = decision.data.draft
		if (!single) return { failure: fail(409, 'CONFLICT', 'That card has no draft.') }
		draft = single
		const { options } = decision.data
		const sendOptions = options.filter((o) => o.destructive)
		if (sendOptions.length !== 1 || !sendOptions[0]) {
			return {
				failure: fail(
					409,
					'CONFLICT',
					'The card must mark exactly one option as destructive: the one that sends.',
					SEND_APPROVAL_HOWTO,
				),
			}
		}
		const sendLabel = sendOptions[0].label

		// The person's answer: their latest reply under the card. An agent's reply never counts.
		const [latest] = await db
			.select({
				id: events.id,
				content: sql<string | null>`${events.data}->>'content'`,
				createdAt: events.createdAt,
				approvedHash: sql<string | null>`${events.data}->>'approved_send_hash'`,
			})
			.from(events)
			.innerJoin(actors, eq(actors.id, events.actorId))
			.where(
				and(
					eq(events.workspaceId, workspaceId),
					eq(events.entityId, card.entityId),
					eq(events.action, 'commented'),
					sql`${events.data}->>'parentEventId' = ${String(card.id)}`,
					eq(actors.type, 'human'),
				),
			)
			.orderBy(desc(events.id))
			.limit(1)
		if (!latest) {
			return {
				failure: fail(
					409,
					'CONFLICT',
					'No person has answered the approval card yet. Do not send.',
					'End your turn and wait for them to choose.',
				),
			}
		}
		if (latest.content?.trim() !== sendLabel.trim()) {
			return {
				failure: fail(
					409,
					'CONFLICT',
					`The person chose "${latest.content?.trim() ?? ''}", not "${sendLabel}". Do not send.`,
				),
			}
		}
		answer = latest
	}

	// The text is what the card shows: the draft object's current text, else the stored body.
	if (draft.object_id) {
		const [object] = await db
			.select({ content: objects.content, updatedAt: objects.updatedAt })
			.from(objects)
			.where(and(eq(objects.id, draft.object_id), eq(objects.workspaceId, workspaceId)))
			.limit(1)
		if (
			object?.content?.trim() &&
			(await textChangedAfter(db, workspaceId, draft.object_id, answer, object.updatedAt))
		) {
			return { failure: changedAfterApproval() }
		}
	}
	const text = await shownDraftText(db, workspaceId, draft)
	if (!text) {
		return { failure: fail(400, 'BAD_REQUEST', 'The approval card has no draft text.') }
	}

	const parts = splitSubject(text)
	if (!parts) {
		return {
			failure: fail(
				400,
				'BAD_REQUEST',
				'The draft must start with a line "Subject: ..." followed by the email text, so the person approved the subject too.',
				SEND_APPROVAL_HOWTO,
			),
		}
	}
	let to: Recipient[]
	try {
		to = parseRecipients(draft.to ?? '')
	} catch (err) {
		if (!(err instanceof GmailSendError)) throw err
		return {
			failure: fail(
				400,
				'BAD_REQUEST',
				`The card's recipient has no usable email address (${err.message}) ${SEND_APPROVAL_HOWTO}`,
			),
		}
	}

	// What goes out must be exactly what the person saw when they answered. Always compared,
	// also when the draft object was emptied or the answer carries no fingerprint: then there is
	// nothing to show it is the approved text, so it is not sent.
	if (
		!answer.approvedHash ||
		answer.approvedHash !== contentHash(to, [], parts.subject, parts.body)
	) {
		return { failure: changedAfterApproval() }
	}
	return { email: { to, subject: parts.subject, body: parts.body } }
}

/**
 * The email an object holds (`metadata.kind = 'email'`), and whether a person approved exactly
 * this text. The approval is the newest `approved` event a human wrote on the object, bound to
 * the content hash, so any edit to the recipients, subject or text withdraws it.
 */
async function loadObjectEmail(
	db: Database,
	storage: StorageProvider | undefined,
	workspaceId: string,
	objectId: string,
	/** True for an agent on Full: the files are read even with no approval. */
	allowUnapproved: boolean,
): Promise<
	| {
			email: OutgoingEmail
			contentHash: string
			approvalEventId: number | null
			objectType: string
			/** The draft's author, so the check result on it can be proven to come from someone else. */
			authorActorId: string | null
	  }
	| { failure: Fail }
> {
	const [object] = await db
		.select()
		.from(objects)
		.where(and(eq(objects.id, objectId), eq(objects.workspaceId, workspaceId)))
		.limit(1)
	if (!object) return { failure: fail(404, 'NOT_FOUND', 'That object does not exist.') }
	const preview = buildObjectPreview(object)
	if (!preview || preview.kind !== 'email') {
		return {
			failure: fail(
				400,
				'BAD_REQUEST',
				'That object is not an email draft. Set metadata.kind to "email", with to and subject in metadata and the text as its content.',
			),
		}
	}
	if (preview.missing.length > 0) {
		return {
			failure: fail(
				400,
				'BAD_REQUEST',
				`The draft is not complete. Missing: ${preview.missing.join(', ')}.`,
			),
		}
	}
	const metadata = (object.metadata ?? {}) as Record<string, unknown>
	const raw = (key: string) => (typeof metadata[key] === 'string' ? (metadata[key] as string) : '')
	let email: OutgoingEmail
	try {
		email = {
			to: parseRecipients(raw('to'), 'to'),
			cc: raw('cc') ? parseRecipients(raw('cc'), 'cc') : [],
			subject: preview.subject ?? '',
			body: preview.body,
		}
	} catch (err) {
		if (!(err instanceof GmailSendError)) throw err
		return { failure: sendFailureFor(err) }
	}
	const approval = await findCurrentApproval(db, workspaceId, objectId, preview.content_hash)
	// Files are read only once the send can go: after a person's approval, or at once for an agent
	// on Full. Until then nothing is sent, so nothing is checked.
	if (approval || allowUnapproved) {
		try {
			email.attachments = await loadEmailAttachments(
				{ db, storage },
				{
					workspaceId,
					ids: readAttachmentIds(object.metadata),
					approvedAt: approval?.createdAt ?? null,
					unapproved: !approval,
				},
			)
		} catch (err) {
			if (!(err instanceof EmailAttachmentError)) throw err
			return { failure: fail(400, 'BAD_REQUEST', err.message) }
		}
	}
	return {
		email,
		contentHash: preview.content_hash,
		approvalEventId: approval?.id ?? null,
		objectType: object.type,
		authorActorId: object.createdBy,
	}
}

app.openapi(sendRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const input = c.req.valid('json')
	assertWorkspaceWriterRole(c.get('workspaceRole'))

	// 1. Is Gmail connected, and may this actor write with it? The credential is read through
	// the audited path (Keychain), then access is checked against that same row.
	let credential: Awaited<ReturnType<typeof readGmailCredential>>
	try {
		credential = await readGmailCredential(db, workspaceId, actorId, 'gmail:send', input.account)
	} catch (err) {
		const f = credentialFailureFor(err)
		if (f) return c.json(f.body, f.status)
		throw err
	}
	if (!credential) {
		const f = fail(
			404,
			'NOT_FOUND',
			'Gmail is not connected in this workspace.',
			'Ask a person to connect Gmail in Settings → Integrations.',
		)
		return c.json(f.body, f.status)
	}
	const integrationId = credential.id
	// An Allow for just this chat lifts the agent to Draft (never Full on Gmail), so it can send
	// only what a person approved.
	const chat = await resolveCallerChat(db, c.req.header('x-maskin-session-id'), {
		workspaceId,
		actorId,
	})
	const access =
		(await resolveEffectiveLevel(db, workspaceId, integrationId, actorId, TOOL_NAME, {
			conversationId: chat?.conversationId ?? null,
		})) ?? 'none'
	if (!canDraft(access)) {
		const f = fail(
			403,
			'FORBIDDEN',
			accessDeniedMessage({
				providerLabel: 'Gmail',
				toolName: TOOL_NAME,
				kind: 'draft',
				access,
				group: refusedGroupOf('gmail', TOOL_NAME),
			}),
		)
		return c.json(f.body, f.status)
	}
	// 1b. The agent's level decides the send: Full sends as given, Draft sends only what a person
	// approved, a flow in pilot caps Full at Draft.
	const decision = await decideSend(db, {
		workspaceId,
		agentId: actorId,
		integrationId,
		tool: TOOL_NAME,
		conversationId: chat?.conversationId ?? null,
		sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
	})
	if (decision === 'denied') {
		const f = fail(403, 'FORBIDDEN', deniedMessage('emails'))
		return c.json(f.body, f.status)
	}
	const mayUnapproved = decision === 'send_now'

	// 2. Work out exactly what is being sent. An agent on Draft sends only an approved object
	// draft or an answered approval card; one on Full may also send an email given as to,
	// subject and body, or an object draft nobody has approved.
	let email: OutgoingEmail
	let mode: 'approved_draft' | 'direct'
	// True when the mandate rules were already asked for this send (a Draft send a Check then do
	// row released), so the direct branch must not ask them again and write a second record.
	let rulesCleared = false
	// Set when the rules allow this draft to go with no person's yes, on a row alone: the send is
	// held for the undo window instead of going now (see lib/held-sends/window.ts).
	let allowedHold: AllowedSendHold | null = null
	// For an object draft: the approval event that unlocks it, and the hash it was approved at.
	let objectDraft: {
		id: string
		type: string
		hash: string
		authorActorId: string | null
		approvalEventId: number | null
	} | null = null
	/**
	 * A flow set to rehearse captures this send instead of executing it. Asked before any approval
	 * is claimed and before the check or the Draft hold, so a rehearsal never asks a person about a
	 * send that will not run, and never spends a check or an approval on one. Fail closed on either
	 * error. Returns the answer to give the agent, or null to carry on.
	 */
	const rehearsalStop = async (): Promise<
		{ recorded: true; message: string } | { refused: string } | null
	> => {
		try {
			const rehearsal = await rehearseSend(db, {
				workspaceId,
				agentId: actorId,
				sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
				kind: 'email',
				tool: TOOL_NAME,
				mode: decision === 'send_now' ? 'always_allow' : 'ask_first',
				facts: await emailAudienceFacts(db, workspaceId, [
					...email.to.map((r) => r.address),
					...(email.cc ?? []).map((r) => r.address),
				]),
				text: `${email.subject}\n${email.body}`,
				viaDraft: objectDraft !== null,
				objectId: objectDraft?.id ?? null,
				kindLabel: 'Email',
			})
			if (!rehearsal.recorded) return null
			return { recorded: true, message: rehearsal.message }
		} catch (err) {
			if (err instanceof RehearsalCapped || err instanceof RehearsalUnavailable) {
				return { refused: err.message }
			}
			throw err
		}
	}
	if (input.object_id) {
		let loaded = await loadObjectEmail(
			db,
			c.get('storageProvider'),
			workspaceId,
			input.object_id,
			mayUnapproved,
		)
		if ('failure' in loaded) return c.json(loaded.failure.body, loaded.failure.status)
		email = loaded.email
		objectDraft = {
			id: input.object_id,
			type: loaded.objectType,
			hash: loaded.contentHash,
			authorActorId: loaded.authorActorId,
			approvalEventId: loaded.approvalEventId,
		}
		// Before the check, the Draft hold and any claim of an approval: a rehearsing flow records
		// this draft instead of asking anyone about it.
		const stop = await rehearsalStop()
		if (stop) {
			if ('refused' in stop) {
				const f = fail(403, 'FORBIDDEN', stop.refused)
				return c.json(f.body, f.status)
			}
			return c.json({ recorded: true, message: stop.message }, 200)
		}
		if (loaded.approvalEventId) {
			mode = 'approved_draft'
		} else if (mayUnapproved) {
			mode = 'direct'
		} else {
			// Draft with no person's yes. A Check then do row is the owner's standing approval here,
			// so ask the rules and the check before the Draft hold: a passing result releases it.
			// checkReleaseAtDraft holds on its own when the session runs under a flow in pilot, so a
			// pilot send always waits for a person, never a check (spec section 5).
			const release = await checkReleaseAtDraft(db, {
				workspaceId,
				agentId: actorId,
				sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
				kind: 'email',
				facts: await emailAudienceFacts(db, workspaceId, [
					...email.to.map((r) => r.address),
					...(email.cc ?? []).map((r) => r.address),
				]),
				text: `${email.subject}\n${email.body}`,
				viaDraft: true,
				objectId: input.object_id,
				check: {
					objectId: input.object_id,
					contentHash: loaded.contentHash,
					authorActorId: loaded.authorActorId,
				},
			})
			if (release.refusal) {
				const f = fail(403, 'FORBIDDEN', release.refusal)
				return c.json(f.body, f.status)
			}
			if (release.released) allowedHold = release.hold
			if (!release.released) {
				// Wording only: pilot is why a Full agent is capped at Draft here.
				const pilot = await pilotIsReason(db, {
					workspaceId,
					agentId: actorId,
					integrationId,
					tool: TOOL_NAME,
					conversationId: chat?.conversationId ?? null,
					sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
				})
				const f = fail(
					403,
					'FORBIDDEN',
					pilot
						? withPilotReason(
								'Not sent. A person has to approve this email before it is sent.',
								true,
							)
						: 'Not sent. This agent has Draft access, so a person has to approve this email. The draft shows an Approve button in For You and in chat; they can edit the text there first, or just say yes in the chat (then call approve_draft_from_chat). End your turn; when they have approved it, call this tool again with the same object_id.',
				)
				return c.json(f.body, f.status)
			}
			// A checker's pass released it: read the files as Full would, and send it directly.
			const checkedHash = loaded.contentHash
			loaded = await loadObjectEmail(
				db,
				c.get('storageProvider'),
				workspaceId,
				input.object_id,
				true,
			)
			if ('failure' in loaded) return c.json(loaded.failure.body, loaded.failure.status)
			// An edit between the check and this reload (the author can make one while the send is
			// in flight) means the text about to go is not the text the checker read: hold it.
			if (loaded.contentHash !== checkedHash) {
				const f = fail(403, 'FORBIDDEN', checkRefusalMessage('stale'))
				return c.json(f.body, f.status)
			}
			email = loaded.email
			mode = 'direct'
			rulesCleared = true
		}
	} else if (input.approval_comment_id) {
		const loaded = await loadApproval(
			db,
			workspaceId,
			actorId,
			input.approval_comment_id,
			input.draft_id,
		)
		if ('failure' in loaded) return c.json(loaded.failure.body, loaded.failure.status)
		email = loaded.email
		mode = 'approved_draft'
	} else if (mayUnapproved) {
		try {
			email = {
				to: parseRecipients(input.to as string, 'to'),
				cc: input.cc ? parseRecipients(input.cc, 'cc') : [],
				subject: input.subject as string,
				body: input.body as string,
			}
		} catch (err) {
			if (!(err instanceof GmailSendError)) throw err
			const f = sendFailureFor(err)
			return c.json(f.body, f.status)
		}
		mode = 'direct'
	} else {
		// A new email passed straight to the tool by an agent on Draft: nothing a
		// person has approved yet.
		const pilot = await pilotIsReason(db, {
			workspaceId,
			agentId: actorId,
			integrationId,
			tool: TOOL_NAME,
			conversationId: chat?.conversationId ?? null,
			sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
		})
		const f = fail(
			403,
			'FORBIDDEN',
			pilot
				? withPilotReason('Not sent. A person has to approve this email before it is sent.', true)
				: 'Not sent. This agent has Draft access, so a person has to approve this email before it is sent.',
			pilot
				? SEND_APPROVAL_HOWTO.replace(
						'This agent has Draft access, so a person approves each email first. ',
						'',
					)
				: SEND_APPROVAL_HOWTO,
		)
		return c.json(f.body, f.status)
	}

	const hash = contentHash(email.to, email.cc ?? [], email.subject, email.body)

	// An object draft captured above; every other path captures here, before the approval is
	// claimed.
	if (objectDraft === null) {
		const stop = await rehearsalStop()
		if (stop) {
			if ('refused' in stop) {
				const f = fail(403, 'FORBIDDEN', stop.refused)
				return c.json(f.body, f.status)
			}
			return c.json({ recorded: true, message: stop.message }, 200)
		}
	}

	if (mode === 'direct') {
		// No person has read this exact text. The mandate rules and the hard floors (first contact,
		// price) apply on top of the agent's send setting, and can only tighten it. Skipped when a
		// Draft send was already released above, so one decision writes one record.
		if (!rulesCleared) {
			const ruled = await decideSendByRules(db, {
				workspaceId,
				agentId: actorId,
				sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
				kind: 'email',
				mode: 'always_allow',
				facts: await emailAudienceFacts(db, workspaceId, [
					...email.to.map((r) => r.address),
					...(email.cc ?? []).map((r) => r.address),
				]),
				text: `${email.subject}\n${email.body}`,
				viaDraft: objectDraft !== null,
				objectId: objectDraft?.id ?? null,
				...(objectDraft
					? {
							check: {
								objectId: objectDraft.id,
								contentHash: objectDraft.hash,
								authorActorId: objectDraft.authorActorId,
							},
						}
					: {}),
			})
			if (ruled.decision === 'denied') {
				const f = fail(403, 'FORBIDDEN', `Not sent. ${ruled.message}`)
				return c.json(f.body, f.status)
			}
			if (ruled.decision === 'needs_approval') {
				// A Check then do hold already names its own way out (the checker's tool, or a yes in
				// the chat); the Draft howto would only point a Full-level send at a person's card.
				const f = fail(
					403,
					'FORBIDDEN',
					`Not sent. ${ruled.message}`,
					ruled.gate?.outcome === 'check' ? undefined : SEND_APPROVAL_HOWTO,
				)
				return c.json(f.body, f.status)
			}
			allowedHold = ruled.hold
		}
		// A draft that already went is not sent again, and neither is the same text within a day:
		// an agent that retries after a timeout must not send the same email twice.
		if (objectDraft && (await hasDelivered(db, workspaceId, objectDraft.id))) {
			const f = fail(
				409,
				'CONFLICT',
				'This draft was already sent. Do not send it again. Create a new task for a new email.',
			)
			return c.json(f.body, f.status)
		}
		const since = new Date(Date.now() - DUPLICATE_WINDOW_MS)
		const [dup] = await db
			.select({ id: events.id })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, workspaceId),
					eq(events.entityId, integrationId),
					gt(events.createdAt, since),
					sql`${events.data}->>'content_hash' = ${hash}`,
				),
			)
			.limit(1)
		if (dup) {
			const f = fail(
				409,
				'CONFLICT',
				'This exact email was already sent in the last 24 hours. Do not send it again.',
			)
			return c.json(f.body, f.status)
		}
		// A row allowed this draft with no person's yes (Do and tell, or Check then do whose check
		// passed): it waits for the undo window and the sweep sends it through the email sender.
		// Nothing is claimed or logged as sent yet, because nothing has gone.
		if (objectDraft && allowedHold) {
			const held = await holdAllowedSend(db, {
				workspaceId,
				agentId: actorId,
				kind: 'email',
				hold: allowedHold,
				objectType: objectDraft.type,
				sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
				integrationId,
			})
			return c.json(
				{
					held: true,
					message: heldSendMessage(),
					release_at: held.releaseAt.toISOString(),
				},
				200,
			)
		}
		// Released on Full with no approval: log it on the draft.
		if (objectDraft) {
			await recordAutoSent(db, {
				workspaceId,
				agentId: actorId,
				object: { id: objectDraft.id, type: objectDraft.type },
				kind: 'email',
				contentHash: objectDraft.hash,
			})
		}
	}

	// 3. One send per approval: claim it before calling Gmail, so two calls cannot both send.
	const approvalId = input.approval_comment_id ?? objectDraft?.approvalEventId ?? null
	const approval: ApprovalRef | null = approvalId
		? {
				workspaceId,
				integrationId,
				actorId,
				// For an object draft this is the id of the person's `approved` event: one approval,
				// one send, the same claim a decision card uses.
				approvalCommentId: approvalId,
				...(input.draft_id ? { draftId: input.draft_id } : {}),
			}
		: null
	if (approval && !(await claimApprovalForSend(db, approval))) {
		const state = await approvalSendState(db, approval)
		const f = fail(
			409,
			'CONFLICT',
			state === 'sent'
				? 'This approval was already used to send an email. Do not send it again.'
				: 'This approval is being used, or a send did not finish cleanly. Do not send it again; ask a person to check the Sent folder.',
		)
		return c.json(f.body, f.status)
	}
	const settle = async (outcome: 'released' | 'unknown') => {
		if (approval) await settleApprovalSend(db, approval, outcome)
	}

	// 4. Get a live token (refreshing it if needed), then send.
	let accessToken: string
	try {
		accessToken = await new TokenManager().getValidToken(db, integrationId, getProvider('gmail'))
	} catch (err) {
		await settle('released')
		if (err instanceof IntegrationAuthRevokedError) {
			const f = fail(
				409,
				'CONFLICT',
				'Gmail cannot be used right now. A person needs to reconnect Gmail in Settings → Integrations.',
			)
			return c.json(f.body, f.status)
		}
		throw err
	}

	try {
		const sent = await sendEmail(accessToken, email)
		void trackSendExecuted({
			workspaceId,
			actorId,
			kind: 'email',
			approved: mode === 'approved_draft',
		})
		try {
			await recordEvent(db, {
				workspaceId,
				actorId,
				action: 'updated',
				entityType: 'integration',
				entityId: integrationId,
				data: {
					provider: 'gmail',
					gmail_action: 'sent',
					mode,
					message_id: sent.messageId,
					thread_id: sent.threadId,
					content_hash: hash,
					to: email.to
						.map((r) => r.address)
						.join(', ')
						.slice(0, 300),
					recipients: email.to.length + (email.cc?.length ?? 0),
					...(email.attachments?.length ? { attachments: email.attachments.length } : {}),
					...(approvalId ? { approval_comment_id: approvalId } : {}),
					...(input.draft_id ? { approval_draft_id: input.draft_id } : {}),
					...(objectDraft ? { object_id: objectDraft.id } : {}),
				},
			})
			// The draft's own log says it went, so its card can turn into a receipt.
			if (objectDraft) {
				await recordEvent(db, {
					workspaceId,
					actorId,
					action: DELIVERED_ACTION,
					entityType: objectDraft.type,
					entityId: objectDraft.id,
					data: {
						provider: 'gmail',
						content_hash: objectDraft.hash,
						message_id: sent.messageId,
						thread_id: sent.threadId,
						mode,
					},
				})
				// The send ends the task it carried out, so nothing still says "to do" for it.
				await recordSendOutcome(db, {
					workspaceId,
					actorId,
					target: { id: objectDraft.id, type: objectDraft.type },
					provider: 'gmail',
					skipDeliveredEvent: true,
				})
			}
		} catch (bookkeepingErr) {
			// The email is gone. Bookkeeping must not turn that into an error the caller retries.
			logger.error('Gmail email sent but the record of it failed', {
				workspaceId,
				messageId: sent.messageId,
				error: bookkeepingErr instanceof Error ? bookkeepingErr.message : String(bookkeepingErr),
			})
		}
		return c.json({ message_id: sent.messageId, thread_id: sent.threadId, mode }, 200)
	} catch (err) {
		if (!(err instanceof GmailSendError)) throw err
		logger.warn('Gmail send failed', {
			workspaceId,
			code: err.code,
			providerStatus: err.providerStatus,
		})
		// A refusal means nothing was sent, so the draft can be tried again. An unknown outcome
		// keeps the claim: sending again could deliver it twice.
		if (err.code === 'UNKNOWN_OUTCOME') await settle('unknown')
		else await settle('released')
		const f = sendFailureFor(err)
		return c.json(f.body, f.status)
	}
})

const SAVE_TOOL_NAME = 'gmail_save_attachment'

const saveAttachmentBodySchema = z.object({
	account: accountSchema,
	message_id: z.string().min(1).max(64),
	attachment_id: z.string().min(1).max(4096),
	part_id: z.string().min(1).max(64).optional(),
})

const saveAttachmentRoute = createRoute({
	method: 'post',
	path: '/save-attachment',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Save one Gmail attachment as a workspace file',
	description:
		'Reads one attachment of one message of the connected Gmail account and stores it as a workspace file. The attachment is matched by part_id first (attachment ids change between reads). Needs "Read" or "Read & write" access to Gmail. The name and type come from the message, not the caller.',
	request: {
		headers: workspaceIdHeader,
		body: { content: { 'application/json': { schema: saveAttachmentBodySchema } }, required: true },
	},
	responses: {
		201: {
			description: 'Saved',
			content: {
				'application/json': {
					schema: z.object({
						file_id: z.string().uuid(),
						name: z.string(),
						mime_type: z.string(),
						size_bytes: z.number().int(),
						url: z.string(),
					}),
				},
			},
		},
		400: { description: 'Invalid', content: { 'application/json': { schema: errorSchema } } },
		403: { description: 'Not allowed', content: { 'application/json': { schema: errorSchema } } },
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
		409: { description: 'Conflict', content: { 'application/json': { schema: errorSchema } } },
		413: { description: 'Too large', content: { 'application/json': { schema: errorSchema } } },
		422: { description: 'Refused', content: { 'application/json': { schema: errorSchema } } },
		502: { description: 'Gmail error', content: { 'application/json': { schema: errorSchema } } },
	},
})

function attachmentFailureFor(
	err: GmailAttachmentError,
): Fail | { status: 413; body: Fail['body'] } {
	switch (err.code) {
		case 'INVALID_INPUT':
			return fail(400, 'BAD_REQUEST', err.message)
		case 'NOT_FOUND':
			return fail(404, 'NOT_FOUND', err.message)
		case 'TOO_LARGE':
			return { status: 413, body: createApiError('BAD_REQUEST', err.message) }
		case 'RECONSENT_REQUIRED':
		case 'INSUFFICIENT_SCOPE':
			return fail(409, 'CONFLICT', err.message)
		case 'REJECTED':
			return fail(422, 'BAD_REQUEST', err.message)
		default:
			return fail(502, 'INTERNAL_ERROR', err.message)
	}
}

app.openapi(saveAttachmentRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const input = c.req.valid('json')
	assertWorkspaceWriterRole(c.get('workspaceRole'))

	let credential: Awaited<ReturnType<typeof readGmailCredential>>
	try {
		credential = await readGmailCredential(
			db,
			workspaceId,
			actorId,
			'gmail:read-attachment',
			input.account,
		)
	} catch (err) {
		const f = credentialFailureFor(err)
		if (f) return c.json(f.body, f.status)
		throw err
	}
	if (!credential) {
		const f = fail(
			404,
			'NOT_FOUND',
			'Gmail is not connected in this workspace.',
			'Ask a person to connect Gmail in Settings → Integrations.',
		)
		return c.json(f.body, f.status)
	}
	// Reading one attachment is a read of the mailbox, so "Read" is enough.
	const access =
		(await resolveEffectiveLevel(db, workspaceId, credential.id, actorId, SAVE_TOOL_NAME)) ?? 'none'
	if (!canRead(access)) {
		const f = fail(
			403,
			'FORBIDDEN',
			accessDeniedMessage({
				providerLabel: 'Gmail',
				toolName: SAVE_TOOL_NAME,
				kind: 'read',
				access,
			}),
		)
		return c.json(f.body, f.status)
	}

	const storage = c.get('storageProvider')
	if (!storage) {
		const f = fail(502, 'INTERNAL_ERROR', 'File storage is not configured')
		return c.json(f.body, f.status)
	}

	let frontendUrl: string
	try {
		frontendUrl = frontendBaseUrl()
	} catch (err) {
		logger.error('Cannot mint file URL', { error: String(err) })
		const f = fail(502, 'INTERNAL_ERROR', 'File URL not configured')
		return c.json(f.body, f.status)
	}

	let accessToken: string
	try {
		accessToken = await new TokenManager().getValidToken(db, credential.id, getProvider('gmail'))
	} catch (err) {
		if (err instanceof IntegrationAuthRevokedError) {
			const f = fail(
				409,
				'CONFLICT',
				'Gmail cannot be used right now. A person needs to reconnect Gmail in Settings → Integrations.',
			)
			return c.json(f.body, f.status)
		}
		throw err
	}

	try {
		const attachment = await fetchGmailAttachment(
			accessToken,
			input.message_id,
			input.attachment_id,
			input.part_id,
		)
		const file = await storeAttachmentFile({ db, storage }, { workspaceId, actorId, ...attachment })
		try {
			await recordEvent(db, {
				workspaceId,
				actorId,
				action: 'created',
				entityType: 'file',
				entityId: file.id,
				data: {
					id: file.id,
					name: file.name,
					mimeType: file.mimeType,
					sizeBytes: file.sizeBytes,
					source: 'gmail-attachment',
					gmail_message_id: input.message_id,
				},
				provenance: { sessionId: c.get('maskinSessionId'), entityKind: 'file' },
			})
		} catch (bookkeepingErr) {
			logger.error('Gmail attachment saved but the record of it failed', {
				workspaceId,
				fileId: file.id,
				error: bookkeepingErr instanceof Error ? bookkeepingErr.message : String(bookkeepingErr),
			})
		}
		return c.json(
			{
				file_id: file.id,
				name: file.name,
				mime_type: file.mimeType,
				size_bytes: file.sizeBytes,
				url: fileViewerUrl(frontendUrl, workspaceId, file.id),
			},
			201,
		)
	} catch (err) {
		if (!(err instanceof GmailAttachmentError)) throw err
		logger.warn('Gmail attachment save failed', { workspaceId, code: err.code })
		const f = attachmentFailureFor(err)
		return c.json(f.body, f.status)
	}
})

// ---- read, search and tidy mail through the normal Gmail API ------------------------------
//
// Google's hosted Gmail tool server can refuse our sign-in (401) while the normal API accepts
// the same token. These three tools do search, read one thread and archive or label it there.
// Reading needs "Read"; archiving or labelling needs "Read & write". Nothing here sends.

const SEARCH_TOOL_NAME = 'gmail_search_mail'
const READ_THREAD_TOOL_NAME = 'gmail_read_thread'
const LABEL_TOOL_NAME = 'gmail_change_labels'

const errorResponses = {
	400: { description: 'Invalid', content: { 'application/json': { schema: errorSchema } } },
	403: { description: 'Not allowed', content: { 'application/json': { schema: errorSchema } } },
	404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
	409: { description: 'Conflict', content: { 'application/json': { schema: errorSchema } } },
	422: { description: 'Refused', content: { 'application/json': { schema: errorSchema } } },
	502: { description: 'Gmail error', content: { 'application/json': { schema: errorSchema } } },
}

function mailFailureFor(err: GmailMailError): Fail {
	switch (err.code) {
		case 'INVALID_INPUT':
			return fail(400, 'BAD_REQUEST', err.message)
		case 'NOT_FOUND':
			return fail(404, 'NOT_FOUND', err.message)
		case 'RECONSENT_REQUIRED':
		case 'INSUFFICIENT_SCOPE':
			return fail(409, 'CONFLICT', err.message)
		case 'REJECTED':
			return fail(422, 'BAD_REQUEST', err.message)
		default:
			return fail(502, 'INTERNAL_ERROR', err.message)
	}
}

/**
 * A Gmail access token for the caller, or the failure to answer with. `need` is the access the
 * tool asks for: reading is a read of the mailbox, archiving or labelling is a write.
 */
async function gmailTokenFor(
	db: Database,
	input: {
		workspaceId: string
		actorId: string
		account?: string
		toolName: string
		need: 'read' | 'write'
	},
): Promise<{ accessToken: string } | { failure: Fail }> {
	const { workspaceId, actorId, account, toolName, need } = input
	let credential: Awaited<ReturnType<typeof readGmailCredential>>
	try {
		credential = await readGmailCredential(
			db,
			workspaceId,
			actorId,
			need === 'read' ? 'gmail:read-mail' : 'gmail:modify-labels',
			account,
		)
	} catch (err) {
		const f = credentialFailureFor(err)
		if (f) return { failure: f }
		throw err
	}
	if (!credential) {
		return {
			failure: fail(
				404,
				'NOT_FOUND',
				'Gmail is not connected in this workspace.',
				'Ask a person to connect Gmail in Settings → Integrations.',
			),
		}
	}
	const access =
		(await resolveEffectiveLevel(db, workspaceId, credential.id, actorId, toolName)) ?? 'none'
	if (need === 'read' ? !canRead(access) : !canWrite(access)) {
		return {
			failure: fail(
				403,
				'FORBIDDEN',
				accessDeniedMessage({ providerLabel: 'Gmail', toolName, kind: need, access }),
			),
		}
	}
	try {
		const accessToken = await new TokenManager().getValidToken(
			db,
			credential.id,
			getProvider('gmail'),
		)
		return { accessToken }
	} catch (err) {
		if (err instanceof IntegrationAuthRevokedError) {
			return {
				failure: fail(
					409,
					'CONFLICT',
					'Gmail cannot be used right now. A person needs to reconnect Gmail in Settings → Integrations.',
				),
			}
		}
		throw err
	}
}

const searchQuerySchema = z.object({
	account: accountSchema,
	q: z.string().max(500).optional(),
	max_results: z.coerce.number().int().min(1).max(20).optional(),
	page_token: z.string().min(1).max(512).optional(),
})

const searchRoute = createRoute({
	method: 'get',
	path: '/search',
	tags: ['integrations'],
	summary: 'Search Gmail threads through the normal Gmail API',
	description:
		'Threads of the connected Gmail account that match a Gmail search, newest first, with subject, first sender, last date, snippet and labels. Needs "Read" or "Read & write" access to Gmail.',
	request: { headers: workspaceIdHeader, query: searchQuerySchema },
	responses: {
		200: {
			description: 'Matching threads',
			content: {
				'application/json': {
					schema: z.object({
						threads: z.array(
							z.object({
								thread_id: z.string(),
								subject: z.string(),
								from: z.string(),
								date: z.string().nullable(),
								snippet: z.string(),
								message_count: z.number().int(),
								labels: z.array(z.string()),
								unread: z.boolean(),
							}),
						),
						next_page_token: z.string().nullable(),
					}),
				},
			},
		},
		...errorResponses,
	},
})

app.openapi(searchRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const query = c.req.valid('query')
	assertWorkspaceWriterRole(c.get('workspaceRole'))

	const auth = await gmailTokenFor(db, {
		workspaceId,
		actorId,
		account: query.account,
		toolName: SEARCH_TOOL_NAME,
		need: 'read',
	})
	if ('failure' in auth) return c.json(auth.failure.body, auth.failure.status)

	try {
		const result = await searchThreads(auth.accessToken, {
			query: query.q,
			maxResults: query.max_results,
			pageToken: query.page_token,
		})
		return c.json(result, 200)
	} catch (err) {
		if (!(err instanceof GmailMailError)) throw err
		logger.warn('Gmail search failed', { workspaceId, code: err.code })
		const f = mailFailureFor(err)
		return c.json(f.body, f.status)
	}
})

const threadAttachmentSchema = z.object({
	name: z.string(),
	mime_type: z.string(),
	size_bytes: z.number().int(),
	part_id: z.string().nullable(),
	attachment_id: z.string(),
})

const readThreadRoute = createRoute({
	method: 'get',
	path: '/thread',
	tags: ['integrations'],
	summary: 'Read one Gmail thread through the normal Gmail API',
	description:
		'Every message of one thread of the connected Gmail account: sender, recipients, subject, date, labels, the text of the body (cut at 20,000 characters) and the attachments it lists. Needs "Read" or "Read & write" access to Gmail.',
	request: {
		headers: workspaceIdHeader,
		query: z.object({ account: accountSchema, thread_id: z.string().min(1).max(64) }),
	},
	responses: {
		200: {
			description: 'The thread',
			content: {
				'application/json': {
					schema: z.object({
						thread_id: z.string(),
						subject: z.string(),
						labels: z.array(z.string()),
						messages: z.array(
							z.object({
								message_id: z.string(),
								from: z.string(),
								to: z.string(),
								cc: z.string(),
								subject: z.string(),
								date: z.string().nullable(),
								labels: z.array(z.string()),
								body: z.string(),
								body_truncated: z.boolean(),
								attachments: z.array(threadAttachmentSchema),
							}),
						),
					}),
				},
			},
		},
		...errorResponses,
	},
})

app.openapi(readThreadRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const query = c.req.valid('query')
	assertWorkspaceWriterRole(c.get('workspaceRole'))

	const auth = await gmailTokenFor(db, {
		workspaceId,
		actorId,
		account: query.account,
		toolName: READ_THREAD_TOOL_NAME,
		need: 'read',
	})
	if ('failure' in auth) return c.json(auth.failure.body, auth.failure.status)

	try {
		return c.json(await readThread(auth.accessToken, query.thread_id), 200)
	} catch (err) {
		if (!(err instanceof GmailMailError)) throw err
		logger.warn('Gmail thread read failed', { workspaceId, code: err.code })
		const f = mailFailureFor(err)
		return c.json(f.body, f.status)
	}
})

const changeLabelsBodySchema = z.object({
	account: accountSchema,
	thread_id: z.string().min(1).max(64),
	archive: z.boolean().optional(),
	add_labels: z.array(z.string().min(1).max(225)).max(20).optional(),
	remove_labels: z.array(z.string().min(1).max(225)).max(20).optional(),
})

const changeLabelsRoute = createRoute({
	method: 'post',
	path: '/thread-labels',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Archive or label one Gmail thread through the normal Gmail API',
	description:
		'Archives one thread of the connected Gmail account (takes it out of the inbox) and/or adds or removes labels, by Gmail label name or id. A label that does not exist is refused, not created. Trash, spam, sent and draft cannot be changed here. Needs "Read & write" access to Gmail.',
	request: {
		headers: workspaceIdHeader,
		body: { content: { 'application/json': { schema: changeLabelsBodySchema } }, required: true },
	},
	responses: {
		200: {
			description: 'Changed',
			content: {
				'application/json': {
					schema: z.object({
						thread_id: z.string(),
						archived: z.boolean(),
						added: z.array(z.string()),
						removed: z.array(z.string()),
						labels: z.array(z.string()),
					}),
				},
			},
		},
		...errorResponses,
	},
})

app.openapi(changeLabelsRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const input = c.req.valid('json')
	assertWorkspaceWriterRole(c.get('workspaceRole'))

	const auth = await gmailTokenFor(db, {
		workspaceId,
		actorId,
		account: input.account,
		toolName: LABEL_TOOL_NAME,
		need: 'write',
	})
	if ('failure' in auth) return c.json(auth.failure.body, auth.failure.status)

	try {
		const result = await changeThreadLabels(auth.accessToken, input.thread_id, {
			archive: input.archive,
			addLabels: input.add_labels,
			removeLabels: input.remove_labels,
		})
		return c.json(result, 200)
	} catch (err) {
		if (!(err instanceof GmailMailError)) throw err
		logger.warn('Gmail label change failed', { workspaceId, code: err.code })
		const f = mailFailureFor(err)
		return c.json(f.body, f.status)
	}
})

export default app
