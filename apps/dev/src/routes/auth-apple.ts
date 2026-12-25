import { timingSafeEqual } from 'node:crypto'
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { resolveProviderIdentity } from '../lib/account-identities'
import {
	buildAppleAuthorizationUrl,
	exchangeAppleCode,
	getAppleSignInCredentials,
	parseAppleUserField,
} from '../lib/apple-sign-in'
import { createApiError, validationFailureHook } from '../lib/errors'
import { FLAGS, isSignupFlagEnabled } from '../lib/feature-flags'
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

const OAUTH_COOKIE = 'maskin_apple_oauth'
const OAUTH_COOKIE_PATH = '/api/auth/apple'
/** Matches how long a person can take on Apple's own page. */
const OAUTH_TTL_MS = 10 * 60 * 1000

interface AppleOAuthCookie {
	state: string
	nonce: string
	redirect?: string
	expiresAt: number
}

/** On while the flag is on and the Services ID and key exist in settings. */
function appleSignInEnabled(): boolean {
	return isSignupFlagEnabled(FLAGS.APPLE_SIGN_IN) && getAppleSignInCredentials() !== null
}

function sameSecret(a: string, b: string): boolean {
	const x = Buffer.from(a)
	const y = Buffer.from(b)
	return x.length === y.length && timingSafeEqual(x, y)
}

function redirectUriFor(url: string, headers: Record<string, string | undefined>): string {
	return `${resolvePublicOrigin(url, headers)}/api/auth/apple/callback`
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const configRoute = createRoute({
	method: 'get',
	path: '/apple/config',
	tags: ['Auth'],
	summary: 'Whether Continue with Apple is available',
	responses: {
		200: {
			content: { 'application/json': { schema: z.object({ enabled: z.boolean() }) } },
			description: 'The sign-up and login pages show the button only when enabled is true',
		},
	},
})

app.openapi(configRoute, (c) => {
	c.header('Cache-Control', 'no-store')
	return c.json({ enabled: appleSignInEnabled() }, 200)
})

const startRoute = createRoute({
	method: 'get',
	path: '/apple/start',
	tags: ['Auth'],
	summary: 'Start signing in with Apple',
	description:
		'Sends the browser to Apple with a one-time state value and nonce bound to this browser by a cookie.',
	request: { query: z.object({ redirect: z.string().max(2000).optional() }) },
	responses: {
		302: { description: 'Redirect to Apple' },
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Apple sign-in is not available',
		},
	},
})

app.openapi(startRoute, (c) => {
	const credentials = getAppleSignInCredentials()
	if (!isSignupFlagEnabled(FLAGS.APPLE_SIGN_IN) || !credentials) {
		return c.json(createApiError('NOT_FOUND', 'Apple sign-in is not available'), 404)
	}
	const { redirect } = c.req.valid('query')
	const state = generateCodeVerifier()
	const nonce = generateCodeVerifier()
	const cookie: AppleOAuthCookie = {
		state,
		nonce,
		redirect: safeInternalRedirect(redirect),
		expiresAt: Date.now() + OAUTH_TTL_MS,
	}
	// The cookie ties this state to this browser, and the callback deletes it, so a state value
	// cannot be used twice or by anyone who did not start the flow. Apple answers with a cross-site
	// POST (form_post), which a Lax cookie would not travel with, so on https it is SameSite=None.
	// It is still httpOnly, sealed, limited to the callback's path and spent on first use.
	const secure = cookieIsSecure(c)
	setCookie(c, OAUTH_COOKIE, sealPayload(cookie), {
		httpOnly: true,
		sameSite: secure ? 'None' : 'Lax',
		secure,
		path: OAUTH_COOKIE_PATH,
		maxAge: OAUTH_TTL_MS / 1000,
	})
	c.header('Cache-Control', 'no-store')
	return c.redirect(
		buildAppleAuthorizationUrl({
			servicesId: credentials.servicesId,
			redirectUri: redirectUriFor(c.req.url, c.req.header()),
			state,
			nonce,
		}),
		302,
	)
})

// Apple sends the browser back with a form POST, so this is not an openapi JSON route: the body is
// the form Apple posts (code, state, and on the first sign-in only, user with the name).
app.post('/apple/callback', async (c) => {
	if (!appleSignInEnabled()) {
		return c.json(createApiError('NOT_FOUND', 'Apple sign-in is not available'), 404)
	}
	const credentials = getAppleSignInCredentials()
	const db = c.get('db')
	c.header('Cache-Control', 'no-store')

	// 303 so the browser follows with a GET, whatever it would do with a 302 after a POST.
	const toLogin = (reason: string) =>
		c.redirect(`${webBaseUrl()}/login?social_error=${encodeURIComponent(reason)}`, 303)

	const form = await c.req.parseBody().catch(() => ({}) as Record<string, string | File>)
	const field = (key: string): string | undefined => {
		const value = form[key]
		return typeof value === 'string' ? value : undefined
	}
	const code = field('code')
	const state = field('state')
	const error = field('error')

	// Spend the cookie first, whatever happens next: a second request with the same state finds
	// nothing to match and is refused.
	const sealed = getCookie(c, OAUTH_COOKIE)
	deleteCookie(c, OAUTH_COOKIE, { path: OAUTH_COOKIE_PATH, secure: cookieIsSecure(c) })
	const bound = sealed ? openPayload<AppleOAuthCookie>(sealed) : null

	if (
		!bound ||
		bound.expiresAt <= Date.now() ||
		!state ||
		state.length > 500 ||
		!sameSecret(bound.state, state)
	) {
		logger.warn('Apple sign-in refused: state missing, wrong or already used', {
			hadCookie: sealed !== undefined,
		})
		return toLogin('expired')
	}
	if (error || !code || code.length > 2000 || !credentials) {
		return toLogin(error === 'user_cancelled_authorize' ? 'denied' : 'failed')
	}

	let profile: Awaited<ReturnType<typeof exchangeAppleCode>>
	try {
		profile = await exchangeAppleCode({
			credentials,
			code,
			nonce: bound.nonce,
			redirectUri: redirectUriFor(c.req.url, c.req.header()),
		})
	} catch (err) {
		logger.warn('Apple sign-in failed at the code exchange', {
			error: err instanceof Error ? err.message : 'unknown',
		})
		return toLogin('failed')
	}

	const identity = {
		provider: 'apple' as const,
		providerUserId: profile.subject,
		email: profile.email,
		emailVerified: profile.emailVerified,
	}
	// A relay address is a real sign-in email for a new account, but it must never join an account
	// that already holds the same address, so the lookup by email does not see it. A person already
	// linked by Apple's user id is still found first.
	const resolution = await resolveProviderIdentity(db, {
		...identity,
		email: profile.isPrivateRelay ? null : identity.email,
	})

	if (resolution.outcome === 'refused') return toLogin(resolution.reason)

	if (resolution.outcome === 'new_account') {
		// An account made from an address Apple has not confirmed would let someone park on an
		// address that is not theirs, so a first-time person needs a confirmed email.
		if (!profile.email || !profile.emailVerified) return toLogin('email_unverified')
		// Apple sends the name once, on the first sign-in, so it is kept now and never asked again.
		const appleName = parseAppleUserField(form.user)
		const emailName = profile.isPrivateRelay ? undefined : profile.email.split('@')[0]
		setSocialPending(c, {
			kind: 'signup',
			provider: 'apple',
			identity,
			name: appleName ?? emailName ?? 'New user',
			redirect: bound.redirect,
			expiresAt: Date.now() + SOCIAL_SIGNUP_TTL_MS,
		})
	} else {
		setSocialPending(c, {
			kind: 'login',
			provider: 'apple',
			actorId: resolution.actorId,
			redirect: bound.redirect,
			expiresAt: Date.now() + SOCIAL_LOGIN_TTL_MS,
		})
	}
	return c.redirect(`${webBaseUrl()}/auth/complete`, 303)
})

export default app
