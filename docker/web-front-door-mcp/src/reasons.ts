/**
 * The short reason that goes on the event and on the answer when a call is blocked or fails. It
 * is one word from a fixed list, picked from our own text for the outcome. The text itself,
 * which can hold an address, never leaves the server.
 *
 * Blocked means the site or a search engine refused us (robots, login_wall, challenge,
 * rate_limit, engine_suspended, site_cap). Everything else that goes wrong is a failure with its
 * own word, and a timeout is never a block.
 */

import { RefusedError, UnresolvedHostError } from './guard.js'

export const REASONS = [
	'robots',
	'login_wall',
	'challenge',
	'rate_limit',
	'engine_suspended',
	'site_cap',
	'timeout',
	'dns',
	'connection',
	'refused',
	'engine_error',
	'http_error',
	'too_large',
	'unreadable',
	'backend_down',
	'busy',
	'not_available',
	'other',
] as const

export type Reason = (typeof REASONS)[number]

/** A failure whose word is already known where it happened, so nothing has to guess from text. */
export class ReasonError extends Error {
	constructor(
		message: string,
		readonly reason: Reason,
	) {
		super(message)
		this.name = 'ReasonError'
	}
}

/** The words that mean the site or an engine said no. Anything else is a failure, not a block. */
const REFUSALS: ReadonlySet<Reason> = new Set<Reason>([
	'robots',
	'login_wall',
	'challenge',
	'rate_limit',
	'engine_suspended',
	'site_cap',
])

export function isRefusal(reason: Reason): boolean {
	return REFUSALS.has(reason)
}

/** Why a read or extract came back blocked, from the blocked_reason text it carries. */
export function blockedReason(text: string): Reason {
	if (/robots\.txt/i.test(text)) return 'robots'
	if (/hourly_cap|daily_cap|site_closed/.test(text)) return 'site_cap'
	if (/captcha|challenge/i.test(text)) return 'challenge'
	if (/answered 429/.test(text)) return 'rate_limit'
	if (/answered (401|403|999)|sign-in|no public profile/i.test(text)) return 'login_wall'
	return 'other'
}

/** What one search engine said about itself, as one word. */
function engineWord(text: string): Reason {
	if (/captcha|challenge/i.test(text)) return 'challenge'
	if (/too many|rate|429|denied|forbidden|403/i.test(text)) return 'rate_limit'
	// An engine put on hold after slow answers is still a timeout, not a refusal.
	if (/timeout|timed out/i.test(text)) return 'timeout'
	if (/suspended/i.test(text)) return 'engine_suspended'
	return 'engine_error'
}

/** Most telling first: a refusal is what a fix has to address, a timeout is not a block. */
const ENGINE_ORDER: readonly Reason[] = [
	'challenge',
	'rate_limit',
	'engine_suspended',
	'timeout',
	'engine_error',
]

/**
 * Why search engines failed, from what the search server says per engine. One word for the
 * whole set, picked by the order above.
 */
export function engineReason(unresponsive: readonly (readonly unknown[])[]): Reason {
	const words = new Set(unresponsive.map((e) => engineWord(String(e[1] ?? ''))))
	return ENGINE_ORDER.find((w) => words.has(w)) ?? 'engine_error'
}

/** Why a call threw. Messages are ours, so they are matched, never passed on. */
export function failureReason(err: unknown): Reason {
	if (err instanceof ReasonError) return err.reason
	if (err instanceof UnresolvedHostError) return 'dns'
	if (err instanceof RefusedError) return 'refused'
	const message = err instanceof Error ? err.message : ''
	if (/Search is not available/.test(message)) return 'not_available'
	if (/search backend did not answer|took too long|timed out|timeout/i.test(message)) {
		return 'timeout'
	}
	if (/search backend/i.test(message)) return 'backend_down'
	if (/too large/i.test(message)) return 'too_large'
	if (/Cannot read this kind of file/.test(message)) return 'unreadable'
	if (/The site answered|Too many redirects/.test(message)) return 'http_error'
	return 'other'
}
