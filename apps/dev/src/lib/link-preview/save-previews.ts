import type { Database } from '@maskin/db'
import { messages } from '@maskin/db/schema'
import type { MessageLinkPreview } from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { recordEvent } from '../events/record-event'
import { createWindowLimiter } from '../fixed-window-limiter'
import { logger } from '../logger'
import { previewAddresses } from './addresses'
import { buildPreview, noPreview } from './build-preview'

/**
 * Pages read per sender: 30 addresses in 10 minutes. Over it, the address is saved as 'none' and
 * the page is not contacted, so one sender cannot make the server crawl.
 */
export const linkPreviewLimiter = createWindowLimiter({ limit: 30, windowMs: 10 * 60_000 })

export interface SavePreviewsArgs {
	workspaceId: string
	conversationId: string
	messageId: number
	actorId: string
	content: string
}

export interface SavePreviewsDeps {
	build?: (address: string) => Promise<MessageLinkPreview>
}

/**
 * Reads the pages a saved message names on lines of their own, once, and saves what it found on the
 * message as metadata.link_previews, then logs message_updated so every reader's chat refreshes the
 * message. Run it after the message is saved and do not wait for it: it never throws and never
 * touches the message itself, so a page that cannot be read costs nothing but its preview.
 */
export async function saveLinkPreviews(
	db: Database,
	storage: StorageProvider,
	args: SavePreviewsArgs,
	deps: SavePreviewsDeps = {},
): Promise<void> {
	try {
		const addresses = previewAddresses(args.content)
		if (addresses.length === 0) return
		const build = deps.build ?? ((address: string) => buildPreview(storage, address))
		const entries = await Promise.all(
			addresses.map((address) =>
				linkPreviewLimiter.hit(args.actorId).allowed ? build(address) : noPreview(address),
			),
		)
		const [saved] = await db
			.update(messages)
			.set({
				metadata: sql`COALESCE(${messages.metadata}, '{}'::jsonb) || ${JSON.stringify({ link_previews: entries })}::jsonb`,
			})
			.where(
				and(
					eq(messages.id, args.messageId),
					eq(messages.conversationId, args.conversationId),
					isNull(messages.deletedAt),
				),
			)
			.returning({ id: messages.id })
		if (!saved) return
		await recordEvent(db, {
			workspaceId: args.workspaceId,
			actorId: args.actorId,
			action: 'message_updated',
			entityType: 'conversation',
			entityId: args.conversationId,
			// Ids only: never the address or what the page said.
			data: { message_id: args.messageId, link_previews: entries.length },
		})
	} catch (err) {
		logger.warn('Saving link previews failed', {
			conversationId: args.conversationId,
			messageId: args.messageId,
			error: String(err),
		})
	}
}
