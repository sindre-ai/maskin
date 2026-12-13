/**
 * The only way this server reads a page. Each hop is checked by the guard before anything is
 * sent, redirects are followed here (never by the HTTP library), and the request carries a fixed
 * set of headers: there is no way to add a cookie, a token or a login.
 */

import { type IncomingMessage, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import {
	type CheckedUrl,
	type GuardOptions,
	type ResolvedAddress,
	assertPublicUrl,
} from './guard.js'
import { type CallBudget, type Sleep, retryAfterMs } from './pacing.js'
import { ReasonError } from './reasons.js'

const MAX_REDIRECTS = 5
const MAX_BYTES = 15_000_000
const TIMEOUT_MS = 20_000
/** With a retry on offer, one attempt waits this long for the site to say anything. */
const ATTEMPT_MS = 10_000
/** A retry needs at least this much of the call's time left after its wait. */
const MIN_RETRY_MS = 2_000

/** Fixed on purpose. Nothing from a tool call is ever copied into a request header. */
const REQUEST_HEADERS = {
	'user-agent': 'maskin-web-front-door/0.1 (+public pages only; no login)',
	accept: 'text/html,application/xhtml+xml,application/pdf,text/plain;q=0.8,*/*;q=0.5',
	'accept-language': 'en',
	'accept-encoding': 'gzip, deflate, br',
} as const

export interface RawResponse {
	status: number
	headers: Record<string, string>
	body: Uint8Array
}

export interface TransportRequest {
	url: URL
	address: ResolvedAddress
	headers: Record<string, string>
	maxBytes: number
	timeoutMs: number
}

export type Transport = (request: TransportRequest) => Promise<RawResponse>

export interface FetchResult extends RawResponse {
	finalUrl: URL
	redirects: string[]
}

export interface FetchDeps extends GuardOptions {
	transport: Transport
}

/** Connects to the address the guard approved, not to whatever the name says a moment later. */
export const nodeTransport: Transport = ({ url, address, headers, maxBytes, timeoutMs }) =>
	new Promise((resolve, reject) => {
		const send = url.protocol === 'https:' ? httpsRequest : httpRequest
		const req = send(
			{
				protocol: url.protocol,
				hostname: url.hostname.replace(/^\[|\]$/g, ''),
				port: url.port || undefined,
				path: `${url.pathname}${url.search}`,
				method: 'GET',
				headers,
				timeout: timeoutMs,
				lookup: (_host, options, callback) => {
					const done = callback as (...args: unknown[]) => void
					if (options?.all) done(null, [{ address: address.address, family: address.family }])
					else done(null, address.address, address.family)
				},
			},
			(res: IncomingMessage) => {
				const encoding = String(res.headers['content-encoding'] ?? '').toLowerCase()
				const stream =
					encoding === 'gzip'
						? res.pipe(createGunzip())
						: encoding === 'deflate'
							? res.pipe(createInflate())
							: encoding === 'br'
								? res.pipe(createBrotliDecompress())
								: res
				const chunks: Buffer[] = []
				let size = 0
				let tooLarge = false
				stream.on('data', (chunk: Buffer) => {
					if (tooLarge) return
					size += chunk.length
					if (size > maxBytes) {
						tooLarge = true
						reject(new ReasonError('The page is too large to read', 'too_large'))
						req.destroy()
						return
					}
					chunks.push(chunk)
				})
				stream.on('end', () => {
					if (tooLarge) return
					const out: Record<string, string> = {}
					for (const [k, v] of Object.entries(res.headers)) {
						if (typeof v === 'string') out[k] = v
						else if (Array.isArray(v)) out[k] = v.join(', ')
					}
					resolve({
						status: res.statusCode ?? 0,
						headers: out,
						body: new Uint8Array(Buffer.concat(chunks)),
					})
				})
				stream.on('error', reject)
			},
		)
		req.on('timeout', () =>
			req.destroy(new ReasonError('The site took too long to answer', 'timeout')),
		)
		req.on('error', (err) => reject(networkFailure(err)))
		req.end()
	})

/** One honest retry: a pause, then the same request, never another identity. */
export interface RetryPlan {
	budget: CallBudget
	sleep: Sleep
	/** Pause when the site gives no Retry-After. */
	waitMs: number
	/** The longest pause worth taking. A longer Retry-After is not retried. */
	maxWaitMs: number
	/** Says whether an address may be retried at all. Absent means yes. */
	allow?: (url: URL) => boolean
}

const REDIRECTS = new Set([301, 302, 303, 307, 308])

/** A socket error as a failure with its own word. Messages never carry the address. */
export function networkFailure(err: Error): Error {
	if (err instanceof ReasonError) return err
	const code = (err as NodeJS.ErrnoException).code ?? ''
	if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') {
		return new ReasonError('The site took too long to answer', 'timeout')
	}
	if (/^(ECONN|EPIPE|EHOST|ENET|CERT_|ERR_TLS|DEPTH_ZERO|UNABLE_TO_|SELF_SIGNED)/.test(code)) {
		return new ReasonError('The connection to the site failed', 'connection')
	}
	return err
}

function isTimeout(err: unknown): boolean {
	return (
		(err instanceof ReasonError && err.reason === 'timeout') ||
		(err instanceof Error && /took too long/.test(err.message))
	)
}

/** True when there is time for the pause and one more attempt. */
function pause(plan: RetryPlan, waitMs: number): boolean {
	return waitMs <= plan.maxWaitMs && plan.budget.remaining() >= waitMs + MIN_RETRY_MS
}

/**
 * `beforeHop` runs on every address after the guard approved it and before anything is sent.
 * It may throw to stop the read, which is how a redirect into a rate capped site is counted.
 */
export async function guardedFetch(
	rawUrl: string,
	deps: FetchDeps,
	beforeHop?: (url: URL) => void,
	retry?: RetryPlan,
): Promise<FetchResult> {
	const redirects: string[] = []
	let retried = false
	let current = rawUrl
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const checked: CheckedUrl = await assertPublicUrl(current, deps)
		beforeHop?.(checked.url)
		const plan = retry?.allow?.(checked.url) === false ? undefined : retry
		const attempt = () =>
			deps.transport({
				url: checked.url,
				address: checked.address,
				headers: { ...REQUEST_HEADERS, host: checked.url.host },
				maxBytes: MAX_BYTES,
				timeoutMs: plan
					? Math.max(1000, Math.min(ATTEMPT_MS, plan.budget.remaining()))
					: TIMEOUT_MS,
			})
		let response: RawResponse
		try {
			response = await attempt()
		} catch (err) {
			// A timeout gets one more try after a short pause, if the call has the time.
			if (!plan || retried || !isTimeout(err) || !pause(plan, plan.waitMs)) throw err
			retried = true
			await plan.sleep(plan.waitMs)
			response = await attempt()
		}
		if (plan && !retried && (response.status === 429 || response.status === 503)) {
			const wait = retryAfterMs(response.headers['retry-after']) ?? plan.waitMs
			if (pause(plan, wait)) {
				retried = true
				await plan.sleep(wait)
				response = await attempt()
			}
		}
		const location = response.headers.location
		if (REDIRECTS.has(response.status) && location) {
			redirects.push(checked.url.toString())
			current = new URL(location, checked.url).toString()
			continue
		}
		return { ...response, finalUrl: checked.url, redirects }
	}
	throw new Error('Too many redirects')
}
