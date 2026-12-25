import { createS256CodeChallenge } from './integrations/oauth/pkce'
import { logger } from './logger'

/**
 * Plain OAuth 2.0 with PKCE against Microsoft (work, school and personal accounts), for signing
 * people in. Only the basic identity scopes: no Microsoft data is read or stored beyond the id
 * token's own claims. Same shape as lib/google-sign-in.ts; only the settings and the checks differ.
 */

export const MICROSOFT_SIGN_IN_SCOPES = 'openid email profile'

/** Microsoft's endpoints. Mutable only so a test can point them at a fake Microsoft server. */
export const microsoftEndpoints = {
	authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
	token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
}

const TOKEN_TIMEOUT_MS = 10_000
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface MicrosoftSignInCredentials {
	clientId: string
	clientSecret: string
}

/** The app registration from settings, or null while it has not been created (the flag stays off). */
export function getMicrosoftSignInCredentials(
	env: NodeJS.ProcessEnv = process.env,
): MicrosoftSignInCredentials | null {
	const clientId = env.MICROSOFT_SIGNIN_CLIENT_ID?.trim()
	const clientSecret = env.MICROSOFT_SIGNIN_CLIENT_SECRET?.trim()
	return clientId && clientSecret ? { clientId, clientSecret } : null
}

export function buildMicrosoftAuthorizationUrl(opts: {
	clientId: string
	redirectUri: string
	state: string
	codeVerifier: string
}): string {
	const url = new URL(microsoftEndpoints.authorize)
	url.searchParams.set('client_id', opts.clientId)
	url.searchParams.set('redirect_uri', opts.redirectUri)
	url.searchParams.set('response_type', 'code')
	url.searchParams.set('response_mode', 'query')
	url.searchParams.set('scope', MICROSOFT_SIGN_IN_SCOPES)
	url.searchParams.set('state', opts.state)
	url.searchParams.set('code_challenge', createS256CodeChallenge(opts.codeVerifier))
	url.searchParams.set('code_challenge_method', 'S256')
	url.searchParams.set('prompt', 'select_account')
	return url.toString()
}

export interface MicrosoftProfile {
	/**
	 * Microsoft's own stable identity: the tenant plus the user's object id in it, as "tid:oid".
	 * Never the email, and not the app-specific `sub`. The same person in two tenants is two
	 * identities, by Microsoft's design.
	 */
	subject: string
	email: string | null
	/**
	 * True only when Microsoft's own `xms_edov` claim says the email's domain owner is verified.
	 * A plain `email` claim is not proof: Microsoft documents that it is mutable and not guaranteed
	 * to be correct, and a work account can carry an address its tenant never verified. False when
	 * the claim is absent.
	 */
	emailVerified: boolean
	name: string | null
}

export class MicrosoftSignInError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'MicrosoftSignInError'
	}
}

/**
 * Reads and checks the claims of an id token Microsoft returned from its token endpoint over TLS.
 * Because the token came straight from Microsoft in exchange for our own code and client secret,
 * the signature is not re-checked (OpenID Connect Core 3.1.3.7, rule 6); issuer, audience and
 * expiry are. The issuer of a multi-tenant app names the signing-in tenant, so it must be the v2.0
 * issuer of the very tenant the token says it is for.
 */
export function parseMicrosoftIdToken(
	idToken: string,
	clientId: string,
	now: number = Date.now(),
): MicrosoftProfile {
	const part = idToken.split('.')[1]
	if (!part) throw new MicrosoftSignInError('id token is not a JWT')
	let claims: Record<string, unknown>
	try {
		claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
	} catch {
		throw new MicrosoftSignInError('id token payload is not JSON')
	}
	const tid = claims.tid
	if (typeof tid !== 'string' || !TENANT_ID.test(tid)) {
		throw new MicrosoftSignInError('id token has no tenant')
	}
	if (claims.iss !== `https://login.microsoftonline.com/${tid}/v2.0`) {
		throw new MicrosoftSignInError('id token issuer is not Microsoft')
	}
	const aud = claims.aud
	if (!(aud === clientId || (Array.isArray(aud) && aud.includes(clientId)))) {
		throw new MicrosoftSignInError('id token audience is not this client')
	}
	if (typeof claims.exp !== 'number' || claims.exp * 1000 <= now) {
		throw new MicrosoftSignInError('id token has expired')
	}
	const oid = claims.oid
	if (typeof oid !== 'string' || !TENANT_ID.test(oid)) {
		throw new MicrosoftSignInError('id token has no object id')
	}
	return {
		subject: `${tid.toLowerCase()}:${oid.toLowerCase()}`,
		email: typeof claims.email === 'string' && claims.email.length > 0 ? claims.email : null,
		// Microsoft sends a boolean; a string "true" or "1" is accepted too. Anything else is false.
		emailVerified:
			claims.xms_edov === true || claims.xms_edov === 'true' || claims.xms_edov === '1',
		name: typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim() : null,
	}
}

/** Trades the one-time code (with the PKCE verifier) for the person's Microsoft profile. */
export async function exchangeMicrosoftCode(opts: {
	credentials: MicrosoftSignInCredentials
	code: string
	codeVerifier: string
	redirectUri: string
}): Promise<MicrosoftProfile> {
	const res = await fetch(microsoftEndpoints.token, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
		body: new URLSearchParams({
			grant_type: 'authorization_code',
			code: opts.code,
			code_verifier: opts.codeVerifier,
			redirect_uri: opts.redirectUri,
			client_id: opts.credentials.clientId,
			client_secret: opts.credentials.clientSecret,
			scope: MICROSOFT_SIGN_IN_SCOPES,
		}),
		signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
	})
	if (!res.ok) {
		// The body can echo request parameters; log the status only.
		logger.warn('Microsoft token exchange refused', { status: res.status })
		throw new MicrosoftSignInError(`token endpoint answered ${res.status}`)
	}
	const body = (await res.json()) as { id_token?: unknown }
	if (typeof body.id_token !== 'string') {
		throw new MicrosoftSignInError('no id token in the response')
	}
	return parseMicrosoftIdToken(body.id_token, opts.credentials.clientId)
}
