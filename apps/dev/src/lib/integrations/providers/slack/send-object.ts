import type { Database } from '@maskin/db'
import { objects } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { findCurrentApproval, withDeliveryState } from '../../../object-delivery'
import { buildObjectPreview } from '../../../object-preview'
import { type SendClosure, recordSendOutcome } from '../../../send-closure'
import { recordAutoSent } from '../../../send-gate'

export const SLACK_MESSAGE_KIND = 'slack_message'
/**
 * The held-send kind for a Slack *edit*, kept apart from the post kind so the undo window can wait
 * and the release can replay it. An edit is not a draft kind: the object is still a slack_message
 * draft, and the mandate rules key on slack_message. Only the send the window holds is an edit, and
 * it needs its own sender (chat.update) and its own level check (slack_update_message).
 */
export const SLACK_EDIT_KIND = 'slack_edit'

/** Thrown for a refusal the agent can act on. The message is shown to the agent as written. */
export class SlackSendRefusal extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'SlackSendRefusal'
	}
}

/**
 * The draft behind a send, once it is known to be a complete `slack_message` that has not gone
 * yet. For an agent on Draft (`requireApproval`, the default) a person must also have
 * approved it. Same checks as the LinkedIn and Gmail send paths:
 *  - the text and channel come from the object, never from the caller, so what goes out is
 *    what the person saw,
 *  - an edit to the text or the channel changes the content hash and withdraws the approval,
 *  - a draft that has been sent is refused: one approval, one send.
 * An agent on Full may pass a draft too (to have the send recorded on it); then no
 * approval is needed and the other checks still hold.
 */
export async function loadApprovedSlackMessage(
	db: Database,
	params: {
		workspaceId: string
		/** The agent sending: the `auto_sent` record names it. */
		actorId: string
		objectId: string
		requireApproval?: boolean
		/**
		 * Asked when the draft has no person's approval on it, before any release is logged. It throws
		 * to stop the send (the mandate rules and hard floors hold it), and returns true only when a
		 * Check then do row's passing result released it on Draft. On Full it returns true unless a
		 * row or floor holds the send.
		 */
		beforeAutoRelease?: (draft: {
			objectId: string
			text: string
			contentHash: string
			authorActorId: string | null
			/** The draft's Channel line, so the rules can read the channel's audience. */
			channel: string
		}) => Promise<boolean>
	},
) {
	const [object] = await db
		.select()
		.from(objects)
		.where(and(eq(objects.id, params.objectId), eq(objects.workspaceId, params.workspaceId)))
		.limit(1)
	if (!object) {
		throw new SlackSendRefusal('That object does not exist here. Nothing was posted.')
	}

	const preview = buildObjectPreview(object)
	if (preview?.kind !== SLACK_MESSAGE_KIND) {
		throw new SlackSendRefusal(
			'That object is not a Slack message draft (metadata.kind slack_message). Nothing was posted.',
		)
	}
	if (preview.missing.length > 0) {
		throw new SlackSendRefusal(
			`The draft is not complete. Missing: ${preview.missing.join(', ')}. Nothing was posted.`,
		)
	}

	const state = (await withDeliveryState(db, params.workspaceId, object.id, preview)).delivery
		?.state
	if (state === 'sent') {
		throw new SlackSendRefusal('This text has already been posted. Do not post it again.')
	}
	const approval = await findCurrentApproval(
		db,
		params.workspaceId,
		object.id,
		preview.content_hash,
	)

	const channel = preview.details.find((d) => d.label === 'Channel')?.value.trim()
	if (!channel) {
		throw new SlackSendRefusal('The draft has no channel. Nothing was posted.')
	}
	// No person's yes: the rules answer first. On Draft a Check then do row is the owner's standing
	// approval, so a passing result releases it without a person; the callback returns true then. On
	// Full it lets the send through, and a row or floor that holds it throws.
	if (!approval) {
		const released = await params.beforeAutoRelease?.({
			objectId: object.id,
			text: preview.body,
			contentHash: preview.content_hash,
			authorActorId: object.createdBy,
			channel,
		})
		if (params.requireApproval !== false && !released) {
			throw new SlackSendRefusal(
				'No person has approved this text. Nothing was posted. Ask them to approve it from the card, or to say yes in the chat (an edit needs approving again), then call this again.',
			)
		}
		await recordAutoSent(db, {
			workspaceId: params.workspaceId,
			agentId: params.actorId,
			object,
			kind: SLACK_MESSAGE_KIND,
			contentHash: preview.content_hash,
		})
	}
	return { object, preview, approval, channel }
}

/** Writes the receipt for a post that went out. Never throws: the message is already gone. */
export function recordSlackPost(
	db: Database,
	params: {
		workspaceId: string
		actorId: string
		object: { id: string; type: string; status: string }
		contentHash: string
		channel: string
		ts?: string
	},
): Promise<SendClosure> {
	return recordSendOutcome(db, {
		workspaceId: params.workspaceId,
		actorId: params.actorId,
		target: params.object,
		provider: 'slack',
		data: { content_hash: params.contentHash, channel: params.channel, ts: params.ts },
	})
}
