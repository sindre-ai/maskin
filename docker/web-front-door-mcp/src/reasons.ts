/**
 * The short reason that goes on the event when a call is blocked or fails. It is one word from
 * a fixed list, picked from our own text for the outcome. The text itself, which can hold an
 * address, never leaves the server.
 */

import { RefusedError } from './guard.js'

export const REASONS = [
	'robots',
	'login_wall',
	'captcha',
	'rate_limit',
	'site_cap',
	'timeout',
	'refused',
	'engine_error',
	'http_error',
	'too_large',
	'backend_down',
	'not_available',
	'other',
] as const

export type Reason = (typeof REASONS)[number]

/** Why a read or extract came back blocked, from the blocked_reason text it carries. */
export function blockedReason(text: string): Reason {
	if (/robots\.txt/i.test(text)) return 'robots'
	if (/hourly_cap|daily_cap|site_closed/.test(text)) return 'site_cap'
	if (/captcha|challenge/i.test(text)) return 'captcha'
	if (/answered 429/.test(text)) return 'rate_limit'
	if (/answered (401|403|999)|sign-in|no public profile/i.test(text)) return 'login_wall'
	return 'other'
}

/**
 * Why every search engine failed, from the reasons the search server reports per engine.
 * Captcha and rate limit win over a timeout, because they are what a fix has to address.
 */
export function engineReason(unresponsive: readonly [string, string][]): Reason {
	const texts = unresponsive.map(([, why]) => String(why))
	if (texts.some((t) => /captcha/i.test(t))) return 'captcha'
	if (texts.some((t) => /too many|rate|429|suspended|denied|forbidden|403/i.test(t))) {
		return 'rate_limit'
	}
	if (texts.some((t) => /timeout|timed out/i.test(t))) return 'timeout'
	return 'engine_error'
}

/** Why a call threw. Messages are ours, so they are matched, never passed on. */
export function failureReason(err: unknown): Reason {
	if (err instanceof RefusedError) return 'refused'
	const message = err instanceof Error ? err.message : ''
	if (/Search is not available/.test(message)) return 'not_available'
	if (/search backend did not answer|took too long|timed out|timeout/i.test(message)) {
		return 'timeout'
	}
	if (/search backend/i.test(message)) return 'backend_down'
	if (/too large/i.test(message)) return 'too_large'
	if (/The site answered/.test(message)) return 'http_error'
	return 'other'
}
