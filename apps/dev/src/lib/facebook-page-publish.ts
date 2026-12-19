/**
 * Publish to a Facebook Page through Meta's Graph API.
 *
 * A Page access token posted to /me/feed goes out as the Page itself: `me` is the Page the
 * token belongs to, so the caller never has to know or pass a Page id. The token travels in the
 * form body, never in the URL, so it cannot land in a proxy log; any copy Meta echoes back in an
 * error is redacted before the error leaves this module, and the token is never logged here.
 *
 * The Graph version is pinned. Meta keeps a version for about two years; bump the constant when
 * Meta announces its retirement. Tests point `graphBase` at a dummy server.
 */

export const FACEBOOK_GRAPH_VERSION = 'v23.0'
export const FACEBOOK_GRAPH_BASE = 'https://graph.facebook.com'

export interface FacebookPagePost {
	postId: string
	postUrl: string
}

export class FacebookPublishError extends Error {
	/** The HTTP status Meta answered with, or null when the call never completed. */
	readonly status: number | null

	constructor(message: string, status: number | null) {
		super(message)
		this.name = 'FacebookPublishError'
		this.status = status
	}
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** Meta's own error text, when the body carries one, so the reader gets the real reason. */
function graphErrorMessage(body: string): string | null {
	try {
		const json = JSON.parse(body) as { error?: { message?: unknown } }
		const message = json.error?.message
		return typeof message === 'string' && message.trim() ? message.trim() : null
	} catch {
		return null
	}
}

/** Replaces every copy of the token in a string that is about to leave this module. */
function redact(text: string, secret: string): string {
	if (secret.length < 6) return text
	return text.split(secret).join('[redacted]')
}

export async function publishFacebookPagePost(args: {
	accessToken: string
	text: string
	/** Test seam: a dummy Graph API. Production uses FACEBOOK_GRAPH_BASE. */
	graphBase?: string
	version?: string
	fetchImpl?: typeof fetch
	timeoutMs?: number
}): Promise<FacebookPagePost> {
	const token = args.accessToken.trim()
	if (!token) throw new FacebookPublishError('No Page access token was provided.', null)
	const text = args.text.trim()
	if (!text) throw new FacebookPublishError('The post has no text to publish.', null)

	const doFetch = args.fetchImpl ?? fetch
	const base = (args.graphBase ?? FACEBOOK_GRAPH_BASE).replace(/\/$/, '')
	const version = args.version ?? FACEBOOK_GRAPH_VERSION
	const url = `${base}/${version}/me/feed`

	let response: Response
	try {
		response = await doFetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ message: text, access_token: token }),
			signal: AbortSignal.timeout(args.timeoutMs ?? 30_000),
		})
	} catch (err) {
		// fetch rejects on a network failure and on the timeout signal. Neither message carries
		// the token: it was in the body, and the body never appears in a fetch error.
		throw new FacebookPublishError(`Facebook could not be reached: ${messageOf(err)}`, null)
	}

	const raw = await response.text()
	if (!response.ok) {
		const detail = graphErrorMessage(raw) ?? raw.slice(0, 300)
		throw new FacebookPublishError(
			`Facebook refused the post (${response.status}): ${redact(detail, token)}`,
			response.status,
		)
	}

	let body: unknown
	try {
		body = JSON.parse(raw)
	} catch {
		throw new FacebookPublishError(
			`Facebook answered with something other than JSON (${response.status}).`,
			response.status,
		)
	}
	const postId = (body as { id?: unknown } | null)?.id
	if (typeof postId !== 'string' || !postId) {
		throw new FacebookPublishError(
			`Facebook answered without a post id: ${redact(raw.slice(0, 300), token)}`,
			response.status,
		)
	}

	return { postId, postUrl: `https://www.facebook.com/${postId}` }
}
