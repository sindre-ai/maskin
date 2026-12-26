import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { actorIdentities, actors, apiKeys, workspaceMembers } from '@maskin/db/schema'
import { and, eq, isNull } from 'drizzle-orm'
import { afterEach, beforeEach, vi } from 'vitest'
import { createAppleClientSecret, parseAppleUserField } from '../../lib/apple-sign-in'
import { _resetFeatureFlagConfig } from '../../lib/feature-flags'
import { insertActor } from '../factories'
import { createIntegrationApp, db } from './global-setup'

// The sign-in count goes to PostHog; the mock makes it observable without an HTTP request.
const { capturePosthogMock } = vi.hoisted(() => ({
	capturePosthogMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: capturePosthogMock }))

const { default: appleRoutes } = await import('../../routes/auth-apple')
const { default: socialRoutes } = await import('../../routes/auth-social')

const SERVICES_ID = 'com.example.web'
const TEAM_ID = 'TEAM123456'
const KEY_ID = 'KEY1234567'
const FRONTEND = 'https://app.test'
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const PRIVATE_KEY_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

function app() {
	return createIntegrationApp(
		{ path: '/api/auth', module: appleRoutes },
		{ path: '/api/auth', module: socialRoutes },
	)
}

function b64(obj: unknown) {
	return Buffer.from(JSON.stringify(obj)).toString('base64url')
}

let tokenRequests: URLSearchParams[] = []

/**
 * A fake Apple at the network edge: only the token endpoint is faked, the real routes, the real
 * identity lookup and real Postgres run. It checks the client secret the way Apple does (ES256
 * signature against the public half of the key, issuer, subject, audience). Any other outbound
 * URL fails the test. The code is the claims, so each test says who Apple "returns".
 */
function stubAppleTokenEndpoint() {
	tokenRequests = []
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input)
			if (url !== 'https://appleid.apple.com/auth/token')
				throw new Error(`Unexpected fetch: ${url}`)
			const form = new URLSearchParams(String(init?.body))
			tokenRequests.push(form)
			const [header = '', payload = '', signature = ''] = (form.get('client_secret') ?? '').split(
				'.',
			)
			const signed = verify(
				'sha256',
				Buffer.from(`${header}.${payload}`),
				{ key: publicKey, dsaEncoding: 'ieee-p1363' },
				Buffer.from(signature, 'base64url'),
			)
			const secretClaims = JSON.parse(Buffer.from(payload, 'base64url').toString() || '{}')
			const secretHeader = JSON.parse(Buffer.from(header, 'base64url').toString() || '{}')
			if (
				!signed ||
				secretHeader.kid !== KEY_ID ||
				secretClaims.iss !== TEAM_ID ||
				secretClaims.sub !== SERVICES_ID ||
				secretClaims.aud !== 'https://appleid.apple.com' ||
				secretClaims.exp * 1000 <= Date.now() ||
				form.get('client_id') !== SERVICES_ID
			) {
				return new Response('{"error":"invalid_client"}', { status: 401 })
			}
			let claims: Record<string, unknown>
			try {
				claims = JSON.parse(Buffer.from(form.get('code') ?? '', 'base64url').toString())
			} catch {
				return new Response('{"error":"invalid_grant"}', { status: 400 })
			}
			const idPayload = {
				iss: 'https://appleid.apple.com',
				aud: SERVICES_ID,
				exp: Math.floor(Date.now() / 1000) + 3600,
				...claims,
			}
			return new Response(
				JSON.stringify({ id_token: `${b64({ alg: 'RS256' })}.${b64(idPayload)}.sig` }),
				{ headers: { 'content-type': 'application/json' } },
			)
		}),
	)
}

/** name=value pairs a browser would send back, from a response's Set-Cookie headers. */
function cookiesFrom(res: Response, jar: Map<string, string> = new Map()) {
	for (const line of res.headers.getSetCookie()) {
		const [pair = ''] = line.split(';')
		const eq = pair.indexOf('=')
		const name = pair.slice(0, eq)
		const value = pair.slice(eq + 1)
		// A deleted cookie (Max-Age=0) is what a browser drops.
		if (/max-age=0/i.test(line) || value === '') jar.delete(name)
		else jar.set(name, value)
	}
	return jar
}

function cookieHeader(jar: Map<string, string>) {
	return { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') }
}

async function start(jar: Map<string, string>, query = '', headers: Record<string, string> = {}) {
	const res = await app().request(`/api/auth/apple/start${query}`, { headers })
	cookiesFrom(res, jar)
	const location = new URL(res.headers.get('location') ?? 'http://none')
	return {
		res,
		location,
		state: location.searchParams.get('state') ?? '',
		nonce: location.searchParams.get('nonce') ?? '',
	}
}

/** What Apple's page does: a form POST from another site back to the callback. */
async function callback(
	jar: Map<string, string>,
	form: { claims?: Record<string, unknown>; state: string; nonce?: string; user?: unknown } & {
		extra?: Record<string, string>
	},
) {
	const body = new URLSearchParams({ state: form.state, ...form.extra })
	if (form.claims) body.set('code', b64({ nonce: form.nonce, ...form.claims }))
	if (form.user !== undefined) body.set('user', JSON.stringify(form.user))
	const res = await app().request('/api/auth/apple/callback', {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded', ...cookieHeader(jar) },
		body,
	})
	cookiesFrom(res, jar)
	return res
}

// Reads the response cookies back into the jar, as a browser does: a finished sign-in clears
// the pending cookie.
async function complete(jar: Map<string, string>, body: Record<string, unknown> = {}) {
	const res = await app().request('/api/auth/social/complete', {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...cookieHeader(jar) },
		body: JSON.stringify(body),
	})
	cookiesFrom(res, jar)
	return res
}

async function signInVia(claims: Record<string, unknown>, user?: unknown) {
	const jar = new Map<string, string>()
	const { state, nonce } = await start(jar)
	const res = await callback(jar, { claims, state, nonce, user })
	return { jar, res }
}

const uniq = () => Math.random().toString(36).slice(2, 10)

describe('the client secret', () => {
	it('is an ES256 token for the team, made from the Services ID and key', () => {
		const secret = createAppleClientSecret(
			{ servicesId: SERVICES_ID, teamId: TEAM_ID, keyId: KEY_ID, privateKey: PRIVATE_KEY_PEM },
			Date.UTC(2026, 11, 25),
		)
		const [header = '', payload = '', signature = ''] = secret.split('.')
		expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
			alg: 'ES256',
			kid: KEY_ID,
			typ: 'JWT',
		})
		const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
		expect(claims).toMatchObject({
			iss: TEAM_ID,
			sub: SERVICES_ID,
			aud: 'https://appleid.apple.com',
		})
		expect(claims.exp - claims.iat).toBeLessThanOrEqual(15_777_000) // Apple's six month ceiling
		expect(
			verify(
				'sha256',
				Buffer.from(`${header}.${payload}`),
				{ key: publicKey, dsaEncoding: 'ieee-p1363' },
				Buffer.from(signature, 'base64url'),
			),
		).toBe(true)
	})
})

describe('the name Apple sends once', () => {
	it('is read from the user field and nothing else is trusted', () => {
		expect(
			parseAppleUserField(JSON.stringify({ name: { firstName: 'Ada', lastName: 'Lovelace' } })),
		).toBe('Ada Lovelace')
		expect(parseAppleUserField(JSON.stringify({ name: { firstName: ' Ada ' } }))).toBe('Ada')
		expect(parseAppleUserField(JSON.stringify({ email: 'a@b.c' }))).toBeNull()
		expect(parseAppleUserField('not json')).toBeNull()
		expect(parseAppleUserField(undefined)).toBeNull()
	})
})

describe('Continue with Apple', () => {
	beforeEach(() => {
		capturePosthogMock.mockClear()
		vi.stubEnv('APPLE_SIGNIN_SERVICES_ID', SERVICES_ID)
		vi.stubEnv('APPLE_SIGNIN_TEAM_ID', TEAM_ID)
		vi.stubEnv('APPLE_SIGNIN_KEY_ID', KEY_ID)
		// A key pasted into one line of an env file carries its newlines as \n.
		vi.stubEnv('APPLE_SIGNIN_PRIVATE_KEY', PRIVATE_KEY_PEM.replace(/\n/g, '\\n'))
		vi.stubEnv('FF_SIGNUP_FEATURES', 'apple-sign-in')
		vi.stubEnv('FRONTEND_URL', FRONTEND)
		vi.stubEnv('CORS_ORIGIN', 'https://api.test')
		_resetFeatureFlagConfig()
		stubAppleTokenEndpoint()
	})
	afterEach(() => {
		vi.unstubAllEnvs()
		vi.unstubAllGlobals()
		_resetFeatureFlagConfig()
	})

	describe('while the flag is off', () => {
		it('says not enabled and refuses to start or finish', async () => {
			vi.stubEnv('FF_SIGNUP_FEATURES', '')
			_resetFeatureFlagConfig()
			const config = await app().request('/api/auth/apple/config')
			expect(await config.json()).toEqual({ enabled: false })
			expect((await app().request('/api/auth/apple/start')).status).toBe(404)
			const post = await app().request('/api/auth/apple/callback', {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: 'code=x&state=y',
			})
			expect(post.status).toBe(404)
		})

		it('says not enabled while any part of the key is missing from settings', async () => {
			vi.stubEnv('APPLE_SIGNIN_KEY_ID', '')
			const config = await app().request('/api/auth/apple/config')
			expect(await config.json()).toEqual({ enabled: false })
		})

		it('says enabled with the flag on and the key in settings', async () => {
			const config = await app().request('/api/auth/apple/config')
			expect(await config.json()).toEqual({ enabled: true })
		})
	})

	describe('starting', () => {
		it('sends the browser to Apple with a form post, a nonce and a state bound to a cookie', async () => {
			const jar = new Map<string, string>()
			const { res, location } = await start(jar, '?redirect=/oauth/authorize%3Fa%3D1')
			expect(res.status).toBe(302)
			expect(location.origin + location.pathname).toBe('https://appleid.apple.com/auth/authorize')
			expect(location.searchParams.get('client_id')).toBe(SERVICES_ID)
			expect(location.searchParams.get('response_mode')).toBe('form_post')
			expect(location.searchParams.get('scope')).toBe('name email')
			expect(location.searchParams.get('redirect_uri')).toBe(
				'https://api.test/api/auth/apple/callback',
			)
			expect(location.searchParams.get('state')?.length).toBeGreaterThan(20)
			expect(location.searchParams.get('nonce')?.length).toBeGreaterThan(20)
			expect(jar.has('maskin_apple_oauth')).toBe(true)
			expect(res.headers.getSetCookie().join(';')).toMatch(/HttpOnly/i)
		})

		it("lets the cookie travel with Apple's cross-site post on https", async () => {
			const https = await start(new Map(), '', { 'x-forwarded-proto': 'https' })
			const setCookie = https.res.headers.getSetCookie().join(';')
			expect(setCookie).toMatch(/SameSite=None/i)
			expect(setCookie).toMatch(/Secure/i)
			const http = await start(new Map(), '', { 'x-forwarded-proto': 'http' })
			expect(http.res.headers.getSetCookie().join(';')).toMatch(/SameSite=Lax/i)
		})

		it('drops a redirect that is not a path inside the app', async () => {
			const jar = new Map<string, string>()
			const { state, nonce } = await start(jar, '?redirect=//evil.example/x')
			await callback(jar, {
				claims: { sub: `a-${uniq()}`, email: `${uniq()}@e.test`, email_verified: 'true' },
				state,
				nonce,
			})
			const pending = await app().request('/api/auth/social/pending', {
				headers: cookieHeader(jar),
			})
			expect(await pending.json()).not.toHaveProperty('redirect')
		})
	})

	describe('the one-time state', () => {
		const claims = () => ({ sub: `a-${uniq()}`, email: `${uniq()}@e.test`, email_verified: 'true' })

		it('refuses a callback whose state is wrong', async () => {
			const jar = new Map<string, string>()
			const { nonce } = await start(jar)
			const res = await callback(jar, { claims: claims(), state: 'not-the-state', nonce })
			expect(res.status).toBe(303)
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=expired`)
			expect(jar.has('maskin_social_pending')).toBe(false)
			expect(tokenRequests).toHaveLength(0)
		})

		it('refuses a callback from a browser that did not start the flow', async () => {
			const { state, nonce } = await start(new Map())
			const res = await callback(new Map(), { claims: claims(), state, nonce })
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=expired`)
			expect(tokenRequests).toHaveLength(0)
		})

		it('spends the state on the first callback, so a replay is refused', async () => {
			const jar = new Map<string, string>()
			const { state, nonce } = await start(jar)
			const first = await callback(jar, { claims: claims(), state, nonce })
			expect(first.headers.get('location')).toBe(`${FRONTEND}/auth/complete`)
			expect(jar.has('maskin_apple_oauth')).toBe(false)
			const replay = await callback(jar, { claims: claims(), state, nonce })
			expect(replay.headers.get('location')).toBe(`${FRONTEND}/login?social_error=expired`)
			expect(tokenRequests).toHaveLength(1)
		})

		it('signs the client secret for the exchange and sends the redirect it started with', async () => {
			const jar = new Map<string, string>()
			const { state, nonce } = await start(jar)
			const res = await callback(jar, { claims: claims(), state, nonce })
			// The fake Apple answers 401 for any client secret that does not verify.
			expect(res.headers.get('location')).toBe(`${FRONTEND}/auth/complete`)
			expect(tokenRequests[0]?.get('redirect_uri')).toBe('https://api.test/api/auth/apple/callback')
			expect(tokenRequests[0]?.get('grant_type')).toBe('authorization_code')
		})

		it('refuses a token made for another request (wrong nonce)', async () => {
			const jar = new Map<string, string>()
			const { state } = await start(jar)
			const res = await callback(jar, { claims: claims(), state, nonce: 'someone-elses' })
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=failed`)
			expect(jar.has('maskin_social_pending')).toBe(false)
		})

		it('reports a cancelled consent screen plainly', async () => {
			const jar = new Map<string, string>()
			const { state } = await start(jar)
			const res = await callback(jar, { state, extra: { error: 'user_cancelled_authorize' } })
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=denied`)
		})

		it('reports a refused code exchange', async () => {
			const jar = new Map<string, string>()
			const { state } = await start(jar)
			const res = await callback(jar, { state, extra: { code: 'garbage' } })
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=failed`)
		})

		it('refuses a key Apple does not accept', async () => {
			vi.stubEnv('APPLE_SIGNIN_KEY_ID', 'OTHERKEY12')
			const jar = new Map<string, string>()
			const { state, nonce } = await start(jar)
			const res = await callback(jar, { claims: claims(), state, nonce })
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=failed`)
		})
	})

	describe('a first-time person', () => {
		it('answers one short step, then gets an account, a workspace and the name Apple sent once', async () => {
			const sub = `a-${uniq()}`
			const email = `New.${uniq()}@Example.com`
			const { jar, res } = await signInVia(
				{ sub, email, email_verified: 'true' },
				{ name: { firstName: 'Ada', lastName: 'Lovelace' }, email },
			)
			expect(res.headers.get('location')).toBe(`${FRONTEND}/auth/complete`)

			const pending = await app().request('/api/auth/social/pending', {
				headers: cookieHeader(jar),
			})
			expect(await pending.json()).toEqual({
				kind: 'signup',
				provider: 'apple',
				name: 'Ada Lovelace',
			})

			const early = await complete(jar, {})
			expect(early.status).toBe(400)
			expect(
				await db.select().from(actors).where(eq(actors.email, email.toLowerCase())),
			).toHaveLength(0)

			const done = await complete(jar, { organization: 'Acme', role: 'CTO' })
			expect(done.status).toBe(201)
			const body = (await done.json()) as {
				id: string
				name: string
				email: string
				api_key: string
				workspace_id?: string
			}
			expect(body.name).toBe('Ada Lovelace')
			expect(body.email).toBe(email.toLowerCase())
			expect(body.api_key.startsWith('ank_')).toBe(true)

			const [identity] = await db
				.select()
				.from(actorIdentities)
				.where(eq(actorIdentities.actorId, body.id))
			// The key is Apple's own user id, never the email.
			expect(identity).toMatchObject({
				provider: 'apple',
				providerUserId: sub,
				emailVerified: true,
			})
			expect(body.workspace_id).toBeTruthy()
			const members = await db
				.select()
				.from(workspaceMembers)
				.where(and(eq(workspaceMembers.actorId, body.id), eq(workspaceMembers.role, 'owner')))
			expect(members).toHaveLength(1)

			expect(capturePosthogMock).toHaveBeenCalledWith('auth_completed', body.id, {
				kind: 'signup',
				method: 'apple',
			})
			const sent = capturePosthogMock.mock.calls
				.map(([, , props]) => JSON.stringify(props ?? {}))
				.join()
			expect(sent).not.toContain(email.toLowerCase())

			expect(jar.has('maskin_social_pending')).toBe(false)
			expect((await complete(jar, { organization: 'Acme', role: 'CTO' })).status).toBe(400)
		})

		it('falls back to the start of the email when Apple sends no name', async () => {
			const { jar } = await signInVia({
				sub: `a-${uniq()}`,
				email: `grace.${uniq()}@example.com`,
				email_verified: true,
			})
			const pending = await app().request('/api/auth/social/pending', {
				headers: cookieHeader(jar),
			})
			expect(((await pending.json()) as { name: string }).name).toMatch(/^grace\./)
		})

		it('gets an account on a hidden relay address, and the name stays plain when none was sent', async () => {
			const relay = `${uniq()}@privaterelay.appleid.com`
			const { jar } = await signInVia({
				sub: `a-${uniq()}`,
				email: relay,
				email_verified: 'true',
				is_private_email: 'true',
			})
			const pending = await app().request('/api/auth/social/pending', {
				headers: cookieHeader(jar),
			})
			expect(((await pending.json()) as { name: string }).name).toBe('New user')
			const done = await complete(jar, { organization: 'Acme', role: 'CTO' })
			expect(done.status).toBe(201)
			expect(((await done.json()) as { email: string }).email).toBe(relay)
		})

		it('is refused when Apple has not confirmed the email, and no account is made', async () => {
			const email = `${uniq()}@example.com`
			const { jar, res } = await signInVia({ sub: `a-${uniq()}`, email, email_verified: 'false' })
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=email_unverified`)
			expect(jar.has('maskin_social_pending')).toBe(false)
			expect(await db.select().from(actors).where(eq(actors.email, email))).toHaveLength(0)
		})
	})

	describe('a returning person', () => {
		it('is found by Apple user id, even when the email Apple reports changed', async () => {
			const sub = `a-${uniq()}`
			const first = await signInVia({ sub, email: `${uniq()}@example.com`, email_verified: 'true' })
			const created = await complete(first.jar, { organization: 'A', role: 'B' })
			const { id } = (await created.json()) as { id: string }

			// Later sign-ins carry no name and may carry another email (or none at all).
			const again = await signInVia({ sub })
			expect(again.res.headers.get('location')).toBe(`${FRONTEND}/auth/complete`)
			const pending = await app().request('/api/auth/social/pending', {
				headers: cookieHeader(again.jar),
			})
			expect(await pending.json()).toEqual({ kind: 'login', provider: 'apple' })
			const done = await complete(again.jar)
			expect(done.status).toBe(200)
			expect(((await done.json()) as { id: string }).id).toBe(id)
			expect(capturePosthogMock).toHaveBeenCalledWith('auth_completed', id, {
				kind: 'login',
				method: 'apple',
			})
		})

		it('joins the account with the same verified email, and signs out whoever held the password', async () => {
			const email = `${uniq()}@example.com`
			const existing = await insertActor(db, { email, type: 'human' })
			// The owner proved the address once with an emailed link.
			await db.insert(actorIdentities).values({
				actorId: existing.id,
				provider: 'link',
				providerUserId: email,
				email,
				emailVerified: true,
			})
			await db.insert(apiKeys).values({
				actorId: existing.id,
				keyHash: createHash('sha256').update(`login-${existing.id}`).digest('hex'),
				last4: 'abcd',
				kind: 'login',
			})

			const { jar } = await signInVia({
				sub: `a-${uniq()}`,
				email: email.toUpperCase(),
				email_verified: 'true',
				is_private_email: 'false',
			})
			const done = await complete(jar)
			expect(done.status).toBe(200)
			expect(((await done.json()) as { id: string }).id).toBe(existing.id)
			const live = await db
				.select()
				.from(apiKeys)
				.where(
					and(
						eq(apiKeys.actorId, existing.id),
						eq(apiKeys.kind, 'login'),
						isNull(apiKeys.revokedAt),
					),
				)
			expect(live).toHaveLength(1)
			expect(live[0]?.keyHash).not.toBe(
				createHash('sha256').update(`login-${existing.id}`).digest('hex'),
			)
		})

		it('never joins an existing account through a relay address', async () => {
			const relay = `${uniq()}@privaterelay.appleid.com`
			const existing = await insertActor(db, { email: relay, type: 'human' })
			const { jar, res } = await signInVia({
				sub: `a-${uniq()}`,
				email: relay,
				email_verified: 'true',
				is_private_email: 'true',
			})
			// It is treated as a new person, and creating the account is then refused: the address is taken.
			expect(res.headers.get('location')).toBe(`${FRONTEND}/auth/complete`)
			const done = await complete(jar, { organization: 'A', role: 'B' })
			expect(done.status).toBe(409)
			expect(
				await db.select().from(actorIdentities).where(eq(actorIdentities.actorId, existing.id)),
			).toHaveLength(0)
			expect(await db.select().from(actors).where(eq(actors.email, relay))).toHaveLength(1)
		})

		it('is refused while the email of an existing account is not proven, and nothing changes', async () => {
			const email = `${uniq()}@example.com`
			const existing = await insertActor(db, { email, type: 'human', passwordHash: 'x' })
			const { jar, res } = await signInVia({
				sub: `a-${uniq()}`,
				email,
				email_verified: 'true',
				is_private_email: 'false',
			})
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=email_not_proven`)
			expect(jar.has('maskin_social_pending')).toBe(false)
			expect(
				await db.select().from(actorIdentities).where(eq(actorIdentities.actorId, existing.id)),
			).toHaveLength(0)
			const [after] = await db.select().from(actors).where(eq(actors.id, existing.id))
			expect(after?.passwordHash).toBe('x')
			expect(await db.select().from(actors).where(eq(actors.email, email))).toHaveLength(1)
		})

		it('is refused when Apple has not confirmed the email of an existing account', async () => {
			const email = `${uniq()}@example.com`
			const existing = await insertActor(db, { email, type: 'human' })
			const { jar, res } = await signInVia({
				sub: `a-${uniq()}`,
				email,
				email_verified: 'false',
			})
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=email_unverified`)
			expect(jar.has('maskin_social_pending')).toBe(false)
			expect(
				await db.select().from(actorIdentities).where(eq(actorIdentities.actorId, existing.id)),
			).toHaveLength(0)
		})
	})
})
