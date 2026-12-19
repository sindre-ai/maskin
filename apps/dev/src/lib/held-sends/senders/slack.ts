import type { Database } from '@maskin/db'
import { actors, objects, workspaces } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { IntegrationAuthRevokedError } from '../../integrations/errors'
import { TokenManager } from '../../integrations/oauth/token-manager'
import {
	type SlackPostContext,
	isSlackBotToken,
	resolveChannelId,
	slackPostMessage,
	slackUpdateMessage,
} from '../../integrations/providers/slack/mcp-server'
import { SlackOutcomeUnclearError } from '../../integrations/providers/slack/send-claim'
import { SLACK_MESSAGE_KIND, recordSlackPost } from '../../integrations/providers/slack/send-object'
import { getProvider } from '../../integrations/registry'
import { logger } from '../../logger'
import { buildObjectPreview } from '../../object-preview'
import type { HeldSendRow } from '../hold'
import type { HeldSendSender, SendResult } from '../release'

/**
 * The Slack senders: release a held Slack post (slack_message) or edit (slack_edit) when its undo
 * window ends.
 *
 * The draft carries the text and the Channel line, and the hold carries the destination the call
 * named: a reply's parent ts for a post, the message ts for an edit. The post rebuilds the call the
 * tool would have made (same channel, same thread, same agent subscript, same Maskin avatar); the
 * edit replays chat.update on the message the hold names and re-records the same receipt.
 */

interface SlackSend {
	object: { id: string; type: string; status: string }
	preview: NonNullable<ReturnType<typeof buildObjectPreview>>
	channel: string
	botToken: string
	ctx: SlackPostContext
}

type Loaded = { ok: true; send: SlackSend } | { ok: false; result: SendResult }

/** Everything both senders need: the draft (unchanged), the channel, and the token to call Slack. */
async function loadSlackSend(db: Database, held: HeldSendRow): Promise<Loaded> {
	if (!held.integrationId)
		return { ok: false, result: { outcome: 'refused', reason: 'The Slack connection is gone.' } }
	const [object] = await db
		.select()
		.from(objects)
		.where(and(eq(objects.id, held.objectId), eq(objects.workspaceId, held.workspaceId)))
		.limit(1)
	if (!object) return { ok: false, result: { outcome: 'refused', reason: 'The draft is gone.' } }
	const preview = buildObjectPreview(object)
	if (!preview || preview.kind !== SLACK_MESSAGE_KIND) {
		return {
			ok: false,
			result: { outcome: 'refused', reason: 'The draft is no longer a Slack message.' },
		}
	}
	if (preview.content_hash !== held.contentHash) {
		return {
			ok: false,
			result: { outcome: 'refused', reason: 'The draft changed during the window.' },
		}
	}
	const channelRef = preview.details.find((d) => d.label === 'Channel')?.value.trim()
	if (!channelRef) {
		return { ok: false, result: { outcome: 'refused', reason: 'The draft has no channel.' } }
	}

	let botToken: string
	try {
		botToken = await new TokenManager().getValidToken(db, held.integrationId, getProvider('slack'))
	} catch (err) {
		if (err instanceof IntegrationAuthRevokedError) {
			return {
				ok: false,
				result: {
					outcome: 'refused',
					reason: 'Slack cannot be used right now. A person needs to reconnect it.',
				},
			}
		}
		logger.error('Held Slack send could not read a token', {
			heldSendId: held.id,
			error: err instanceof Error ? err.message : String(err),
		})
		return {
			ok: false,
			result: { outcome: 'refused', reason: 'The Slack token could not be read.' },
		}
	}
	if (!isSlackBotToken(botToken)) {
		return {
			ok: false,
			result: { outcome: 'refused', reason: 'The Slack token is not a bot token.' },
		}
	}

	const [[agent], [workspace]] = await Promise.all([
		db.select({ name: actors.name }).from(actors).where(eq(actors.id, held.agentId)).limit(1),
		db
			.select({ name: workspaces.name })
			.from(workspaces)
			.where(eq(workspaces.id, held.workspaceId))
			.limit(1),
	])
	const agentLabel = agent?.name?.trim()
		? `${agent.name} · AI agent · in ${workspace?.name ?? 'the workspace'}`
		: ''

	const ctx = {
		botToken,
		integrationId: held.integrationId,
		agentLabel,
		iconUrl: process.env.MASKIN_MACHINE_ICON_URL?.trim() || undefined,
		workspaceId: held.workspaceId,
		actorId: held.agentId,
		sessionId: held.sessionId,
		db,
	}

	let channel: string
	try {
		channel = await resolveChannelId(ctx, channelRef)
	} catch (err) {
		return {
			ok: false,
			result: {
				outcome: 'refused',
				reason: err instanceof Error ? err.message : 'The channel could not be resolved.',
			},
		}
	}

	return {
		ok: true,
		send: {
			object: { id: object.id, type: object.type, status: object.status },
			preview,
			channel,
			botToken,
			ctx,
		},
	}
}

/** The slack_message sender: releases a held post, into its thread when the hold names one. */
export const slackSender: HeldSendSender = async (db, held): Promise<SendResult> => {
	const loaded = await loadSlackSend(db, held)
	if (!loaded.ok) return loaded.result
	const { object, preview, channel, ctx } = loaded.send

	let result: Awaited<ReturnType<typeof slackPostMessage>>
	try {
		result = await slackPostMessage(ctx, {
			channel,
			text: preview.body,
			// A reply keeps the thread it was held in; only the call named it, so it rides the hold.
			thread_ts: held.target ?? undefined,
		})
	} catch (err) {
		return {
			outcome: 'unknown',
			reason: err instanceof Error ? err.message : 'The Slack call did not answer clearly.',
		}
	}
	if (!result.ok) {
		return { outcome: 'refused', reason: `Slack refused the post: ${result.error ?? 'unknown'}` }
	}
	await recordSlackPost(db, {
		workspaceId: held.workspaceId,
		actorId: held.agentId,
		object,
		contentHash: held.contentHash,
		channel: result.channel ?? channel,
		ts: result.ts,
	})
	logger.info('Held Slack post released', {
		heldSendId: held.id,
		channel: result.channel ?? channel,
	})
	return { outcome: 'sent' }
}

/**
 * The slack_edit sender: releases a held edit by updating the message the call named (held.target).
 * The new text is the draft's, re-read and hash-checked, so what goes out is what the window showed.
 */
export const slackEditSender: HeldSendSender = async (db, held): Promise<SendResult> => {
	const loaded = await loadSlackSend(db, held)
	if (!loaded.ok) return loaded.result
	const { object, preview, channel, ctx } = loaded.send
	if (!held.target) {
		return { outcome: 'refused', reason: 'The hold has no message to edit.' }
	}

	let updated: { channel: string; ts: string }
	try {
		updated = await slackUpdateMessage(ctx, { channel, ts: held.target, text: preview.body })
	} catch (err) {
		// A timeout or an unreadable answer may have edited the message; never retry it.
		if (err instanceof SlackOutcomeUnclearError) {
			return { outcome: 'unknown', reason: err.message }
		}
		return {
			outcome: 'refused',
			reason: err instanceof Error ? err.message : 'Slack refused the edit.',
		}
	}
	await recordSlackPost(db, {
		workspaceId: held.workspaceId,
		actorId: held.agentId,
		object,
		contentHash: held.contentHash,
		channel: updated.channel,
		ts: updated.ts,
	})
	logger.info('Held Slack edit released', {
		heldSendId: held.id,
		channel: updated.channel,
		ts: updated.ts,
	})
	return { outcome: 'sent' }
}
