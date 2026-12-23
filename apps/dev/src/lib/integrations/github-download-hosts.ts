/**
 * Where GitHub sends a caller to download job logs and artifacts. The Actions logs endpoint
 * answers 302 with a pre-signed link on one of these hosts. The link carries its own short-lived
 * signature and no GitHub credential, so the proxy can hand it on as is and the caller fetches it
 * directly. Any other host is still dropped by the proxy.
 */
const SIGNED_DOWNLOAD_HOST_SUFFIXES = ['.blob.core.windows.net', '.actions.githubusercontent.com']

/** True for a https link on a GitHub log or artifact storage host, with no embedded credentials. */
export function isSignedDownloadUrl(location: string): boolean {
	let url: URL
	try {
		url = new URL(location)
	} catch {
		return false
	}
	if (url.protocol !== 'https:') return false
	if (url.username || url.password || url.port) return false
	const host = url.hostname.toLowerCase()
	return SIGNED_DOWNLOAD_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
}
