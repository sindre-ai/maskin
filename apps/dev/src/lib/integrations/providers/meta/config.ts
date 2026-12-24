import type { ProviderConfig } from '../../types'

/**
 * Meta (Instagram, Facebook Pages, Messenger and WhatsApp) through one Meta app we own, on our own
 * accounts. Tile hidden behind the meta-integration tester flag (routes/integrations.ts).
 *
 * auth.type 'manual' only so the generic OAuth connect never runs: the connect form is
 * routes/integrations-meta.ts, mounted before the generic routes. A person pastes the app id and
 * secret and two system user tokens (see credentials.ts). Nothing is redirected, nothing renews.
 *
 * Customer messages and comments arrive on the dedicated route /api/webhooks/meta/:token
 * (routes/webhooks-meta.ts), not the generic webhook handler: Meta needs a GET handshake and the
 * app secret of this one connection. No `webhook` field here for the same reason as Skjald.
 *
 * MCP is Maskin-hosted (routes/integrations-meta-mcp.ts). The tokens never reach a session.
 */
export const config: ProviderConfig = {
	name: 'meta',
	displayName: 'Meta',
	description:
		'Instagram, Facebook Page, Messenger and WhatsApp on our own Meta app: customer messages and comments come in as events',

	auth: { type: 'manual' },

	events: {
		definitions: [
			{ entityType: 'meta.message', actions: ['received'], label: 'Meta message' },
			{ entityType: 'meta.comment', actions: ['received'], label: 'Meta comment' },
		],
	},

	// The approval form for a change to who has access to our Pages and business account. The text
	// says the change in plain words and the fields name it exactly; an owner or admin approves
	// both, and the tool compares its own arguments with these fields (access-change.ts). The
	// same form serves every access-change tool, so no one sendTool is named.
	deliverables: [
		// A reply to a customer's direct message on Messenger, Instagram or WhatsApp. The text is the
		// body. The channel, the account that sends (the Facebook Page id for Messenger and for
		// Instagram too, since Instagram DMs go through the Page, or the WhatsApp phone number id)
		// and who it goes to are on the card, so the approval covers them. A WhatsApp
		// reply outside the 24-hour window is a template: template_name, its language and the
		// variables (separated by |) are details of the card too.
		{
			kind: 'meta_dm',
			label: 'Meta message',
			bodyMaxLength: 2_000,
			fields: [
				{ key: 'channel', label: 'Channel', type: 'text', required: true },
				{ key: 'recipient', label: 'To', type: 'text', required: true },
				{ key: 'account_id', label: 'Sent from', type: 'text', required: true },
				{ key: 'template_name', label: 'Template', type: 'text' },
				{ key: 'template_language', label: 'Template language', type: 'text' },
				{ key: 'template_variables', label: 'Template variables', type: 'text' },
			],
		},
		// A public reply to a comment on a Facebook Page post or an Instagram post.
		{
			kind: 'meta_comment_reply',
			label: 'Meta comment reply',
			bodyMaxLength: 2_000,
			fields: [
				{ key: 'channel', label: 'Channel', type: 'text', required: true },
				{ key: 'comment_id', label: 'Replying to comment', type: 'text', required: true },
				{ key: 'comment_text', label: 'Their comment', type: 'text', slot: 'context' },
			],
		},
		{
			kind: 'meta_access_change',
			label: 'Meta access change',
			bodyMaxLength: 2_000,
			fields: [
				{ key: 'action', label: 'Change', type: 'text', required: true },
				{ key: 'target', label: 'Who or what', type: 'text', required: true },
				{ key: 'role', label: 'Role', type: 'text' },
				{ key: 'asset', label: 'Page or asset', type: 'text' },
			],
		},
	],

	mcp: {
		envKey: 'META_TOKEN',
		autoInject: false,
		server: {
			type: 'http',
			url: '${MASKIN_API_URL}/api/integrations/meta/mcp',
			headers: {
				Authorization: 'Bearer ${MASKIN_API_KEY}',
				'X-Workspace-Id': '${MASKIN_WORKSPACE_ID}',
			},
		},
	},
}
