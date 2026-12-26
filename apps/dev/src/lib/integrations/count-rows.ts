import { parseSseData } from './sse'

/**
 * How many rows a tool call answered with, for the `rows` and `empty` properties of
 * `integration_tool_called`.
 *
 * Null means "cannot be counted", never zero. Zero is only reported when the answer is a list we
 * can see is empty. Only numbers leave this file: never a row, a name or any text.
 */
export interface RowCount {
	rows: number | null
	empty: boolean | null
}

export const UNCOUNTED: RowCount = { rows: null, empty: null }

// Keys an answer object keeps its list under, checked in this order. One place to extend when a
// provider answers with another name; an answer with none of them is not countable.
const LIST_KEYS = [
	'results',
	'items',
	'data',
	'value',
	'rows',
	'records',
	'messages',
	'events',
	'sites',
]

// A bigger answer than this is not read for counting: the event is sent as not countable.
export const MAX_COUNTED_BYTES = 2_000_000

function counted(rows: number): RowCount {
	return { rows, empty: rows === 0 }
}

function countValue(value: unknown): RowCount {
	if (Array.isArray(value)) return counted(value.length)
	if (value && typeof value === 'object') {
		for (const key of LIST_KEYS) {
			const list = (value as Record<string, unknown>)[key]
			if (Array.isArray(list)) return counted(list.length)
		}
	}
	return UNCOUNTED
}

/**
 * Counts the rows in one MCP tool result (the `result` of a tools/call answer).
 *
 * - structuredContent, when it is a list or an object with a list, is counted first.
 * - Otherwise a single text block holding JSON is counted the same way.
 * - Plain text, several text blocks, a failed call (isError) or an object with no list: null.
 */
export function countRowsInToolResult(result: unknown): RowCount {
	if (!result || typeof result !== 'object') return UNCOUNTED
	const r = result as { isError?: unknown; structuredContent?: unknown; content?: unknown }
	if (r.isError === true) return UNCOUNTED
	const structured = countValue(r.structuredContent)
	if (structured.rows !== null) return structured
	if (!Array.isArray(r.content)) return UNCOUNTED
	const texts = r.content.filter(
		(part): part is { type: 'text'; text: string } =>
			!!part &&
			typeof part === 'object' &&
			(part as { type?: unknown }).type === 'text' &&
			typeof (part as { text?: unknown }).text === 'string',
	)
	const only = texts[0]
	if (texts.length !== 1 || !only) return UNCOUNTED
	try {
		return countValue(JSON.parse(only.text))
	} catch {
		return UNCOUNTED
	}
}

/**
 * Counts the rows in a whole JSON-RPC answer body, plain JSON or text/event-stream, for the
 * request with this id. Anything that is not a tools/call result with a countable list is null.
 */
export function countRowsInRpcBody(
	text: string,
	contentType: string,
	requestId: unknown,
): RowCount {
	try {
		const parsed = contentType.includes('text/event-stream')
			? parseSseData(text)
			: [JSON.parse(text)]
		const messages = parsed.flat() as Array<{ id?: unknown; result?: unknown }>
		const answer = messages.find(
			(m) =>
				m && typeof m === 'object' && 'result' in m && (requestId == null || m.id === requestId),
		)
		return answer ? countRowsInToolResult(answer.result) : UNCOUNTED
	} catch {
		return UNCOUNTED
	}
}

/**
 * Reads an upstream answer (a clone, so the caller's copy is untouched) and counts its rows.
 * Never throws and never waits on a body bigger than MAX_COUNTED_BYTES: both give null.
 */
export async function countRowsInResponse(res: Response, requestId: unknown): Promise<RowCount> {
	try {
		const reader = res.body?.getReader()
		if (!reader) return UNCOUNTED
		const chunks: Uint8Array[] = []
		let size = 0
		for (;;) {
			const { done, value } = await reader.read()
			if (done) break
			size += value.byteLength
			if (size > MAX_COUNTED_BYTES) {
				await reader.cancel().catch(() => {})
				return UNCOUNTED
			}
			chunks.push(value)
		}
		const text = Buffer.concat(chunks).toString('utf8')
		return countRowsInRpcBody(text, res.headers.get('content-type') ?? '', requestId)
	} catch {
		return UNCOUNTED
	}
}
