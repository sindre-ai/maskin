// Masks secrets in text before it is stored in a session log. Shared by the dev server
// (session_logs) and the agent-server (guest console lines), so both use one set of rules.

const REDACTED = '[REDACTED]'

/**
 * Where a token may start: a word boundary, or right after a JSON escape. In a stream-json line a
 * token that follows a newline reads `\nghp_...`, and `n` then `g` is not a word boundary.
 */
const TOKEN_START = String.raw`(?:\b|(?<=\\(?:[nrtbf]|u[0-9a-fA-F]{4})))`

function tokenShape(source: string): RegExp {
	return new RegExp(`${TOKEN_START}${source}`, 'g')
}

/**
 * Token-shaped strings, recognised by their prefix or structure alone. Matched wherever they
 * appear (log prose, JSON, argv dumps). Replacing one inside a JSON string keeps the JSON valid.
 */
export const TOKEN_SHAPE_REDACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
	[tokenShape('github_pat_[A-Za-z0-9_]{20,}'), REDACTED],
	[tokenShape('gh[pousr]_[A-Za-z0-9]{16,}'), REDACTED],
	[tokenShape('sk-ant-[A-Za-z0-9._-]{16,}'), REDACTED],
	[tokenShape('sk-[A-Za-z0-9]{20,}'), REDACTED],
	[tokenShape('ank_[A-Za-z0-9]{16,}'), REDACTED],
	[tokenShape('(?:mat|mrt)_[A-Za-z0-9_-]{16,}'), REDACTED],
	[tokenShape('xox[abposr]-[A-Za-z0-9-]{10,}'), REDACTED],
	// Stripe secret and restricted keys, and webhook signing secrets. Publishable keys (pk_) are public.
	[tokenShape('(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}'), REDACTED],
	[tokenShape('whsec_[A-Za-z0-9]{16,}'), REDACTED],
	// JWTs (Anthropic OAuth, GitHub App installation tokens, MCP bearer tokens).
	[tokenShape('eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}'), REDACTED],
]

/** What a secret value never contains in a log line: whitespace, a quote, a JSON escape. */
const STOP = String.raw`\s"'\\`

/** An opening quote as it reads in plain text (`"`) or inside a JSON string (`\"`). */
const QUOTE = String.raw`(?:\\?["'])?`

/** Already masked, or a stand-in for a value (`$DB_PASSWORD`, `${TOKEN}`, `<token>`): leave it. */
function isPlaceholder(value: string): boolean {
	return /^(?:\[REDACTED|\$\{?[A-Z_][A-Z0-9_]*\}?$|<[^<>]*>$)/.test(value)
}

/** The name of a secret setting: upper case, ending in one of these words (BETTER_AUTH_SECRET, DB_PASSWORD). */
const SECRET_ENV_NAME = String.raw`[A-Z0-9_]*(?:SECRET|PASSWORD|API_KEY|MASTER_KEY|ACCESS_KEY|TOKEN)`

/** `=` or `:` between a name and its value, as plain text or as a JSON unicode escape (\u003d, \u003a). */
const ASSIGN = String.raw`(?:[=:]|\\u003[dDaA])`

/** A PEM private key header or footer line, such as -----BEGIN RSA PRIVATE KEY-----. */
const PEM_BEGIN = String.raw`-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----`
const PEM_END = String.raw`-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----`

/**
 * Secrets with no shape of their own, found by the syntax or name around them. Each one keeps the
 * id next to the secret (user name, host, header name, scheme word, cookie name) and replaces only
 * the value. A value stops at a quote or a backslash, so a replacement inside a JSON string keeps
 * the JSON valid, and a key such as "input_tokens": 123 is never touched.
 */
export const CONTEXT_REDACTIONS: ReadonlyArray<readonly [RegExp, (...match: string[]) => string]> =
	[
		// Credentials in a URL: postgres://user:PASSWORD@host/db, https://user:TOKEN@host/repo.git.
		// The password runs to the last @ before a path, query or space, so a raw @ inside it is covered.
		[
			new RegExp(
				String.raw`((?<![a-z0-9+.-])[a-z0-9+.-]+://[^${STOP}:/@]*):([^${STOP}/?#]+)@`,
				'gi',
			),
			(all, head = '', password = '') => (isPlaceholder(password) ? all : `${head}:${REDACTED}@`),
		],
		// Authorization and Proxy-Authorization, as a header or a JSON key. Keeps the scheme word.
		[
			new RegExp(
				String.raw`(authorization${QUOTE}[ \t]*[:=][ \t]*${QUOTE})(?:(bearer|basic|token|bot)[ \t]+)?([^${STOP},;]+)`,
				'gi',
			),
			(all, head = '', scheme = '', value = '') =>
				isPlaceholder(value) ? all : `${head}${scheme ? `${scheme} ` : ''}${REDACTED}`,
		],
		// Env-style settings: NAME=value or NAME: value (also a JSON key) for names ending in SECRET,
		// PASSWORD, API_KEY, MASTER_KEY, ACCESS_KEY or TOKEN. Keeps the name, masks the value. The name
		// is upper case, so "input_tokens": 123 is never touched.
		[
			new RegExp(
				String.raw`(${TOKEN_START}${SECRET_ENV_NAME}${QUOTE}[ \t]*${ASSIGN}[ \t]*${QUOTE})([^${STOP}]+)`,
				'g',
			),
			(all, head = '', value = '') => (isPlaceholder(value) ? all : `${head}${REDACTED}`),
		],
		// Presigned URL signatures (S3 and other AWS services). Keeps the parameter names.
		[
			new RegExp(String.raw`(X-Amz-(?:Credential|Signature|Security-Token)=)([^&${STOP}]+)`, 'gi'),
			(all, head = '', value = '') => (isPlaceholder(value) ? all : `${head}${REDACTED}`),
		],
		// Private key blocks. Whole block when the footer is on the same line (a stream-json line holds
		// the newlines as \n escapes). A block cut short, with no footer, loses its base64 lines.
		[
			new RegExp(String.raw`(${PEM_BEGIN})[\s\S]*?(${PEM_END})`, 'g'),
			(_all, begin = '', end = '') => `${begin}${REDACTED}${end}`,
		],
		[
			new RegExp(
				String.raw`(${PEM_BEGIN})(?!\[REDACTED\])(?:(?:\\[nr]|[\r\n])+[A-Za-z0-9+/=]+)*`,
				'g',
			),
			(_all, begin = '') => `${begin}${REDACTED}`,
		],
		// Cookie request header and Set-Cookie response header. Keeps every cookie name and masks each
		// value. For Set-Cookie only the first pair is the cookie; Path, Expires and the rest are not.
		[
			new RegExp(String.raw`((?:set-)?cookie)(${QUOTE}[ \t]*:[ \t]*${QUOTE})([^"'\\\r\n]*)`, 'gi'),
			(_all, name = '', sep = '', value = '') => {
				const masked = /^set-/i.test(name)
					? value.replace(/^(\s*[^=;\s]+)=[^;]*/, `$1=${REDACTED}`)
					: value.replace(/(?<![^=;\s])([^=;\s]+)=[^;]*/g, `$1=${REDACTED}`)
				return `${name}${sep}${masked}`
			},
		],
	]

/**
 * Replace token-shaped substrings, and the credentials in URLs, Authorization headers and cookies.
 * Leaves everything else, including JSON structure and counters such as "input_tokens": 123, as
 * it was.
 */
export function redactTokenShapes(text: string): string {
	let out = text
	for (const [pattern, replacement] of TOKEN_SHAPE_REDACTIONS) {
		out = out.replace(pattern, replacement)
	}
	for (const [pattern, replacer] of CONTEXT_REDACTIONS) {
		out = out.replace(pattern, replacer)
	}
	return out
}

/** A value shorter than this is never masked: it would eat ordinary text. */
export const KEYCHAIN_MASK_MIN_VALUE_LENGTH = 8

/** For a multi-line secret, a line of this length or more is masked on its own. */
export const KEYCHAIN_MASK_MIN_LINE_LENGTH = 16

const PEM_BOUNDARY = /^-----(?:BEGIN|END)/

/** How many times a value may sit inside JSON text that is itself inside a JSON string. */
const JSON_ESCAPE_DEPTH = 2

function jsonEscape(s: string): string {
	return JSON.stringify(s).slice(1, -1)
}

/**
 * Every spelling of `value` a log line can hold: the raw text, the whole value as one
 * piece, and, for a multi-line secret, each long line and each PEM boundary line on its own.
 * Each one also appears JSON-escaped (stdout is stream-json, so a printed key carries `\n`
 * escapes), and escaped again for JSON inside a JSON string.
 */
function spellingsOf(value: string): string[] {
	const pieces = new Set<string>([value])
	if (/[\r\n]/.test(value)) {
		for (const raw of value.split(/\r?\n/)) {
			const line = raw.trim()
			if (line.length >= KEYCHAIN_MASK_MIN_LINE_LENGTH || PEM_BOUNDARY.test(line)) pieces.add(line)
		}
	}
	const all = new Set<string>()
	for (const piece of pieces) {
		let form = piece
		for (let depth = 0; depth <= JSON_ESCAPE_DEPTH; depth++) {
			if (form) all.add(form)
			form = jsonEscape(form)
		}
	}
	return [...all]
}

/**
 * Build a function that swaps each given Keychain value for `[REDACTED · NAME]`, where NAME is
 * the env var that carried it. Returns null when nothing is long enough to mask. Never logs
 * or returns a value; the values live only in the closure.
 *
 * Longest spellings go first, so a whole key is replaced as one piece before its lines are.
 */
export function createKeychainMasker(
	secrets: Record<string, string>,
): ((text: string) => string) | null {
	const entries: Array<{ needle: string; placeholder: string }> = []
	const seen = new Set<string>()
	for (const [name, value] of Object.entries(secrets)) {
		if (typeof value !== 'string' || value.length < KEYCHAIN_MASK_MIN_VALUE_LENGTH) continue
		const placeholder = `[REDACTED · ${name}]`
		for (const needle of spellingsOf(value)) {
			if (seen.has(needle)) continue
			seen.add(needle)
			entries.push({ needle, placeholder })
		}
	}
	if (entries.length === 0) return null
	entries.sort((a, b) => b.needle.length - a.needle.length)
	return (text) => {
		let out = text
		for (const { needle, placeholder } of entries) {
			if (out.includes(needle)) out = out.split(needle).join(placeholder)
		}
		return out
	}
}
