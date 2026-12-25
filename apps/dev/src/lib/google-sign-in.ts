import { createS256CodeChallenge } from './integrations/oauth/pkce'
import { logger } from './logger'

/**
 * Plain OAuth 2.0 with PKCE against Google, for signing people in. Only the basic identity scopes:
 * no Google data is read or stored beyond the id token's own claims.
 */

export const GOOGLE_SIGN_IN_SCOPES = 'openid email profile'

/** Google's endpoints. Mutable only so a test can point them at a fake Google server. */
export const googleEndpoints = {
	authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
	token: 'https://oauth2.googleapis.com/token',
}

const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com'])
const TOKEN_TIMEOUT_MS = 10_000

export interface GoogleSignInCredentials {
	clientId: string
	clientSecret: string
}

/** The web client from settings, or null while it has not been created (the flag stays off). */
export function getGoogleSignInCredentials(
	env: NodeJS.ProcessEnv = process.env,
): GoogleSignInCredentials | null {
	const clientId = env.GOOGLE_SIGNIN_CLIENT_ID?.trim()
	const clientSecret = env.GOOGLE_SIGNIN_CLIENT_SECRET?.trim()
	return clientId && clientSecret ? { clientId, clientSecret } : null
}

export function buildGoogleAuthorizationUrl(opts: {
	clientId: string
	redirectUri: string
	state: string
	codeVerifier: string
}): string {
	const url = new URL(googleEndpoints.authorize)
	url.searchParams.set('client_id', opts.clientId)
	url.searchParams.set('redirect_uri', opts.redirectUri)
	url.searchParams.set('response_type', 'code')
	url.searchParams.set('scope', GOOGLE_SIGN_IN_SCOPES)
	url.searchParams.set('state', opts.state)
	url.searchParams.set('code_challenge', createS256CodeChallenge(opts.codeVerifier))
	url.searchParams.set('code_challenge_method', 'S256')
	url.searchParams.set('prompt', 'select_account')
	return url.toString()
}

export interface GoogleProfile {
	/** Google's own stable user id (the `sub` claim). Never the email. */
	subject: string
	email: string | null
	/** Google's own `email_verified` claim. False when absent. */
	emailVerified: boolean
	name: string | null
}

export class GoogleSignInError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'GoogleSignInError'
	}
}

/**
 * Reads and checks the claims of an id token Google returned from its token endpoint over TLS.
 * Because the token came straight from Google in exchange for our own code and client secret, the
 * signature is not re-checked (OpenID Connect Core 3.1.3.7, rule 6); issuer, audience and expiry are.
 */
export function parseGoogleIdToken(
	idToken: string,
	clientId: string,
	now: number = Date.now(),
): GoogleProfile {
	const part = idToken.split('.')[1]
	if (!part) throw new GoogleSignInError('id token is not a JWT')
	let claims: Record<string, unknown>
	try {
		claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
	} catch {
		throw new GoogleSignInError('id token payload is not JSON')
	}
	if (typeof claims.iss !== 'string' || !GOOGLE_ISSUERS.has(claims.iss)) {
		throw new GoogleSignInError('id token issuer is not Google')
	}
	const aud = claims.aud
	if (!(aud === clientId || (Array.isArray(aud) && aud.includes(clientId)))) {
		throw new GoogleSignInError('id token audience is not this client')
	}
	if (typeof claims.exp !== 'number' || claims.exp * 1000 <= now) {
		throw new GoogleSignInError('id token has expired')
	}
	if (typeof claims.sub !== 'string' || claims.sub.length === 0 || claims.sub.length > 255) {
		throw new GoogleSignInError('id token has no subject')
	}
	return {
		subject: claims.sub,
		email: typeof claims.email === 'string' && claims.email.length > 0 ? claims.email : null,
		// Google sends a boolean; a string "true" has been seen from older tokens. Anything else is false.
		emailVerified: claims.email_verified === true || claims.email_verified === 'true',
		name: typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim() : null,
	}
}

/** Trades the one-time code (with the PKCE verifier) for the person's Google profile. */
export async function exchangeGoogleCode(opts: {
	credentials: GoogleSignInCredentials
	code: string
	codeVerifier: string
	redirectUri: string
}): Promise<GoogleProfile> {
	const res = await fetch(googleEndpoints.token, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
		body: new URLSearchParams({
			grant_type: 'authorization_code',
			code: opts.code,
			code_verifier: opts.codeVerifier,
			redirect_uri: opts.redirectUri,
			client_id: opts.credentials.clientId,
			client_secret: opts.credentials.clientSecret,
		}),
		signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
	})
	if (!res.ok) {
		// The body can echo request parameters; log the status only.
		logger.warn('Google token exchange refused', { status: res.status })
		throw new GoogleSignInError(`token endpoint answered ${res.status}`)
	}
	const body = (await res.json()) as { id_token?: unknown }
	if (typeof body.id_token !== 'string') throw new GoogleSignInError('no id token in the response')
	return parseGoogleIdToken(body.id_token, opts.credentials.clientId)
}
