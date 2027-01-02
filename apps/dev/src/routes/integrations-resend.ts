import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { objects } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { and, eq } from 'drizzle-orm'
import { trackSendExecuted } from '../lib/analytics/send-events'
import { checkRefusalMessage } from '../lib/check/results'
import {
	EmailAttachmentError,
	loadEmailAttachments,
	readAttachmentIds,
} from '../lib/email-attachments'
import { createApiError, validationFailureHook } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { heldSendMessage, holdAllowedSend } from '../lib/held-sends/window'
import { canDraft, resolveEffectiveLevel } from '../lib/integrations/agent-access'
import { IntegrationAuthRevokedError, ScopeDeniedError } from '../lib/integrations/errors'
import { getIntegrationCredential } from '../lib/integrations/lookup'
import { TokenManager } from '../lib/integrations/oauth/token-manager'
import { GmailSendError, parseRecipients } from '../lib/integrations/providers/gmail/send'
import { readAgentMailbox } from '../lib/integrations/providers/resend/mailbox'
import { ResendSendError, sendResendEmail } from '../lib/integrations/providers/resend/send'
import {
	type ResendApprovalRef,
	claimResendApproval,
	releaseResendApproval,
	resendApprovalState,
} from '../lib/integrations/providers/resend/send-claim'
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
 * Send an email from the workspace's connected Resend account. Behind the `resend_send_email`
 * tool, the way `gmail_send_email` is behind Gmail (routes/integrations-gmail.ts), with the
 * same rules:
 *
 *  - Needs Draft or Full on Resend. An agent on Draft needs a person's approval of this exact
 *    email; one on Full sends the draft at once, and Read refuses. The only input is `object_id`: the email is read from the object
 *    (`metadata.kind = "email"`), so nothing the agent passes can change what goes out.
 *  - Any edit to the recipients, subject or text withdraws an approval (it is bound to the
 *    content hash), and one approval sends once.
 *  - The sender is the agent's own mailbox, read on the server (mailbox.ts), never from the
 *    call. An agent with no mailbox cannot send.
 *  - The approval's id is the Resend idempotency key, so a retry cannot deliver twice.
 *
 * The Resend MCP's own send tools go through the gateway, which applies the same level
 * (tool-kinds.ts, mcp-gateway.ts).
 */
const app = new OpenAPIHono<{
	Variables: {
		db: Database
		actorId: string
		workspaceRole?: string
		storageProvider?: StorageProvider
		apiKeySessionId?: string | null
		maskinSessionId?: string
	}
}>({ defaultHook: validationFailureHook })

const TOOL_NAME = 'resend_send_email'

const sendBodySchema = z
	.object({ object_id: z.string().uuid() })
	// A to, subject or body here would be an email nobody approved: refuse instead of ignoring.
	.strict()

const sendRoute = createRoute({
	method: 'post',
	path: '/send',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Send an email draft from the agent mailbox through Resend',
	description:
		'Needs Draft or Full access to Resend, a mailbox recorded for the calling agent, and an email draft (object_id). An agent on Draft needs a draft a person approved; one on Full sends it at once. Sends once per approval, or once per draft.',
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
							email_id: z.string(),
							from: z.string(),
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
		502: { description: 'Resend error', content: { 'application/json': { schema: errorSchema } } },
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

function sendFailureFor(err: ResendSendError): Fail {
	switch (err.code) {
		case 'INVALID_EMAIL':
			return fail(400, 'BAD_REQUEST', err.message)
		case 'AUTH_REJECTED':
			return fail(409, 'CONFLICT', err.message)
		case 'REJECTED':
			return fail(422, 'BAD_REQUEST', err.message)
		case 'UNKNOWN_OUTCOME':
			return fail(502, 'INTERNAL_ERROR', err.message)
	}
}

/** The workspace's Resend key, read through Keychain so the read is gated and audited. */
const readResendCredential = (db: Database, workspaceId: string, actorId: string) =>
	getIntegrationCredential(db, workspaceId, 'resend', actorId, {
		fallbackToAnyActor: true,
		ctx: readContextFor(actorId, 'resend:send'),
	})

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
) {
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
	try {
		const to = parseRecipients(raw('to'), 'to').map((r) => r.address)
		const cc = raw('cc') ? parseRecipients(raw('cc'), 'cc').map((r) => r.address) : []
		const approval = await findCurrentApproval(db, workspaceId, objectId, preview.content_hash)
		// Files are read only once the send can go (after an approval, or at once for an agent on
		// Full): until then nothing is sent.
		const attachments =
			approval || allowUnapproved
				? await loadEmailAttachments(
						{ db, storage },
						{
							workspaceId,
							ids: readAttachmentIds(object.metadata),
							approvedAt: approval?.createdAt ?? null,
							unapproved: !approval,
						},
					)
				: []
		return {
			email: { to, cc, subject: preview.subject ?? '', body: preview.body, attachments },
			contentHash: preview.content_hash,
			approvalEventId: approval?.id ?? null,
			objectType: object.type,
			authorActorId: object.createdBy,
		}
	} catch (err) {
		// Gmail's parser is the one address reader both send routes share.
		if (err instanceof GmailSendError || err instanceof EmailAttachmentError) {
			return { failure: fail(400, 'BAD_REQUEST', err.message) }
		}
		throw err
	}
}

app.openapi(sendRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { object_id: objectId } = c.req.valid('json')
	assertWorkspaceWriterRole(c.get('workspaceRole'))

	// 1. Is Resend connected, and may this actor write with it?
	let credential: Awaited<ReturnType<typeof readResendCredential>>
	try {
		credential = await readResendCredential(db, workspaceId, actorId)
	} catch (err) {
		if (err instanceof ScopeDeniedError) {
			const f = fail(
				403,
				'FORBIDDEN',
				'You do not have access to Resend in this workspace. A workspace admin can grant it under Settings → Integrations.',
			)
			return c.json(f.body, f.status)
		}
		throw err
	}
	if (!credential) {
		const f = fail(
			404,
			'NOT_FOUND',
			'Resend is not connected in this workspace.',
			'Ask a person to connect Resend in Settings → Integrations.',
		)
		return c.json(f.body, f.status)
	}
	const integrationId = credential.id
	const access =
		(await resolveEffectiveLevel(db, workspaceId, integrationId, actorId, TOOL_NAME)) ?? 'none'
	if (!canDraft(access)) {
		const f = fail(
			403,
			'FORBIDDEN',
			accessDeniedMessage({
				providerLabel: 'Resend',
				toolName: TOOL_NAME,
				kind: 'draft',
				access,
				group: refusedGroupOf('resend', TOOL_NAME),
			}),
		)
		return c.json(f.body, f.status)
	}

	// 2. The sender is this agent's mailbox, recorded on the server. Nothing in the call or the
	// draft can name it, so an agent cannot send as someone else, and one with no mailbox
	// cannot send at all.
	const from = await readAgentMailbox(db, actorId)
	if (!from) {
		const f = fail(
			403,
			'FORBIDDEN',
			'Not sent. No mailbox is recorded for you, so there is no address to send from.',
			'Ask a human workspace admin to set your mailbox (the "mailbox" field on your agent), then call this again.',
		)
		return c.json(f.body, f.status)
	}

	// 3. The agent's level on Resend decides the send (Full sends, Draft waits for a person), then
	// exactly what is going out.
	const decision = await decideSend(db, {
		workspaceId,
		agentId: actorId,
		integrationId,
		tool: TOOL_NAME,
		sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
	})
	if (decision === 'denied') {
		const f = fail(403, 'FORBIDDEN', deniedMessage('emails from your own address'))
		return c.json(f.body, f.status)
	}
	let loaded = await loadObjectEmail(
		db,
		c.get('storageProvider'),
		workspaceId,
		objectId,
		decision === 'send_now',
	)
	if (loaded.failure) return c.json(loaded.failure.body, loaded.failure.status)
	// True when the mandate rules were already asked for this send (a Draft send a Check then do
	// row released), so the block below must not ask them again and write a second record.
	let rulesCleared = false
	// Set when the rules allow this draft to go with no person's yes, on a row alone: the send is
	// held for the undo window instead of going now (see lib/held-sends/window.ts).
	let allowedHold: AllowedSendHold | null = null
	// A flow set to rehearse captures this send instead of executing it, before the Draft hold and
	// before the approval is claimed: a rehearsal never asks a person about a send that will not
	// run, and never spends a check or an approval on one. Fail closed on either error.
	try {
		const rehearsal = await rehearseSend(db, {
			workspaceId,
			agentId: actorId,
			sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
			kind: 'agent_email',
			tool: TOOL_NAME,
			mode: decision === 'send_now' ? 'always_allow' : 'ask_first',
			facts: await emailAudienceFacts(db, workspaceId, [
				...loaded.email.to,
				...(loaded.email.cc ?? []),
			]),
			text: `${loaded.email.subject}\n${loaded.email.body}`,
			viaDraft: true,
			objectId,
			kindLabel: 'Email from your own address',
		})
		if (rehearsal.recorded) {
			return c.json({ recorded: true, message: rehearsal.message }, 200)
		}
	} catch (err) {
		if (err instanceof RehearsalCapped || err instanceof RehearsalUnavailable) {
			const f = fail(403, 'FORBIDDEN', err.message)
			return c.json(f.body, f.status)
		}
		throw err
	}
	if (!loaded.approvalEventId && decision === 'needs_approval') {
		// Draft with no person's yes. A Check then do row is the owner's standing approval here, so
		// ask the rules and the check before the Draft hold: a passing result releases it.
		// checkReleaseAtDraft holds on its own when the session runs under a flow in pilot, so a
		// pilot send always waits for a person, never a check (spec section 5).
		const release = await checkReleaseAtDraft(db, {
			workspaceId,
			agentId: actorId,
			sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
			kind: 'agent_email',
			facts: await emailAudienceFacts(db, workspaceId, [
				...loaded.email.to,
				...(loaded.email.cc ?? []),
			]),
			text: `${loaded.email.subject}\n${loaded.email.body}`,
			viaDraft: true,
			objectId,
			check: {
				objectId,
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
				sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
			})
			const askFirst = 'This agent has Draft access, so a person has to approve this email.'
			const f = fail(
				403,
				'FORBIDDEN',
				withPilotReason(
					`Not sent. ${pilot ? 'A person has to approve this email.' : askFirst} The draft shows an Approve button in For You and in chat; they can edit the text there first. If the person has just said yes in a chat you are in, after you showed them this draft there, call approve_draft_from_chat with this object_id and the id of their message, then call this tool again. Otherwise end your turn; when they have approved it, call this tool again with the same object_id.`,
					pilot,
				),
			)
			return c.json(f.body, f.status)
		}
		// A checker's pass released it: read the files as Full would, and send it directly.
		const checkedHash = loaded.contentHash
		loaded = await loadObjectEmail(db, c.get('storageProvider'), workspaceId, objectId, true)
		if (loaded.failure) return c.json(loaded.failure.body, loaded.failure.status)
		// An edit between the check and this reload (the author can make one while the send is in
		// flight) means the text about to go is not the text the checker read: hold it.
		if (loaded.contentHash !== checkedHash) {
			const f = fail(403, 'FORBIDDEN', checkRefusalMessage('stale'))
			return c.json(f.body, f.status)
		}
		rulesCleared = true
	}

	// No person has read this exact text (Always allow, nothing to claim). The mandate rules and the
	// hard floors (first contact, price) apply on top of the agent's send setting, and can only
	// tighten it. Skipped when a Draft send was already released above, so one decision writes one
	// record.
	if (!loaded.approvalEventId && !rulesCleared) {
		const ruled = await decideSendByRules(db, {
			workspaceId,
			agentId: actorId,
			sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
			kind: 'agent_email',
			mode: 'always_allow',
			recipients: [...loaded.email.to, ...(loaded.email.cc ?? [])],
			facts: await emailAudienceFacts(db, workspaceId, [
				...loaded.email.to,
				...(loaded.email.cc ?? []),
			]),
			text: `${loaded.email.subject}\n${loaded.email.body}`,
			viaDraft: true,
			objectId,
			check: {
				objectId,
				contentHash: loaded.contentHash,
				authorActorId: loaded.authorActorId,
			},
		})
		if (ruled.decision !== 'send_now') {
			const f = fail(
				403,
				'FORBIDDEN',
				`Not sent. ${ruled.message}${
					// A Check then do hold names its own way out; the ask-a-person next step would only
					// mislead. Other holds ask a person, so the next step still applies.
					ruled.decision === 'needs_approval' && ruled.gate?.outcome !== 'check'
						? ' Save the exact text as an object, ask a person to approve it, then call this tool again with the same object_id.'
						: ''
				}`,
			)
			return c.json(f.body, f.status)
		}
		allowedHold = ruled.hold
	}
	// With no approval to claim, the draft itself is what is sent once: a draft that already went
	// is refused, and the idempotency key is the content, so a retry of an unclear failure cannot
	// deliver twice.
	const approvalEventId = loaded.approvalEventId
	if (!approvalEventId && (await hasDelivered(db, workspaceId, objectId))) {
		const f = fail(
			409,
			'CONFLICT',
			'This draft was already sent. Do not send it again. Create a new task for a new email.',
		)
		return c.json(f.body, f.status)
	}
	// A row allowed this draft with no person's yes (Do and tell, or Check then do whose check
	// passed): it waits for the undo window and the sweep sends it through the sender for
	// agent_email. Nothing is claimed or logged as sent yet, because nothing has gone.
	if (!approvalEventId && allowedHold) {
		const held = await holdAllowedSend(db, {
			workspaceId,
			agentId: actorId,
			kind: 'agent_email',
			hold: allowedHold,
			objectType: loaded.objectType,
			sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
			integrationId,
		})
		return c.json(
			{
				held: true,
				message: heldSendMessage(held.windowSeconds, held.holdUntilDigest),
				release_at: held.releaseAt.toISOString(),
			},
			200,
		)
	}
	// Released on Full with no approval: log it on the draft.
	if (!approvalEventId) {
		await recordAutoSent(db, {
			workspaceId,
			agentId: actorId,
			object: { id: objectId, type: loaded.objectType },
			kind: 'agent_email',
			contentHash: loaded.contentHash,
		})
	}
	const mode = approvalEventId ? ('approved_draft' as const) : ('direct' as const)
	const idempotencyKey = approvalEventId
		? `maskin-email-${objectId}-${approvalEventId}`
		: `maskin-email-${objectId}-direct-${loaded.contentHash}`

	// 4. One send per approval: claim it before calling Resend, so two calls cannot both send.
	const approval: ResendApprovalRef | null = approvalEventId
		? { workspaceId, integrationId, actorId, approvalEventId }
		: null
	if (approval && !(await claimResendApproval(db, approval))) {
		const state = await resendApprovalState(db, approval)
		const f = fail(
			409,
			'CONFLICT',
			state === 'sent'
				? 'This approval was already used to send an email. Do not send it again.'
				: 'This approval is being used by another call right now. Do not send it again; wait and check the draft.',
		)
		return c.json(f.body, f.status)
	}

	// 5. A live key, then send. The idempotency key is the approval, so a retry of an unclear
	// failure cannot deliver twice.
	let apiKey: string
	try {
		apiKey = await new TokenManager().getValidToken(db, integrationId, getProvider('resend'))
	} catch (err) {
		if (approval) await releaseResendApproval(db, approval)
		if (err instanceof IntegrationAuthRevokedError) {
			const f = fail(
				409,
				'CONFLICT',
				'Resend cannot be used right now. A person needs to reconnect Resend in Settings → Integrations.',
			)
			return c.json(f.body, f.status)
		}
		throw err
	}

	try {
		const sent = await sendResendEmail(apiKey, { from, ...loaded.email }, idempotencyKey)
		void trackSendExecuted({
			workspaceId,
			actorId,
			kind: 'email',
			approved: Boolean(approvalEventId),
		})
		try {
			await recordEvent(db, {
				workspaceId,
				actorId,
				action: 'updated',
				entityType: 'integration',
				entityId: integrationId,
				data: {
					provider: 'resend',
					resend_action: 'sent',
					email_id: sent.emailId,
					from,
					content_hash: loaded.contentHash,
					to: loaded.email.to.join(', ').slice(0, 300),
					recipients: loaded.email.to.length + loaded.email.cc.length,
					...(loaded.email.attachments.length
						? { attachments: loaded.email.attachments.length }
						: {}),
					...(approvalEventId ? { approval_event_id: approvalEventId } : {}),
					mode,
					object_id: objectId,
				},
			})
			// The draft's own log says it went, so its card can turn into a receipt.
			await recordEvent(db, {
				workspaceId,
				actorId,
				action: DELIVERED_ACTION,
				entityType: loaded.objectType,
				entityId: objectId,
				data: {
					provider: 'resend',
					content_hash: loaded.contentHash,
					message_id: sent.emailId,
					from,
				},
			})
			// The send ends the task it carried out, so nothing still says "to do" for it.
			await recordSendOutcome(db, {
				workspaceId,
				actorId,
				target: { id: objectId, type: loaded.objectType },
				provider: 'resend',
				skipDeliveredEvent: true,
			})
		} catch (bookkeepingErr) {
			// The email is gone. Bookkeeping must not turn that into an error the caller retries.
			logger.error('Resend email sent but the record of it failed', {
				workspaceId,
				emailId: sent.emailId,
				error: bookkeepingErr instanceof Error ? bookkeepingErr.message : String(bookkeepingErr),
			})
		}
		return c.json({ email_id: sent.emailId, from, mode }, 200)
	} catch (err) {
		if (!(err instanceof ResendSendError)) {
			if (approval) await releaseResendApproval(db, approval)
			throw err
		}
		logger.warn('Resend send failed', {
			workspaceId,
			code: err.code,
			providerStatus: err.providerStatus,
		})
		// Whatever failed, nothing is confirmed sent and a retry carries the same idempotency
		// key, so the approval goes back in the pool.
		if (approval) await releaseResendApproval(db, approval)
		const f = sendFailureFor(err)
		return c.json(f.body, f.status)
	}
})

export default app
