/** Keys a list usually sits under, tried in this order before looking for the only list in the answer. */
const LIST_KEYS = [
	'items',
	'results',
	'data',
	'rows',
	'records',
	'nodes',
	'values',
	'entries',
	'list',
]

/**
 * How many rows an answer holds, or null when it cannot be counted (text that is not a list).
 * Only a number leaves here: never a row, a name or any text.
 */
export function countRows(value: unknown, depth = 0): number | null {
	if (Array.isArray(value)) return value.length
	if (typeof value === 'string') return countRowsInText(value, depth)
	if (!value || typeof value !== 'object' || depth > 2) return null
	const record = value as Record<string, unknown>
	for (const key of LIST_KEYS) {
		if (key in record) {
			const inner = countRows(record[key], depth + 1)
			if (inner !== null) return inner
		}
	}
	const lists = Object.values(record).filter(Array.isArray)
	return lists.length === 1 ? (lists[0] as unknown[]).length : null
}

function countRowsInText(text: string, depth: number): number | null {
	const trimmed = text.trim()
	if (!trimmed) return 0
	try {
		return countRows(JSON.parse(trimmed) as unknown, depth + 1)
	} catch {
		return null
	}
}

interface ToolResultLike {
	content?: unknown
	structuredContent?: unknown
}

/** Counts the rows in an MCP tool result: the structured answer first, then the text parts. */
export function countToolResultRows(result: ToolResultLike): number | null {
	if (result.structuredContent !== undefined && result.structuredContent !== null) {
		const structured = countRows(result.structuredContent)
		if (structured !== null) return structured
	}
	const parts = Array.isArray(result.content)
		? (result.content as { type?: string; text?: string }[])
				.filter((part) => part.type === 'text')
				.map((part) => part.text ?? '')
		: []
	if (parts.length === 0) return 0
	if (parts.length === 1) return countRows(parts[0])
	// Several text parts: each is one row, unless the first is itself a list.
	const first = countRows(parts[0])
	return first !== null && parts[0]?.trim().startsWith('[') ? first : parts.length
}
