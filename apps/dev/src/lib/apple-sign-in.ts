import { createHash, createPrivateKey, sign, timingSafeEqual } from 'node:crypto'
import { logger } from './logger'

/**
 * Sign in with Apple on the web, for signing people in. OAuth 2.0 authorization code flow with
 * response_mode=form_post (Apple needs it to send the name and email scopes back). Apple's client
 * secret is not a pasted string: it is a short-lived ES256 token signed here from the team id, the
 * Services ID and the key, so nothing has to be renewed by hand.
 */

export const APPLE_SIGN_IN_SCOPES = 'name email'
export const APPLE_ISSUER = 'https://appleid.apple.com'

/** Apple's endpoints. Mutable only so a test can point them at a fake Apple server. */
export const appleEndpoints = {
	authorize: 'https://appleid.apple.com/auth/authorize',
	token: 'https://appleid.apple.com/auth/token',
}

const TOKEN_TIMEOUT_MS = 10_000
/** Apple allows up to six months. Ten minutes is plenty for one code exchange. */
const CLIENT_SECRET_TTL_SECONDS = 10 * 60

export interface AppleSignInCredentials {
	/** The Services ID (the OAuth client id). Not the iPhone app's bundle id. */
	servicesId: string
	teamId: string
	keyId: string
	/** The .p8 key file contents (PKCS8 PEM). */
	privateKey: string
}

/**
 * The Services ID and key from settings, or null while any of the four has not been created (the
 * flag stays off). A key pasted into a single-line env value carries its newlines as \n.
 */
export function getAppleSignInCredentials(
	env: NodeJS.ProcessEnv = process.env,
): AppleSignInCredentials | null {
	const servicesId = env.APPLE_SIGNIN_SERVICES_ID?.trim()
	const teamId = env.APPLE_SIGNIN_TEAM_ID?.trim()
	const keyId = env.APPLE_SIGNIN_KEY_ID?.trim()
	const privateKey = env.APPLE_SIGNIN_PRIVATE_KEY?.trim().replace(/\\n/g, '\n')
	return servicesId && teamId && keyId && privateKey
		? { servicesId, teamId, keyId, privateKey }
		: null
}

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

/**
 * Apple's client secret: a JWT signed with the key (ES256), issued by the team, for the Services
 * ID. Made fresh for each exchange, so there is nothing to store or renew.
 */
export function createAppleClientSecret(
	credentials: AppleSignInCredentials,
	now: number = Date.now(),
): string {
	const iat = Math.floor(now / 1000)
	const signingInput = `${b64url({ alg: 'ES256', kid: credentials.keyId, typ: 'JWT' })}.${b64url({
		iss: credentials.teamId,
		iat,
		exp: iat + CLIENT_SECRET_TTL_SECONDS,
		aud: APPLE_ISSUER,
		sub: credentials.servicesId,
	})}`
	// ieee-p1363 is the raw r||s form a JWT carries; Node's default is DER.
	const signature = sign('sha256', Buffer.from(signingInput), {
		key: createPrivateKey(credentials.privateKey),
		dsaEncoding: 'ieee-p1363',
	})
	return `${signingInput}.${signature.toString('base64url')}`
}

export function buildAppleAuthorizationUrl(opts: {
	servicesId: string
	redirectUri: string
	state: string
	nonce: string
}): string {
	const url = new URL(appleEndpoints.authorize)
	url.searchParams.set('client_id', opts.servicesId)
	url.searchParams.set('redirect_uri', opts.redirectUri)
	url.searchParams.set('response_type', 'code')
	// form_post is mandatory when the name or email scope is asked for.
	url.searchParams.set('response_mode', 'form_post')
	url.searchParams.set('scope', APPLE_SIGN_IN_SCOPES)
	url.searchParams.set('state', opts.state)
	url.searchParams.set('nonce', opts.nonce)
	return url.toString()
}

export interface AppleProfile {
	/** Apple's own stable user id (the `sub` claim). Never the email. */
	subject: string
	email: string | null
	/** Apple's own `email_verified` claim (a boolean or the string "true"). False when absent. */
	emailVerified: boolean
	/**
	 * A privaterelay.appleid.com address: Apple hides the real email behind it. It is a valid
	 * sign-in email for a new account, and it never matches an existing account by email.
	 */
	isPrivateRelay: boolean
}

export class AppleSignInError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'AppleSignInError'
	}
}

const isTrue = (value: unknown) => value === true || value === 'true'

function sameValue(a: string, b: string): boolean {
	const x = Buffer.from(a)
	const y = Buffer.from(b)
	return x.length === y.length && timingSafeEqual(x, y)
}

/**
 * Reads and checks the claims of an id token Apple returned from its token endpoint over TLS, in
 * exchange for our code and our signed client secret. Because the token came straight from Apple,
 * the signature is not re-checked (OpenID Connect Core 3.1.3.7, rule 6); issuer, audience, expiry
 * and the nonce this browser started with are. Apple's verified flag is read from the token every
 * time, never assumed.
 */
export function parseAppleIdToken(
	idToken: string,
	servicesId: string,
	nonce: string,
	now: number = Date.now(),
): AppleProfile {
	const part = idToken.split('.')[1]
	if (!part) throw new AppleSignInError('id token is not a JWT')
	let claims: Record<string, unknown>
	try {
		claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
	} catch {
		throw new AppleSignInError('id token payload is not JSON')
	}
	if (claims.iss !== APPLE_ISSUER) throw new AppleSignInError('id token issuer is not Apple')
	const aud = claims.aud
	if (!(aud === servicesId || (Array.isArray(aud) && aud.includes(servicesId)))) {
		throw new AppleSignInError('id token audience is not this Services ID')
	}
	if (typeof claims.exp !== 'number' || claims.exp * 1000 <= now) {
		throw new AppleSignInError('id token has expired')
	}
	if (typeof claims.sub !== 'string' || claims.sub.length === 0 || claims.sub.length > 255) {
		throw new AppleSignInError('id token has no subject')
	}
	// Apple returns the nonce as sent on the web; the iPhone flow sends its hash. Either proves
	// the token was issued for the request this browser started.
	const tokenNonce = claims.nonce
	if (
		typeof tokenNonce !== 'string' ||
		!(
			sameValue(tokenNonce, nonce) ||
			sameValue(tokenNonce, createHash('sha256').update(nonce).digest('hex'))
		)
	) {
		throw new AppleSignInError('id token nonce does not match')
	}
	const email =
		typeof claims.email === 'string' && claims.email.trim().length > 0 ? claims.email.trim() : null
	return {
		subject: claims.sub,
		email,
		emailVerified: email !== null && isTrue(claims.email_verified),
		isPrivateRelay:
			isTrue(claims.is_private_email) ||
			(email?.toLowerCase().endsWith('@privaterelay.appleid.com') ?? false),
	}
}

/** Trades the one-time code for the person's Apple profile. */
export async function exchangeAppleCode(opts: {
	credentials: AppleSignInCredentials
	code: string
	nonce: string
	redirectUri: string
}): Promise<AppleProfile> {
	const res = await fetch(appleEndpoints.token, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
		body: new URLSearchParams({
			grant_type: 'authorization_code',
			code: opts.code,
			redirect_uri: opts.redirectUri,
			client_id: opts.credentials.servicesId,
			client_secret: createAppleClientSecret(opts.credentials),
		}),
		signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
	})
	if (!res.ok) {
		// The body can echo request parameters; log the status only.
		logger.warn('Apple token exchange refused', { status: res.status })
		throw new AppleSignInError(`token endpoint answered ${res.status}`)
	}
	const body = (await res.json()) as { id_token?: unknown }
	if (typeof body.id_token !== 'string') throw new AppleSignInError('no id token in the response')
	return parseAppleIdToken(body.id_token, opts.credentials.servicesId, opts.nonce)
}

/**
 * The name Apple sends once, in the form field `user` of the first sign-in's callback (a JSON
 * string). Never in the id token, and never again. Returns null when absent or unreadable. The
 * field passes through the browser, so it only ever becomes a display name, trimmed and capped.
 */
export function parseAppleUserField(raw: unknown): string | null {
	if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2000) return null
	try {
		const parsed = JSON.parse(raw) as { name?: { firstName?: unknown; lastName?: unknown } }
		const parts = [parsed?.name?.firstName, parsed?.name?.lastName]
			.filter((part): part is string => typeof part === 'string')
			.map((part) => part.trim())
			.filter((part) => part.length > 0)
		const name = parts.join(' ').slice(0, 200)
		return name.length > 0 ? name : null
	} catch {
		return null
	}
}
