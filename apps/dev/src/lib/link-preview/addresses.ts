/** At most this many addresses of one message are read; further ones are left alone. */
export const MAX_PREVIEW_ADDRESSES = 3

const OWN_LINE = /^<?(https?:\/\/[^\s<>]+?)>?$/i
const GITHUB_PATH = /^\/[\w.-]+\/[\w.-]+\/(pull|issues)\/\d+\/?$/
const MAX_ADDRESS_LENGTH = 2048

/** The app's own addresses: they keep their own chips and are never read from here. */
function isMaskinHost(host: string): boolean {
	return host === 'maskin.io' || host.endsWith('.maskin.io')
}

/** A GitHub pull request or issue keeps its own chip, exactly as the apps read it. */
function isGithubPullOrIssue(url: URL): boolean {
	return url.host === 'github.com' && GITHUB_PATH.test(url.pathname)
}

/**
 * The web addresses of a message that get a preview: an address on a line of its own (so not one
 * inside a sentence, and not words someone linked), http or https, not an address of this app and
 * not a GitHub pull request or issue. First three, in the order written, each once. Lines inside a
 * code block are not addresses.
 */
export function previewAddresses(content: string): string[] {
	const found: string[] = []
	let inFence = false
	for (const raw of content.split(/\r?\n/)) {
		const line = raw.trim()
		if (/^(```|~~~)/.test(line)) {
			inFence = !inFence
			continue
		}
		if (inFence) continue
		const match = OWN_LINE.exec(line)
		if (!match) continue
		const address = match[1] as string
		if (address.length > MAX_ADDRESS_LENGTH) continue
		let url: URL
		try {
			url = new URL(address)
		} catch {
			continue
		}
		if (url.username || url.password) continue
		if (isMaskinHost(url.hostname) || isGithubPullOrIssue(url)) continue
		if (found.includes(address)) continue
		found.push(address)
		if (found.length === MAX_PREVIEW_ADDRESSES) break
	}
	return found
}
