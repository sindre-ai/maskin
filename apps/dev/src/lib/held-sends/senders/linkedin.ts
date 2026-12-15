import { getLinkedInMcpInstancesForIntegration, instanceSlug } from '@maskin/mcp/linkedin'
import type { StorageProvider } from '@maskin/storage'
import { isLinkedInIntegrationError } from '../../integrations/providers/linkedin-unipile/errors'
import type { LinkedInOperationContext } from '../../integrations/providers/linkedin-unipile/operations'
import {
	commentOnApprovedLinkedInPost,
	editApprovedLinkedInPost,
	publishApprovedLinkedInPost,
	replyToApprovedLinkedInComment,
	sendApprovedLinkedInConnectionRequest,
	sendApprovedLinkedInObject,
} from '../../integrations/providers/linkedin-unipile/send-object'
import { logger } from '../../logger'
import type { HeldSendRow } from '../hold'
import type { HeldSendSender, SendResult } from '../release'

/**
 * The LinkedIn senders: release a held LinkedIn send when its undo window ends.
 *
 * Each kind reuses the same approved-object function the tool calls, with `requireApproval: false`:
 * the text, recipient, post id and files all come from the draft, and the content hash is checked
 * again above. The identity is the one recorded at hold time (a company page or the personal
 * profile), so a held send never goes out as a different page than the agent called from.
 */
function linkedInContext(
	db: LinkedInOperationContext['db'],
	held: HeldSendRow,
	storage: StorageProvider | undefined,
): LinkedInOperationContext {
	const instances = held.integrationId
		? getLinkedInMcpInstancesForIntegration(held.integrationId)
		: []
	const identity = held.identitySlug
		? instances.find((cfg) => instanceSlug(cfg) === held.identitySlug)
		: undefined
	return {
		db,
		actorId: held.agentId,
		workspaceId: held.workspaceId,
		identity,
		storage,
	}
}

function outcomeFor(err: unknown): SendResult {
	if (isLinkedInIntegrationError(err)) {
		return err.retryable
			? { outcome: 'unknown', reason: err.message }
			: { outcome: 'refused', reason: err.message }
	}
	return {
		outcome: 'unknown',
		reason: err instanceof Error ? err.message : 'The LinkedIn call did not answer clearly.',
	}
}

export function linkedInSenders(
	storage: StorageProvider | undefined,
): Array<[string, HeldSendSender]> {
	const sender =
		(run: (ctx: LinkedInOperationContext, objectId: string) => Promise<unknown>): HeldSendSender =>
		async (db, held) => {
			try {
				await run(linkedInContext(db, held, storage), held.objectId)
				return { outcome: 'sent' }
			} catch (err) {
				logger.warn('Held LinkedIn send could not be released', {
					heldSendId: held.id,
					kind: held.kind,
					error: err instanceof Error ? err.message : String(err),
				})
				return outcomeFor(err)
			}
		}

	return [
		[
			'linkedin_message',
			sender((ctx, objectId) =>
				sendApprovedLinkedInObject(ctx, { object_id: objectId, requireApproval: false }),
			),
		],
		[
			'linkedin_connection_request',
			sender((ctx, objectId) =>
				sendApprovedLinkedInConnectionRequest(ctx, {
					object_id: objectId,
					requireApproval: false,
				}),
			),
		],
		[
			'linkedin_post',
			sender((ctx, objectId) =>
				publishApprovedLinkedInPost(ctx, { object_id: objectId, requireApproval: false }),
			),
		],
		[
			'linkedin_comment',
			sender((ctx, objectId) =>
				commentOnApprovedLinkedInPost(ctx, { object_id: objectId, requireApproval: false }),
			),
		],
		[
			'linkedin_comment_reply',
			sender((ctx, objectId) =>
				replyToApprovedLinkedInComment(ctx, { object_id: objectId, requireApproval: false }),
			),
		],
		[
			'linkedin_post_edit',
			sender((ctx, objectId) =>
				editApprovedLinkedInPost(ctx, { object_id: objectId, requireApproval: false }),
			),
		],
		// InMails are retired: send-object refuses one on every path. A held InMail goes back to Ask
		// rather than being sent, so a person sees why it could not go.
		[
			'linkedin_inmail',
			async (): Promise<SendResult> => ({
				outcome: 'refused',
				reason: 'LinkedIn InMails are retired and can no longer be sent.',
			}),
		],
	]
}
