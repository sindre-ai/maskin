import type { Database } from '@maskin/db'
import { integrations, objects } from '@maskin/db/schema'
import { getLinkedInMcpInstancesForIntegration } from '@maskin/mcp/linkedin'
import type { StorageProvider } from '@maskin/storage'
import { and, eq, sql } from 'drizzle-orm'
import { postComment } from '../../comments'
import { isLinkedInIntegrationError } from '../../integrations/providers/linkedin-unipile/errors'
import { selfHealLinkedInMcpCredential } from '../../integrations/providers/linkedin-unipile/mcp-registry-self-heal'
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
import { applyObjectUpdate } from '../../object-update'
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
async function linkedInContext(
	db: LinkedInOperationContext['db'],
	held: HeldSendRow,
	storage: StorageProvider | undefined,
): Promise<LinkedInOperationContext | null> {
	let instances = held.integrationId
		? getLinkedInMcpInstancesForIntegration(held.integrationId)
		: []
	// After a restart the in-process identity registry can be empty until an MCP request rebuilds
	// it. Restore it before deciding, so a company page is never swapped for the personal profile.
	if (held.integrationId && instances.length === 0) {
		const [row] = await db
			.select({
				id: integrations.id,
				workspaceId: integrations.workspaceId,
				actorId: integrations.actorId,
				createdBy: integrations.createdBy,
				externalId: integrations.externalId,
				status: integrations.status,
			})
			.from(integrations)
			.where(eq(integrations.id, held.integrationId))
			.limit(1)
		if (row) {
			await selfHealLinkedInMcpCredential(row)
			instances = getLinkedInMcpInstancesForIntegration(held.integrationId)
		}
	}
	// Both hold writers record the identity's own slug (cfg.identitySlug: personal or a page's public
	// id), unique inside one integration, so that is what the recorded name is matched against.
	const identity = held.identitySlug
		? instances.find((cfg) => cfg.identitySlug === held.identitySlug)
		: undefined
	// A named identity that cannot be found is a refusal, not a fall back to the personal profile:
	// sending a company page's draft as a person would attribute it to the wrong actor.
	if (held.identitySlug && !identity) return null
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

/**
 * A scheduled post released from its window is done, exactly as the publish-due-posts handler
 * marks a post it sent itself: the LinkedIn stamp that stops a second post, then published, then
 * live with the link, then the link comment. Only a scheduled social post is touched: a draft an
 * agent holds keeps whatever status its own flow gives it. Bookkeeping never fails the release,
 * since the post is already on LinkedIn; the held row stays released and the publisher will not
 * post this text again (it skips a text that has a held row in any state).
 */
async function markScheduledPostPublished(
	db: Database,
	held: HeldSendRow,
	published: unknown,
): Promise<void> {
	if (held.kind !== 'linkedin_post') return
	try {
		const [post] = await db
			.select({ metadata: objects.metadata })
			.from(objects)
			.where(and(eq(objects.id, held.objectId), eq(objects.workspaceId, held.workspaceId)))
			.limit(1)
		const meta = (post?.metadata ?? {}) as Record<string, unknown>
		if (meta.flow !== 'social_post') return
		const postUrl =
			typeof (published as { post_url?: unknown } | null)?.post_url === 'string'
				? (published as { post_url: string }).post_url
				: null
		const now = new Date()
		const stamp = {
			ship_posted_at: now.toISOString(),
			...(postUrl ? { post_url: postUrl } : {}),
		}
		await db
			.update(objects)
			.set({
				updatedAt: now,
				metadata: sql`coalesce(${objects.metadata}, '{}'::jsonb) || ${JSON.stringify(stamp)}::jsonb`,
			})
			.where(and(eq(objects.id, held.objectId), eq(objects.workspaceId, held.workspaceId)))
		const update = (body: Record<string, unknown>) =>
			db.transaction((tx) =>
				applyObjectUpdate(tx, { id: held.objectId, actorId: held.agentId, body }),
			)
		await update({
			status: 'published',
			metadata: { ...(postUrl ? { post_url: postUrl } : {}), live_at: now.toISOString() },
		})
		if (postUrl) await update({ status: 'live' })
		await postComment(db, {
			workspaceId: held.workspaceId,
			actorId: held.agentId,
			entityId: held.objectId,
			content: postUrl
				? `Posted to LinkedIn: ${postUrl}`
				: 'Posted to LinkedIn. No link came back.',
			attention: 1,
		})
	} catch (err) {
		logger.error('Released a LinkedIn post, but saving its status failed', {
			heldSendId: held.id,
			objectId: held.objectId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

export function linkedInSenders(
	storage: StorageProvider | undefined,
): Array<[string, HeldSendSender]> {
	const sender =
		(
			run: (ctx: LinkedInOperationContext, objectId: string) => Promise<unknown>,
			after?: (db: Database, held: HeldSendRow, result: unknown) => Promise<void>,
		): HeldSendSender =>
		async (db, held) => {
			try {
				const ctx = await linkedInContext(db, held, storage)
				if (!ctx) {
					return {
						outcome: 'refused',
						reason: 'The LinkedIn identity that drafted this send is not connected any more.',
					}
				}
				const result = await run(ctx, held.objectId)
				if (after) await after(db, held, result)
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
			sender(
				(ctx, objectId) =>
					publishApprovedLinkedInPost(ctx, { object_id: objectId, requireApproval: false }),
				markScheduledPostPublished,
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
