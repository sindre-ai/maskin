import type { DeliverableField, ProviderConfig } from '../../types'

const POST_FIELDS: DeliverableField[] = [
	{ key: 'account', label: 'Posting as', type: 'text' },
	{ key: 'scheduled_date', label: 'Scheduled', type: 'text' },
	// The pictures or video, as workspace file ids separated by commas. Shown on the card from
	// the files themselves, so it stays off the detail lines.
	{ key: 'attachment_file_ids', label: 'Images or video', type: 'text', slot: 'hidden' },
	{ key: 'author', label: 'Author', type: 'text', slot: 'author' },
	{ key: 'headline', label: 'Headline', type: 'text', slot: 'headline' },
]

/**
 * A custom MCP server a person added by hand (a command to run, or a URL to call),
 * shared with agents the same way an integration is: one row per server, and the
 * agents that may use it are its grants. It is never offered as something to
 * "connect" — the Integrations page adds and edits these in its own Tools section.
 *
 * The server definition (command, URL, env values, headers) is the encrypted
 * credentials blob; `config` holds only a non-secret summary. There is no `mcp`
 * block on purpose: the server is per row, so session launch reads it from the row.
 */
export const config: ProviderConfig = {
	name: 'custom-mcp',
	displayName: 'Custom tool server',
	description: 'An MCP server added by hand and shared with chosen agents',
	auth: { type: 'manual' },
	// Text that goes out by hand, with no integration to send it: a Facebook message an agent
	// types through the computer, a portal form, a text. The card shows who it is for, where
	// and what, and a person's yes is bound to that text like any draft's. This provider is
	// always registered and has nothing to connect, so it carries the one kind with no send tool.
	deliverables: [
		{
			kind: 'manual_message',
			label: 'Message sent by hand',
			bodyMaxLength: 100_000,
			fields: [
				// A name or a profile link, not checked as an address.
				{ key: 'to', label: 'To', type: 'recipients', role: 'to', required: true },
				// Where it is typed: "Facebook", "Messenger", "a portal form".
				{ key: 'channel', label: 'Channel', type: 'text', required: true },
			],
		},
		// Posts a person publishes by hand in the network's own app: nothing sends them, so
		// there is no send tool. Matched by `content_type` like the LinkedIn post, so the
		// Content Lead's posts preview with no kind added. The card draws the post as the
		// network shows it, with its pictures, so the text is approved as it will read.
		{
			kind: 'instagram_post',
			label: 'Instagram post',
			bodyMaxLength: 2200,
			showsMedia: true,
			alsoMatches: [{ key: 'content_type', value: 'instagram_post' }],
			fields: [...POST_FIELDS],
		},
		{
			kind: 'facebook_post',
			label: 'Facebook post',
			bodyMaxLength: 63_206,
			showsMedia: true,
			alsoMatches: [{ key: 'content_type', value: 'facebook_post' }],
			fields: [...POST_FIELDS],
		},
		// A declaration a person reads and signs off (product compliance): nothing sends it, so
		// there is no send tool. The Approve button and the approval bound to the exact text come
		// from the kind alone. Approving or declining it is counted in analytics (see
		// lib/analytics/compliance-flow.ts).
		{
			kind: 'compliance_declaration',
			label: 'Compliance declaration',
			bodyMaxLength: 100_000,
			fields: [],
		},
	],
}
