/** What a person can do about each error code the server sends, in a plain sentence. */
const CODE_SENTENCES: Record<string, string> = {
	FILE_TOO_LARGE: 'That file is too large. Pick a smaller one.',
	RATE_LIMITED: 'Too many requests. Wait a moment, then try again.',
	UNSUPPORTED_MEDIA_TYPE: 'That kind of file is not supported.',
	UNAUTHORIZED: 'You are signed out. Sign in again, then try again.',
	FORBIDDEN: "You don't have access to do that.",
	NOT_FOUND: 'That item no longer exists. Refresh the page and try again.',
}

/** The server's own wording when a request did not match the schema. It says nothing a person can use. */
const GENERIC_MESSAGES = new Set([
	'request validation failed',
	'bad request',
	'internal server error',
	'internal error',
	'forbidden',
	'unauthorized',
	'not found',
	'conflict',
	'error',
])

const BARE_CODE = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$|^[a-z][a-z0-9]*(_[a-z0-9]+)+$/
const STACK_TEXT = /\n\s+at\s|\bat\s\S+\s\(.*:\d+:\d+\)|\[object Object\]|Error: .*Error:/

/** "metadata.attachments.3" -> "attachments", then a spoken noun for it. */
function fieldNoun(field: string): string {
	const parts = field.split('.').filter((p) => p && !/^\d+$/.test(p) && p !== '_root')
	const last = parts[parts.length - 1]
	return last ? last.replace(/_/g, ' ') : 'a field'
}

/** One plain sentence for a zod-style message on a field, e.g. "Array must contain at most 30 element(s)". */
function fieldSentence(field: string, message: string): string {
	const noun = fieldNoun(field)
	const more = message.match(/must contain at most (\d+) element/i)
	if (more) {
		const max = more[1]
		return noun === 'attachments'
			? `You can attach up to ${max} files at a time. Attach fewer, then send again.`
			: `Too many ${noun}: ${max} at most. Remove some, then try again.`
	}
	const longer = message.match(/must contain at most (\d+) character/i)
	if (longer)
		return `The ${noun} is too long: ${longer[1]} characters at most. Shorten it, then try again.`
	const shorter = message.match(/must contain at least (\d+) character/i)
	if (shorter) return `The ${noun} is too short: ${shorter[1]} characters at least.`
	const fewer = message.match(/must contain at least (\d+) element/i)
	if (fewer) return `Add at least ${fewer[1]} ${noun}, then try again.`
	if (/^required$/i.test(message)) return `The ${noun} is required. Fill it in, then try again.`
	if (/^invalid/i.test(message) && !/\s{2,}/.test(message) && message.length < 40) {
		return `The ${noun} is not valid. Check it, then try again.`
	}
	return message
}

/** True when the text would mean nothing to a person: a code, a stack trace, or a generic status. */
function isUnreadable(message: string): boolean {
	const text = message.trim()
	return BARE_CODE.test(text) || STACK_TEXT.test(text) || GENERIC_MESSAGES.has(text.toLowerCase())
}

/**
 * The sentence to show a person for a failed request: the reason the server gave in plain words,
 * or the fallback when the error carries none (a bare throw, an empty message, a bare code).
 */
export function errorSentence(err: unknown, fallback: string): string {
	if (!(err instanceof Error)) return fallback
	// An ApiError carries the structured parts. Read them by shape, so this file does not pull in
	// the whole API client (and keeps working where a test replaces that module).
	const { fieldErrors, code } = err as Error & {
		fieldErrors?: Record<string, string[]>
		code?: string
	}
	const [field, messages] = Object.entries(fieldErrors ?? {})[0] ?? []
	if (field !== undefined && messages?.[0]) return fieldSentence(field, messages[0])
	if (code && CODE_SENTENCES[code] && isUnreadable(err.message)) return CODE_SENTENCES[code]
	const message = err.message.trim()
	if (!message || isUnreadable(message)) return fallback
	return message
}
