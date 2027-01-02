/**
 * How many items one tool call holds, read from its arguments, so the batch rule (a batch over 10
 * is held as one card) can fire at every door that asks the resolver. The tool servers do not
 * declare a batch, so this counts the largest list among the call's own top-level arguments
 * (thread ids, emails, messages, contacts and the like). Lists that describe one item rather
 * than many (recipients of one email, labels, attachments, mentions) are left out. A call with no
 * list is one item.
 */
const ONE_ITEM_LISTS = new Set([
	'to',
	'cc',
	'bcc',
	'reply_to',
	'recipients',
	'attendees',
	'labels',
	'label_ids',
	'add_label_ids',
	'remove_label_ids',
	'tags',
	'attachments',
	'files',
	'mentions',
	'blocks',
	'fields',
	'include',
	'scopes',
	'headers',
])

export function batchItemCount(args: unknown): number {
	if (!args || typeof args !== 'object' || Array.isArray(args)) return 1
	let most = 1
	for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
		if (!Array.isArray(value) || ONE_ITEM_LISTS.has(key.toLowerCase())) continue
		if (value.length > most) most = value.length
	}
	return most
}
