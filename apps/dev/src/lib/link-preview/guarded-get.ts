import http from 'node:http'
import https from 'node:https'
import { type LookupFunction, isIP } from 'node:net'
import { resolvePublicAddress } from '../integrations/safe-fetch'

/**
 * Reads one web address a person typed into a chat. This is the first fetch of such an address, so
 * every rule here is a guard:
 *   - http or https, port 80 or 443 only, no login in the address;
 *   - the name is resolved once, every address it has must be public, and the connection goes to
 *     the address that was checked (a name that changes afterwards cannot slip through);
 *   - a redirect is followed at most 3 times and every hop is checked the same way;
 *   - one time limit for the whole read, a cap on the bytes read, no cookies, no sign-in sent;
 *   - an unaccepted type of answer is refused before its body is read.
 * It never throws: a refusal or a failure is a result with a reason, so the caller saves "none".
 */

export const GUARDED_GET_TIMEOUT_MS = 5_000
export const GUARDED_GET_MAX_REDIRECTS = 3
export const PAGE_MAX_BYTES = 1024 * 1024
export const IMAGE_MAX_BYTES = 2 * 1024 * 1024

export type GuardedGetRefusal =
	| 'invalid_address'
	| 'scheme_not_allowed'
	| 'port_not_allowed'
	| 'host_not_found'
	| 'host_not_public'
	| 'too_many_redirects'
	| 'bad_redirect'
	| 'status_not_ok'
	| 'type_not_accepted'
	| 'encoded_body'
	| 'too_large'
	| 'timeout'
	| 'failed'

export type GuardedGetResult =
	| { ok: true; finalUrl: string; contentType: string; body: Buffer; truncated: boolean }
	| { ok: false; reason: GuardedGetRefusal }

export interface GuardedGetOptions {
	/** Content types (lowercase, without parameters) that are read. Anything else is refused. */
	accept: readonly string[]
	maxBytes: number
	/**
	 * What happens when the body is longer than maxBytes: 'truncate' keeps the first maxBytes
	 * (a page's head is all that is read), 'refuse' fails the read (a picture cut short is no picture).
	 */
	overLimit: 'truncate' | 'refuse'
	timeoutMs?: number
}

export interface GuardedGetDeps {
	/** Every address the name resolves to. Defaults to the system resolver. */
	resolve?: (host: string) => Promise<string[]>
	/** Test seam: the address dialled instead of the checked one, so a local server can stand in. Production callers never pass it. */
	dialAddress?: string
	/** Test seam: the port dialled instead of 80 or 443. Production callers never pass it. */
	dialPort?: number
}

const USER_AGENT = 'Mozilla/5.0 (compatible; MaskinLinkPreview/1.0; +https://maskin.io)'

const refuse = (reason: GuardedGetRefusal): GuardedGetResult => ({ ok: false, reason })

/** Checks the shape of an address before any lookup. Returns the URL or the reason it is refused. */
function parseAddress(raw: string): URL | GuardedGetRefusal {
	let url: URL
	try {
		url = new URL(raw)
	} catch {
		return 'invalid_address'
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'scheme_not_allowed'
	if (url.username || url.password) return 'invalid_address'
	if (url.port !== '' && url.port !== '80' && url.port !== '443') return 'port_not_allowed'
	return url
}

async function readOnce(
	url: URL,
	options: GuardedGetOptions,
	deps: GuardedGetDeps,
	deadline: number,
): Promise<{ kind: 'done'; result: GuardedGetResult } | { kind: 'redirect'; location: string }> {
	let address: string
	try {
		address = await resolvePublicAddress(url.hostname, deps.resolve)
	} catch (err) {
		const code = (err as { code?: string }).code
		return {
			kind: 'done',
			result: refuse(code === 'HOST_NOT_FOUND' ? 'host_not_found' : 'host_not_public'),
		}
	}
	const dialled = deps.dialAddress ?? address
	const family = isIP(dialled) === 6 ? 6 : 4
	const remaining = deadline - Date.now()
	if (remaining <= 0) return { kind: 'done', result: refuse('timeout') }

	// The connection goes to the checked address and nowhere else: this replaces the second lookup.
	const pinned: LookupFunction = (_host, lookupOptions, callback) => {
		if (lookupOptions && typeof lookupOptions === 'object' && lookupOptions.all) {
			callback(null, [{ address: dialled, family }])
		} else {
			;(callback as (err: null, address: string, family: number) => void)(null, dialled, family)
		}
	}

	const isHttps = url.protocol === 'https:'
	const request = isHttps ? https.request : http.request
	const bareHost = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname

	return new Promise((resolve) => {
		let settled = false
		const finish = (value: Awaited<ReturnType<typeof readOnce>>) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			resolve(value)
		}
		const fail = (reason: GuardedGetRefusal) => {
			req.destroy()
			finish({ kind: 'done', result: refuse(reason) })
		}
		const timer = setTimeout(() => fail('timeout'), remaining)
		const req = request(
			{
				host: bareHost,
				port: deps.dialPort ?? (url.port === '' ? (isHttps ? 443 : 80) : Number(url.port)),
				path: `${url.pathname}${url.search}`,
				method: 'GET',
				// The site's own name stays on the request: Host header, TLS server name and certificate check.
				servername: isHttps && !isIP(bareHost) ? bareHost : undefined,
				// No cookies, no sign-in: nothing but what a stranger's browser would send.
				headers: {
					Host: url.host,
					Accept: options.accept.join(', '),
					'Accept-Encoding': 'identity',
					'User-Agent': USER_AGENT,
				},
				lookup: pinned,
			},
			(res) => {
				const status = res.statusCode ?? 0
				if (status >= 300 && status < 400) {
					res.resume()
					const location = res.headers.location
					if (typeof location !== 'string' || location === '') return fail('bad_redirect')
					return finish({ kind: 'redirect', location })
				}
				if (status < 200 || status >= 300) {
					res.resume()
					return fail('status_not_ok')
				}
				const encoding = String(res.headers['content-encoding'] ?? 'identity').toLowerCase()
				if (encoding !== 'identity') {
					res.resume()
					return fail('encoded_body')
				}
				const contentType = String(res.headers['content-type'] ?? '')
					.split(';')[0]
					?.trim()
					.toLowerCase() as string
				if (!options.accept.includes(contentType)) {
					res.resume()
					return fail('type_not_accepted')
				}
				const chunks: Buffer[] = []
				let size = 0
				res.on('data', (chunk: Buffer) => {
					if (settled) return
					const room = options.maxBytes - size
					if (chunk.length > room) {
						if (options.overLimit === 'refuse') return fail('too_large')
						chunks.push(chunk.subarray(0, room))
						size += room
						res.destroy()
						return finish({
							kind: 'done',
							result: {
								ok: true,
								finalUrl: url.href,
								contentType,
								body: Buffer.concat(chunks),
								truncated: true,
							},
						})
					}
					chunks.push(chunk)
					size += chunk.length
				})
				res.on('end', () =>
					finish({
						kind: 'done',
						result: {
							ok: true,
							finalUrl: url.href,
							contentType,
							body: Buffer.concat(chunks),
							truncated: false,
						},
					}),
				)
				res.on('error', () => fail('failed'))
			},
		)
		// Not the underlying error: it can carry the request.
		req.on('error', () => fail('failed'))
		req.end()
	})
}

/** Reads an address under the rules above. Never throws. */
export async function guardedGet(
	rawAddress: string,
	options: GuardedGetOptions,
	deps: GuardedGetDeps = {},
): Promise<GuardedGetResult> {
	try {
		const deadline = Date.now() + (options.timeoutMs ?? GUARDED_GET_TIMEOUT_MS)
		let address = rawAddress
		for (let hop = 0; hop <= GUARDED_GET_MAX_REDIRECTS; hop++) {
			const parsed = parseAddress(address)
			if (typeof parsed === 'string') return refuse(parsed)
			const step = await readOnce(parsed, options, deps, deadline)
			if (step.kind === 'done') return step.result
			if (hop === GUARDED_GET_MAX_REDIRECTS) return refuse('too_many_redirects')
			try {
				address = new URL(step.location, parsed).href
			} catch {
				return refuse('bad_redirect')
			}
		}
		return refuse('too_many_redirects')
	} catch {
		return refuse('failed')
	}
}
