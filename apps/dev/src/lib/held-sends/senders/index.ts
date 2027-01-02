import type { Database } from '@maskin/db'
import type { StorageProvider } from '@maskin/storage'
import { TOOL_CALL_KIND } from '../hold'
import { type HeldSendTarget, registerHeldSendSender } from '../release'
import { toolCallSender } from '../tool-call'
import { gmailSender } from './gmail'
import { linkedInSenders } from './linkedin'
import { resendSender } from './resend'
import { slackEditSender, slackSender } from './slack'

/**
 * Every sender the undo window can release through, registered once at startup.
 *
 * A kind with no sender goes back to Ask when its window ends (release.ts), so this list is the
 * difference between "held and sent" and "held and asking". Each entry pairs the real sender with
 * the integration and tool it goes through, so the release can re-check the agent's level for the
 * right tool instead of guessing.
 */

const singleIntegrationTarget =
	(tool: string): HeldSendTarget =>
	async (_db: Database, held) =>
		held.integrationId ? { integrationId: held.integrationId, tool } : null

const linkedInToolFor: Record<string, string> = {
	linkedin_message: 'send_message',
	linkedin_inmail: 'send_message',
	linkedin_connection_request: 'send_connection_request',
	linkedin_post: 'publish_post',
	linkedin_comment: 'comment_on_post',
	linkedin_comment_reply: 'reply_to_comment',
	linkedin_post_edit: 'edit_post',
}

export function registerHeldSendSenders(deps: { storage?: StorageProvider } = {}): void {
	// A delayed tool call names its own tool, and its level is re-checked in recheckToolCall, not by
	// the send gate, so it has a sender and no target.
	registerHeldSendSender(TOOL_CALL_KIND, toolCallSender)
	registerHeldSendSender(
		'email',
		gmailSender(deps.storage),
		singleIntegrationTarget('gmail_send_email'),
	)
	registerHeldSendSender(
		'agent_email',
		resendSender(deps.storage),
		singleIntegrationTarget('resend_send_email'),
	)
	registerHeldSendSender(
		'slack_message',
		slackSender,
		singleIntegrationTarget('slack_send_message'),
	)
	registerHeldSendSender(
		'slack_edit',
		slackEditSender,
		singleIntegrationTarget('slack_update_message'),
	)
	for (const [kind, sender] of linkedInSenders(deps.storage)) {
		registerHeldSendSender(kind, sender, (db, held) => {
			const tool = linkedInToolFor[kind] ?? 'send_message'
			return singleIntegrationTarget(tool)(db, held)
		})
	}
}
