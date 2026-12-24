// Slim replies for bulk writes.
//
// A write tool echoes what it wrote. With about 40 items that echo runs to
// 100k characters, over the tool limit, so the caller sees an error although the
// change was applied and may retry and double up. Read tools cut rows to fit
// (response-cap.ts); a write cannot, because the caller must see every item's
// result. So a big batch shrinks each item instead, and keeps every item.
//
// A call at or under BULK_REPLY_THRESHOLD items keeps the full reply, which the
// web cards (apps/web/src/mcp-apps/objects) and voice receipts read.

/** Batches larger than this get the slim reply. */
export const BULK_REPLY_THRESHOLD = 5

export function isBulkReply(itemCount: number): boolean {
	return itemCount > BULK_REPLY_THRESHOLD
}

function pick(row: unknown, keys: readonly string[]): Record<string, unknown> {
	const out: Record<string, unknown> = {}
	if (row == null || typeof row !== 'object') return out
	for (const key of keys) {
		const value = (row as Record<string, unknown>)[key]
		if (value !== undefined) out[key] = value
	}
	return out
}

/**
 * create_objects: id, $id, type, title, status, url, the similar items and any warnings per created
 * object, no bodies. The similar items are the closest existing objects of the same type (at most 5,
 * id, title, status and url): the point of the reply, so a big batch keeps them. A warning is what the API says about the row it just saved (an email draft an
 * agent with no mailbox cannot send, for example), so dropping it in a big batch would silently
 * lose the one thing the caller needs to act on. It is short and usually absent.
 */
export function slimCreatedNodes(nodes: unknown[]): Array<Record<string, unknown>> {
	return nodes.map((node) =>
		pick(node, ['id', '$id', 'type', 'title', 'status', 'url', 'similar_items', 'warnings']),
	)
}

/** create_objects: the ends of each created edge, no titles or metadata. */
export function slimCreatedEdges(edges: unknown[]): Array<Record<string, unknown>> {
	return edges.map((edge) => pick(edge, ['id', 'type', 'sourceId', 'targetId']))
}

/**
 * What the API warned about the row an entry wrote (an email draft an agent with no mailbox cannot
 * send, for example), or nothing. It is short and usually absent, so a slim reply keeps it: dropping
 * it in a big batch would silently lose the one thing the caller needs to act on.
 */
function rowWarnings(result: unknown): unknown[] | undefined {
	const warnings = (result as { warnings?: unknown } | null | undefined)?.warnings
	return Array.isArray(warnings) && warnings.length > 0 ? warnings : undefined
}

/** update_objects, create_objects: same results array, each entry without its echoed result but with its warnings. */
export function slimResults<T extends { result?: unknown }>(
	results: T[],
): Array<Omit<T, 'result'> & { warnings?: unknown[] }> {
	return results.map(({ result, ...rest }) => {
		const warnings = rowWarnings(result)
		return warnings ? { ...rest, warnings } : rest
	})
}

/** update_loop: the loop row reduced to what says which loop it was. */
export function slimLoopRow(loop: unknown): Record<string, unknown> {
	return pick(loop, ['id', 'title', 'status', 'url'])
}

// Receipts for agent sessions.
//
// A caller that draws no widgets (config.omitHeroCard, an agent session) has just written
// the body it sent, so echoing it back is paid for twice on every write. It gets a receipt
// instead: which row, its title, status, url and the version to send as expected_updated_at.
// Send full_reply: true to get the whole record.

/** True when this write should come back as a receipt: an agent session that did not ask for more. */
export function wantsReceipt(config: { omitHeroCard?: boolean }, fullReply?: boolean): boolean {
	return config.omitHeroCard === true && fullReply !== true
}

const RECEIPT_KEYS = ['id', 'type', 'title', 'status', 'url', 'updatedAt', 'warnings'] as const

/** update_objects, create_objects: each entry keeps its id and outcome, its result cut to the receipt. */
export function receiptResults<T extends { result?: unknown }>(results: T[]): T[] {
	return results.map((entry) =>
		entry.result == null || typeof entry.result !== 'object'
			? entry
			: {
					...entry,
					result: pick(entry.result, [...RECEIPT_KEYS, 'sourceId', 'targetId']),
				},
	)
}

/** create_comment: the event id, where it sits and when, without echoing the text, mentions or decision. */
export function commentReceipt(row: unknown): Record<string, unknown> {
	const out = pick(row, ['id', 'entityId', 'createdAt', 'unresolved_mentions'])
	const parent = (row as { data?: { parentEventId?: unknown } } | null)?.data?.parentEventId
	if (parent != null) out.parentEventId = parent
	return out
}

/**
 * get_objects, include events: drop what every row repeats or only restates. The workspace and
 * the object are the ones asked about, and an edit to the body carries two cut previews of the
 * same text, which say nothing the description ("updated content") does not.
 */
export function slimObjectEvents(events: unknown): unknown {
	if (!Array.isArray(events)) return events
	return events.map((event) => {
		if (event == null || typeof event !== 'object') return event
		const {
			workspaceId: _workspaceId,
			entityId: _entityId,
			...rest
		} = event as Record<string, unknown>
		const data = rest.data as { changes?: unknown } | null | undefined
		if (!data || !Array.isArray(data.changes)) return rest
		return {
			...rest,
			data: {
				...data,
				changes: data.changes.map((change) => {
					const field = (change as { field?: unknown } | null)?.field
					return field === 'content' ? { field } : change
				}),
			},
		}
	})
}
