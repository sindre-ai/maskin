/**
 * The draft kinds a mandate row can be keyed on for a send, and the words for them.
 *
 * These lived in the shared send settings list until the access levels bet removed it. What an
 * agent may send is now its level on the integration; the rules still name a send by its draft
 * kind, so the list of kinds and their labels stays here, unchanged. agent_email is not a draft
 * kind: it is an agent's own address (Resend), kept apart from email (Gmail, in a person's name).
 */
export const SEND_KINDS = [
	'email',
	'linkedin_message',
	'linkedin_connection_request',
	'linkedin_inmail',
	'linkedin_post',
	'linkedin_comment',
	'linkedin_comment_reply',
	'linkedin_post_edit',
	'slack_message',
	'manual_message',
	'agent_email',
] as const
export type SendKind = (typeof SEND_KINDS)[number]

export const SEND_KIND_LABELS: Record<SendKind, string> = {
	email: 'Email',
	linkedin_message: 'LinkedIn message',
	linkedin_connection_request: 'LinkedIn connection request',
	linkedin_inmail: 'LinkedIn InMail',
	linkedin_post: 'LinkedIn post',
	linkedin_comment: 'LinkedIn comment',
	linkedin_comment_reply: 'LinkedIn comment reply',
	linkedin_post_edit: 'LinkedIn post edit',
	slack_message: 'Slack message',
	manual_message: 'Message sent by hand',
	agent_email: 'Email from own address',
}

/** Which send kind belongs to which integration group. Sends are the only kinds keyed to a group. */
export const SEND_KIND_GROUP: Readonly<Record<string, { provider: string; group: string }>> = {
	email: { provider: 'gmail', group: 'send' },
	agent_email: { provider: 'resend', group: 'own_address_email' },
	linkedin_message: { provider: 'linkedin-unipile', group: 'messages' },
	linkedin_inmail: { provider: 'linkedin-unipile', group: 'messages' },
	linkedin_comment: { provider: 'linkedin-unipile', group: 'comments' },
	linkedin_comment_reply: { provider: 'linkedin-unipile', group: 'comments' },
	linkedin_post: { provider: 'linkedin-unipile', group: 'posts' },
	linkedin_post_edit: { provider: 'linkedin-unipile', group: 'posts' },
	linkedin_connection_request: { provider: 'linkedin-unipile', group: 'connection_requests' },
	slack_message: { provider: 'slack', group: 'messages' },
}

export const isSendKind = (value: string): value is SendKind =>
	(SEND_KINDS as readonly string[]).includes(value)

/**
 * What the gate's own answer was for a send, in the three words the rules read: Full sends
 * (always_allow), Draft waits for a person (ask_first), Read refuses (deny).
 */
export type SendMode = 'always_allow' | 'ask_first' | 'deny'
