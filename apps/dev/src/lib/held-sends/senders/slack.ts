import { actors, objects, workspaces } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { IntegrationAuthRevokedError } from '../../integrations/errors'
import { TokenManager } from '../../integrations/oauth/token-manager'
import {
	isSlackBotToken,
	resolveChannelId,
	slackPostMessage,
} from '../../integrations/providers/slack/mcp-server'
import { SLACK_MESSAGE_KIND, recordSlackPost } from '../../integrations/providers/slack/send-object'
import { getProvider } from '../../integrations/registry'
import { logger } from '../../logger'
import { buildObjectPreview } from '../../object-preview'
import type { HeldSendSender, SendResult } from '../release'

/**
 * The slack_message sender: releases a held Slack post when its undo window ends.
 *
 * The draft carries the text and the Channel line, and the hold carries the thread target the call
 * named, so the sender rebuilds the same call the tool would have made: same channel, same thread,
 * same agent subscript, same Maskin avatar. Only the post itself is held; a Slack edit passes the
 * message it replaces in the tool call, and an edit's target is the edit itself, so edits are not
 * held (see applySlackRules).
 */
export const slackSender: HeldSendSender = async (db, held): Promise<SendResult> => {
	if (!held.integrationId) return { outcome: 'refused', reason: 'The Slack connection is gone.' }
	const [object] = await db
		.select()
		.from(objects)
		.where(and(eq(objects.id, held.objectId), eq(objects.workspaceId, held.workspaceId)))
		.limit(1)
	if (!object) return { outcome: 'refused', reason: 'The draft is gone.' }
	const preview = buildObjectPreview(object)
	if (!preview || preview.kind !== SLACK_MESSAGE_KIND) {
		return { outcome: 'refused', reason: 'The draft is no longer a Slack message.' }
	}
	if (preview.content_hash !== held.contentHash) {
		return { outcome: 'refused', reason: 'The draft changed during the window.' }
	}
	const channelRef = preview.details.find((d) => d.label === 'Channel')?.value.trim()
	if (!channelRef) return { outcome: 'refused', reason: 'The draft has no channel.' }

	let botToken: string
	try {
		botToken = await new TokenManager().getValidToken(db, held.integrationId, getProvider('slack'))
	} catch (err) {
		if (err instanceof IntegrationAuthRevokedError) {
			return {
				outcome: 'refused',
				reason: 'Slack cannot be used right now. A person needs to reconnect it.',
			}
		}
		logger.error('Held Slack send could not read a token', {
			heldSendId: held.id,
			error: err instanceof Error ? err.message : String(err),
		})
		return { outcome: 'refused', reason: 'The Slack token could not be read.' }
	}
	if (!isSlackBotToken(botToken)) {
		return { outcome: 'refused', reason: 'The Slack token is not a bot token.' }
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
			outcome: 'refused',
			reason: err instanceof Error ? err.message : 'The channel could not be resolved.',
		}
	}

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
		object: { id: object.id, type: object.type, status: object.status },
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
