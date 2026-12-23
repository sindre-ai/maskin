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
import {
	GmailSendError,
	type OutgoingEmail,
	parseRecipients,
	sendEmail,
} from '../../integrations/providers/gmail/send'
import { getProvider } from '../../integrations/registry'
import { logger } from '../../logger'
import { DELIVERED_ACTION } from '../../object-delivery'
import { buildObjectPreview } from '../../object-preview'
import { recordSendOutcome } from '../../send-closure'
import { recordAutoSent } from '../../send-gate'
import type { HeldSendSender, SendResult } from '../release'

/**
 * The email sender: releases a held Gmail send when its undo window ends.
 *
 * The text, recipients and files come from the draft object, never from the hold, and the content
 * hash must still match the one the gate allowed: an edit during the window sends nothing and the
 * row goes back to Ask (release.ts checks the hash once more before calling this). Only Gmail is
 * sent this way; Resend has its own sender under the agent_email kind.
 */
export function gmailSender(storage: StorageProvider | undefined): HeldSendSender {
	return async (db, held): Promise<SendResult> => {
		const [object] = await db
			.select()
			.from(objects)
			.where(and(eq(objects.id, held.objectId), eq(objects.workspaceId, held.workspaceId)))
			.limit(1)
		if (!object) return { outcome: 'refused', reason: 'The draft is gone.' }
		const preview = buildObjectPreview(object)
		if (!preview || preview.kind !== 'email') {
			return { outcome: 'refused', reason: 'The draft is no longer an email.' }
		}
		if (preview.content_hash !== held.contentHash) {
			return { outcome: 'refused', reason: 'The draft changed during the window.' }
		}
		if (!held.integrationId) {
			return { outcome: 'refused', reason: 'The Gmail connection is gone.' }
		}
		const metadata = (object.metadata ?? {}) as Record<string, unknown>
		const raw = (key: string) =>
			typeof metadata[key] === 'string' ? (metadata[key] as string) : ''
		let email: OutgoingEmail
		try {
			email = {
				to: parseRecipients(raw('to'), 'to'),
				cc: raw('cc') ? parseRecipients(raw('cc'), 'cc') : [],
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

		let accessToken: string
		try {
			accessToken = await new TokenManager().getValidToken(
				db,
				held.integrationId,
				getProvider('gmail'),
			)
		} catch (err) {
			if (err instanceof IntegrationAuthRevokedError) {
				return {
					outcome: 'refused',
					reason: 'Gmail cannot be used right now. A person needs to reconnect it.',
				}
			}
			logger.error('Held Gmail send could not read a token', {
				heldSendId: held.id,
				error: err instanceof Error ? err.message : String(err),
			})
			return { outcome: 'refused', reason: 'The Gmail token could not be read.' }
		}

		let sent: { messageId: string; threadId: string | null }
		try {
			sent = await sendEmail(accessToken, email)
		} catch (err) {
			if (err instanceof GmailSendError && err.code === 'UNKNOWN_OUTCOME') {
				return { outcome: 'unknown', reason: err.message }
			}
			if (err instanceof GmailSendError) return { outcome: 'refused', reason: err.message }
			throw err
		}

		// The email is gone. Bookkeeping must not turn that into a retry.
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
					provider: 'gmail',
					gmail_action: 'sent',
					mode: 'held',
					held_send_id: held.id,
					message_id: sent.messageId,
					thread_id: sent.threadId,
					content_hash: held.contentHash,
				},
			})
			await recordEvent(db, {
				workspaceId: held.workspaceId,
				actorId: held.agentId,
				action: DELIVERED_ACTION,
				entityType: object.type,
				entityId: object.id,
				data: {
					provider: 'gmail',
					content_hash: held.contentHash,
					message_id: sent.messageId,
					thread_id: sent.threadId,
					mode: 'held',
					held_send_id: held.id,
				},
			})
			await recordSendOutcome(db, {
				workspaceId: held.workspaceId,
				actorId: held.agentId,
				target: { id: object.id, type: object.type },
				provider: 'gmail',
				skipDeliveredEvent: true,
			})
		} catch (err) {
			logger.error('Held Gmail email sent but the record of it failed', {
				heldSendId: held.id,
				error: err instanceof Error ? err.message : String(err),
			})
		}
		return { outcome: 'sent' }
	}
}
