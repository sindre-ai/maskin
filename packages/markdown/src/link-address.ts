// The addresses a pasted link may be, shared by the message box. Kept apart from the editor so
// the rule is one small function with its own tests.

const SCHEME = /^[a-z][a-z0-9+.-]*:/i
// A bare domain: labels with a dot and a letters-only ending, then an optional port, path, query or hash.
const BARE_DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d+)?(?:[/?#]\S*)?$/i

/**
 * The address the clipboard text stands for when the whole text is one address, else null.
 * Accepted: an http or https address, an email link (mailto:), or a bare domain with a dot, which
 * gets https://. Anything with a space or a line break in it, any other scheme and a lone word
 * are not addresses and paste as text.
 */
export function pastedLinkAddress(text: string): string | null {
	const value = text.trim()
	if (!value || /\s/.test(value)) return null
	if (SCHEME.test(value)) {
		try {
			const url = new URL(value)
			if (url.protocol === 'mailto:') return url.pathname ? value : null
			if (url.protocol === 'http:' || url.protocol === 'https:') return url.host ? value : null
			return null
		} catch {
			return null
		}
	}
	return BARE_DOMAIN.test(value) ? `https://${value}` : null
}
