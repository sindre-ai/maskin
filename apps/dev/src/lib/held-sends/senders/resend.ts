import { objects } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { and, eq } from 'drizzle-orm'
import {
	EmailAttachmentError,
	loadEmailAttachments,
	readAttachmentIds,
} from '../../email-attachments'
import { recordEvent } from '../../events/record-event'
import { IntegrationAuthRevokedError } from '../../integrations/errors'
import { TokenManager } from '../../integrations/oauth/token-manager'
import { GmailSendError, parseRecipients } from '../../integrations/providers/gmail/send'
import { readAgentMailbox } from '../../integrations/providers/resend/mailbox'
import { ResendSendError, sendResendEmail } from '../../integrations/providers/resend/send'
import { getProvider } from '../../integrations/registry'
import { logger } from '../../logger'
import { DELIVERED_ACTION } from '../../object-delivery'
import { buildObjectPreview } from '../../object-preview'
import { recordSendOutcome } from '../../send-closure'
import { recordAutoSent } from '../../send-gate'
import type { HeldSendSender, SendResult } from '../release'

/**
 * The agent_email sender: releases a held email from the agent's own Resend mailbox when its undo
 * window ends. The sender is the mailbox recorded on the agent, never named by the call, so a held
 * send goes out as the same agent that drafted it and cannot send as anyone else.
 */
export function resendSender(storage: StorageProvider | undefined): HeldSendSender {
	return async (db, held): Promise<SendResult> => {
		const [object] = await db
			.select()
			.from(objects)
			.where(and(eq(objects.id, held.objectId), eq(objects.workspaceId, held.workspaceId)))
			.limit(1)
		if (!object) return { outcome: 'refused', reason: 'The draft is gone.' }
		const preview = buildObjectPreview(object)
		// A Resend draft is an email draft (metadata.kind email); agent_email is only the rules kind,
		// because what may be sent from an agent's own address is decided apart from Gmail.
		if (!preview || preview.kind !== 'email') {
			return { outcome: 'refused', reason: 'The draft is no longer an email.' }
		}
		if (preview.content_hash !== held.contentHash) {
			return { outcome: 'refused', reason: 'The draft changed during the window.' }
		}
		if (!held.integrationId) {
			return { outcome: 'refused', reason: 'The Resend connection is gone.' }
		}
		const from = await readAgentMailbox(db, held.agentId)
		if (!from) {
			return { outcome: 'refused', reason: 'No mailbox is recorded for the agent.' }
		}
		const metadata = (object.metadata ?? {}) as Record<string, unknown>
		const raw = (key: string) =>
			typeof metadata[key] === 'string' ? (metadata[key] as string) : ''
		let email: {
			to: string[]
			cc: string[]
			subject: string
			body: string
			attachments?: Awaited<ReturnType<typeof loadEmailAttachments>>
		}
		try {
			email = {
				to: parseRecipients(raw('to'), 'to').map((r) => r.address),
				cc: raw('cc') ? parseRecipients(raw('cc'), 'cc').map((r) => r.address) : [],
				subject: preview.subject ?? '',
				body: preview.body,
			}
		} catch (err) {
			if (err instanceof GmailSendError) return { outcome: 'refused', reason: err.message }
			throw err
		}
		const attachmentIds = readAttachmentIds(object.metadata)
		if (attachmentIds.length > 0) {
			if (!storage) return { outcome: 'refused', reason: 'The files are not readable right now.' }
			try {
				email.attachments = await loadEmailAttachments(
					{ db, storage },
					{
						workspaceId: held.workspaceId,
						ids: attachmentIds,
						approvedAt: null,
						unapproved: true,
					},
				)
			} catch (err) {
				if (err instanceof EmailAttachmentError) {
					return { outcome: 'refused', reason: err.message }
				}
				throw err
			}
		}

		let apiKey: string
		try {
			apiKey = await new TokenManager().getValidToken(db, held.integrationId, getProvider('resend'))
		} catch (err) {
			if (err instanceof IntegrationAuthRevokedError) {
				return {
					outcome: 'refused',
					reason: 'Resend cannot be used right now. A person needs to reconnect it.',
				}
			}
			logger.error('Held Resend send could not read a key', {
				heldSendId: held.id,
				error: err instanceof Error ? err.message : String(err),
			})
			return { outcome: 'refused', reason: 'The Resend key could not be read.' }
		}

		const idempotencyKey = `maskin-email-${object.id}-held-${held.contentHash}`
		let sent: { emailId: string }
		try {
			sent = await sendResendEmail(apiKey, { from, ...email }, idempotencyKey)
		} catch (err) {
			if (err instanceof ResendSendError) {
				// An unclear outcome is never retried by the sweep: sending twice is worse than asking.
				return { outcome: 'unknown', reason: err.message }
			}
			throw err
		}

		try {
			await recordAutoSent(db, {
				workspaceId: held.workspaceId,
				agentId: held.agentId,
				object: { id: object.id, type: object.type },
				kind: held.kind,
				contentHash: held.contentHash,
			})
			await recordEvent(db, {
				workspaceId: held.workspaceId,
				actorId: held.agentId,
				action: 'updated',
				entityType: 'integration',
				entityId: held.integrationId,
				data: {
					provider: 'resend',
					resend_action: 'sent',
					email_id: sent.emailId,
					from,
					content_hash: held.contentHash,
					mode: 'held',
					held_send_id: held.id,
					object_id: object.id,
				},
			})
			await recordEvent(db, {
				workspaceId: held.workspaceId,
				actorId: held.agentId,
				action: DELIVERED_ACTION,
				entityType: object.type,
				entityId: object.id,
				data: {
					provider: 'resend',
					content_hash: held.contentHash,
					message_id: sent.emailId,
					from,
					mode: 'held',
					held_send_id: held.id,
				},
			})
			await recordSendOutcome(db, {
				workspaceId: held.workspaceId,
				actorId: held.agentId,
				target: { id: object.id, type: object.type },
				provider: 'resend',
				skipDeliveredEvent: true,
			})
		} catch (err) {
			logger.error('Held Resend email sent but the record of it failed', {
				heldSendId: held.id,
				error: err instanceof Error ? err.message : String(err),
			})
		}
		return { outcome: 'sent' }
	}
}
