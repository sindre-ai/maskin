import { createHmac, timingSafeEqual } from 'node:crypto'
import { isMcpOAuthEnabled } from '@maskin/auth/mcp'

// Outsider sign-in: a person with no workspace connects Claude or ChatGPT, proves their email, and
// gets one workspace to connect to (docs/reference/mcp-oauth.md). It sits behind one instance
// setting that is off by default. Off means nothing changes for anyone.

/** The one switch. Unset or anything other than true or 1 means off. */
export function isOutsiderSigninEnabled(
	raw: string | undefined = process.env.MASKIN_OUTSIDER_ACCESS_ENABLED,
): boolean {
	const value = raw?.trim().toLowerCase()
	return value === 'true' || value === '1'
}

/**
 * Outsiders are let in only when the Claude sign-in itself is on as well as this setting, and the
 * link secret is set. Without the secret the setting acts as off: there is no unsigned fallback.
 */
export function outsiderSigninAvailable(): boolean {
	return isMcpOAuthEnabled() && isOutsiderSigninEnabled() && isOutsiderVerifyConfigured()
}

/** How long the emailed link works. */
export const OUTSIDER_VERIFY_TTL_MS = 60 * 60 * 1000

const PURPOSE = 'outsider_verify'
const MIN_SECRET_LENGTH = 32
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// Same secret as the stop-email links. The purpose is part of what is signed, so a token made for
// one use is refused by the other.
function secret(): string | null {
	const raw = process.env.EMAIL_STOP_LINK_SECRET?.trim()
	return raw && raw.length >= MIN_SECRET_LENGTH ? raw : null
}

export function isOutsiderVerifyConfigured(): boolean {
	return secret() !== null
}

function sign(key: string, actorId: string, expiresAt: number, email: string): string {
	return createHmac('sha256', key)
		.update(`${PURPOSE}:${actorId}:${expiresAt}:${email.trim().toLowerCase()}`)
		.digest('base64url')
}

/**
 * `<account id>.<expiry in ms>.<signature>`. The email is signed in but never carried, so the link
 * stops working if the account's address changes. Throws when the secret is not set.
 */
export function signOutsiderVerifyToken(actorId: string, email: string, now = Date.now()): string {
	const key = secret()
	if (!key) throw new Error('EMAIL_STOP_LINK_SECRET is not set')
	const id = actorId.toLowerCase()
	const expiresAt = now + OUTSIDER_VERIFY_TTL_MS
	return `${id}.${expiresAt}.${sign(key, id, expiresAt, email)}`
}

/** The account id a token names, without trusting it. The caller checks it against the signed-in person. */
export function outsiderTokenActorId(token: string): string | null {
	const id = token.split('.')[0]
	return id && UUID_RE.test(id) ? id : null
}

export type OutsiderVerifyVerdict =
	| { ok: true; actorId: string }
	| { ok: false; reason: 'unconfigured' | 'invalid' | 'expired' }

/** Checks a token against the address the account has now. */
export function verifyOutsiderToken(
	token: string,
	currentEmail: string,
	now = Date.now(),
): OutsiderVerifyVerdict {
	const key = secret()
	if (!key) return { ok: false, reason: 'unconfigured' }
	const parts = token.split('.')
	if (parts.length !== 3) return { ok: false, reason: 'invalid' }
	const [actorId, expiry, given] = parts as [string, string, string]
	if (!UUID_RE.test(actorId) || !/^\d{1,16}$/.test(expiry)) return { ok: false, reason: 'invalid' }
	const expiresAt = Number(expiry)
	const expected = Buffer.from(sign(key, actorId, expiresAt, currentEmail))
	const actual = Buffer.from(given)
	if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
		return { ok: false, reason: 'invalid' }
	}
	if (expiresAt <= now) return { ok: false, reason: 'expired' }
	return { ok: true, actorId }
}

/**
 * The consent page address the emailed link opens: the validated authorize request plus the token.
 * Built from the checked request, never from raw input. Null when no safe base address exists.
 */
export function buildOutsiderVerifyUrl(
	request: {
		clientId: string
		redirectUri: string
		codeChallenge: string
		state: string
		resource: string
	},
	token: string,
): string | null {
	const configured = process.env.APP_URL?.trim().replace(/\/+$/, '')
	// A localhost link must never reach a real inbox.
	const base = configured || (process.env.RESEND_API_KEY ? null : 'http://localhost:5173')
	if (!base) return null
	const url = new URL(`${base}/oauth/authorize`)
	url.searchParams.set('response_type', 'code')
	url.searchParams.set('client_id', request.clientId)
	url.searchParams.set('redirect_uri', request.redirectUri)
	url.searchParams.set('code_challenge', request.codeChallenge)
	url.searchParams.set('code_challenge_method', 'S256')
	url.searchParams.set('state', request.state)
	url.searchParams.set('resource', request.resource)
	url.searchParams.set('scope', 'mcp')
	url.searchParams.set('verify', token)
	return url.toString()
}
