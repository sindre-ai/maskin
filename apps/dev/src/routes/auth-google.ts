import { timingSafeEqual } from 'node:crypto'
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { resolveProviderIdentity } from '../lib/account-identities'
import { createApiError, validationFailureHook } from '../lib/errors'
import { FLAGS, isSignupFlagEnabled } from '../lib/feature-flags'
import {
	buildGoogleAuthorizationUrl,
	exchangeGoogleCode,
	getGoogleSignInCredentials,
} from '../lib/google-sign-in'
import { generateCodeVerifier } from '../lib/integrations/oauth/pkce'
import { logger } from '../lib/logger'
import { errorSchema } from '../lib/openapi-schemas'
import {
	SOCIAL_LOGIN_TTL_MS,
	SOCIAL_SIGNUP_TTL_MS,
	cookieIsSecure,
	openPayload,
	safeInternalRedirect,
	sealPayload,
	setSocialPending,
	webBaseUrl,
} from '../lib/social-sign-in'
import { resolvePublicOrigin } from './integrations'

type Env = { Variables: { db: Database } }

const OAUTH_COOKIE = 'maskin_google_oauth'
const OAUTH_COOKIE_PATH = '/api/auth/google'
/** Matches how long a person can take on Google's own page. */
const OAUTH_TTL_MS = 10 * 60 * 1000

interface GoogleOAuthCookie {
	state: string
	codeVerifier: string
	redirect?: string
	expiresAt: number
}

/** On while the flag is on and the Google web client exists in settings. */
function googleSignInEnabled(): boolean {
	return isSignupFlagEnabled(FLAGS.GOOGLE_SIGN_IN) && getGoogleSignInCredentials() !== null
}

function sameSecret(a: string, b: string): boolean {
	const x = Buffer.from(a)
	const y = Buffer.from(b)
	return x.length === y.length && timingSafeEqual(x, y)
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const configRoute = createRoute({
	method: 'get',
	path: '/google/config',
	tags: ['Auth'],
	summary: 'Whether Continue with Google is available',
	responses: {
		200: {
			content: { 'application/json': { schema: z.object({ enabled: z.boolean() }) } },
			description: 'The sign-up and login pages show the button only when enabled is true',
		},
	},
})

app.openapi(configRoute, (c) => {
	c.header('Cache-Control', 'no-store')
	return c.json({ enabled: googleSignInEnabled() }, 200)
})

const startRoute = createRoute({
	method: 'get',
	path: '/google/start',
	tags: ['Auth'],
	summary: 'Start signing in with Google',
	description:
		'Sends the browser to Google with PKCE and a one-time state value bound to this browser by a cookie.',
	request: { query: z.object({ redirect: z.string().max(2000).optional() }) },
	responses: {
		302: { description: 'Redirect to Google' },
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Google sign-in is not available',
		},
	},
})

app.openapi(startRoute, (c) => {
	const credentials = getGoogleSignInCredentials()
	if (!isSignupFlagEnabled(FLAGS.GOOGLE_SIGN_IN) || !credentials) {
		return c.json(createApiError('NOT_FOUND', 'Google sign-in is not available'), 404)
	}
	const { redirect } = c.req.valid('query')
	const state = generateCodeVerifier()
	const codeVerifier = generateCodeVerifier()
	const cookie: GoogleOAuthCookie = {
		state,
		codeVerifier,
		redirect: safeInternalRedirect(redirect),
		expiresAt: Date.now() + OAUTH_TTL_MS,
	}
	// The cookie ties this state to this browser, and the callback deletes it, so a state value
	// cannot be used twice or by anyone who did not start the flow.
	setCookie(c, OAUTH_COOKIE, sealPayload(cookie), {
		httpOnly: true,
		sameSite: 'Lax',
		secure: cookieIsSecure(c),
		path: OAUTH_COOKIE_PATH,
		maxAge: OAUTH_TTL_MS / 1000,
	})
	c.header('Cache-Control', 'no-store')
	return c.redirect(
		buildGoogleAuthorizationUrl({
			clientId: credentials.clientId,
			redirectUri: redirectUriFor(c.req.url, c.req.header()),
			state,
			codeVerifier,
		}),
		302,
	)
})

function redirectUriFor(url: string, headers: Record<string, string | undefined>): string {
	return `${resolvePublicOrigin(url, headers)}/api/auth/google/callback`
}

const callbackRoute = createRoute({
	method: 'get',
	path: '/google/callback',
	tags: ['Auth'],
	summary: 'Google sends the browser back here',
	request: {
		query: z.object({
			code: z.string().max(2000).optional(),
			state: z.string().max(500).optional(),
			error: z.string().max(200).optional(),
		}),
	},
	responses: {
		302: {
			description: 'Redirect to the web app: finish the sign-in, or back to login with a reason',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Google sign-in is not available',
		},
	},
})

app.openapi(callbackRoute, async (c) => {
	if (!googleSignInEnabled()) {
		return c.json(createApiError('NOT_FOUND', 'Google sign-in is not available'), 404)
	}
	const credentials = getGoogleSignInCredentials()
	const db = c.get('db')
	const query = c.req.valid('query')
	c.header('Cache-Control', 'no-store')

	const toLogin = (reason: string) =>
		c.redirect(`${webBaseUrl()}/login?social_error=${encodeURIComponent(reason)}`, 302)

	// Spend the cookie first, whatever happens next: a second request with the same state finds
	// nothing to match and is refused.
	const sealed = getCookie(c, OAUTH_COOKIE)
	deleteCookie(c, OAUTH_COOKIE, { path: OAUTH_COOKIE_PATH, secure: cookieIsSecure(c) })
	const bound = sealed ? openPayload<GoogleOAuthCookie>(sealed) : null

	if (
		!bound ||
		bound.expiresAt <= Date.now() ||
		!query.state ||
		!sameSecret(bound.state, query.state)
	) {
		logger.warn('Google sign-in refused: state missing, wrong or already used', {
			hadCookie: sealed !== undefined,
		})
		return toLogin('expired')
	}
	if (query.error || !query.code || !credentials) {
		return toLogin(query.error === 'access_denied' ? 'denied' : 'failed')
	}

	let profile: Awaited<ReturnType<typeof exchangeGoogleCode>>
	try {
		profile = await exchangeGoogleCode({
			credentials,
			code: query.code,
			codeVerifier: bound.codeVerifier,
			redirectUri: redirectUriFor(c.req.url, c.req.header()),
		})
	} catch (err) {
		logger.warn('Google sign-in failed at the code exchange', {
			error: err instanceof Error ? err.message : 'unknown',
		})
		return toLogin('failed')
	}

	const identity = {
		provider: 'google' as const,
		providerUserId: profile.subject,
		email: profile.email,
		emailVerified: profile.emailVerified,
	}
	const resolution = await resolveProviderIdentity(db, identity)

	if (resolution.outcome === 'refused') return toLogin(resolution.reason)

	if (resolution.outcome === 'new_account') {
		// An account made from an address Google has not confirmed would let someone park on an
		// address that is not theirs, so a first-time person needs a confirmed email.
		if (!profile.email || !profile.emailVerified) return toLogin('email_unverified')
		setSocialPending(c, {
			kind: 'signup',
			provider: 'google',
			identity,
			name: profile.name ?? profile.email.split('@')[0] ?? 'New user',
			redirect: bound.redirect,
			expiresAt: Date.now() + SOCIAL_SIGNUP_TTL_MS,
		})
	} else {
		setSocialPending(c, {
			kind: 'login',
			provider: 'google',
			actorId: resolution.actorId,
			redirect: bound.redirect,
			expiresAt: Date.now() + SOCIAL_LOGIN_TTL_MS,
		})
	}
	return c.redirect(`${webBaseUrl()}/auth/complete`, 302)
})

export default app
