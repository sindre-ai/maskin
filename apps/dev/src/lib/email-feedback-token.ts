import { createHmac, timingSafeEqual } from 'node:crypto'
import { EMAIL_STOP_TTL_MS, secret } from './email-stop-token'

// Signed token for the Yes or No under "Was this useful?" in the daily mail. Like the stop link it
// has to work with nobody signed in, so the token is the only credential: an HMAC over the account
// id, the answer, the purpose and an expiry, keyed by the same EMAIL_STOP_LINK_SECRET. It can record
// that one answer for that one account and do nothing else.

export const EMAIL_FEEDBACK_PURPOSE = 'email_digest_feedback'

export type DigestFeedbackAnswer = 'yes' | 'no'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function sign(key: string, actorId: string, answer: string, expiresAt: number): string {
	return createHmac('sha256', key)
		.update(`${EMAIL_FEEDBACK_PURPOSE}:${actorId}:${answer}:${expiresAt}`)
		.digest('base64url')
}

/** `<account id>.<yes or no>.<expiry in ms>.<signature>`. Throws when the secret is not set. */
export function signEmailFeedbackToken(
	actorId: string,
	answer: DigestFeedbackAnswer,
	now = Date.now(),
): string {
	const key = secret()
	if (!key) throw new Error('EMAIL_STOP_LINK_SECRET is not set')
	const actor = actorId.toLowerCase()
	const expiresAt = now + EMAIL_STOP_TTL_MS
	return `${actor}.${answer}.${expiresAt}.${sign(key, actor, answer, expiresAt)}`
}

export type EmailFeedbackVerdict =
	| { ok: true; actorId: string; answer: DigestFeedbackAnswer }
	| { ok: false; reason: 'unconfigured' | 'invalid' | 'expired' }

export function verifyEmailFeedbackToken(token: string, now = Date.now()): EmailFeedbackVerdict {
	const key = secret()
	if (!key) return { ok: false, reason: 'unconfigured' }
	const parts = token.split('.')
	if (parts.length !== 4) return { ok: false, reason: 'invalid' }
	const [actorId, answer, expiry, given] = parts as [string, string, string, string]
	if (
		!UUID_RE.test(actorId) ||
		(answer !== 'yes' && answer !== 'no') ||
		!/^\d{1,16}$/.test(expiry)
	) {
		return { ok: false, reason: 'invalid' }
	}
	const expiresAt = Number(expiry)
	const expected = Buffer.from(sign(key, actorId, answer, expiresAt))
	const actual = Buffer.from(given)
	if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
		return { ok: false, reason: 'invalid' }
	}
	if (expiresAt <= now) return { ok: false, reason: 'expired' }
	return { ok: true, actorId, answer }
}

/** The Yes or No link: the public GET and POST /api/email/digest-feedback route. */
export function buildEmailFeedbackUrl(
	actorId: string,
	answer: DigestFeedbackAnswer,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const base = env.APP_URL?.trim().replace(/\/+$/, '') || 'http://localhost:5173'
	return `${base}/api/email/digest-feedback?token=${encodeURIComponent(signEmailFeedbackToken(actorId, answer))}`
}
