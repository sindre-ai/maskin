import { createHash } from 'node:crypto'
import { actorIdentities, actors, apiKeys, workspaceMembers } from '@maskin/db/schema'
import { and, eq, isNull } from 'drizzle-orm'
import { afterEach, beforeEach, vi } from 'vitest'
import { _resetFeatureFlagConfig } from '../../lib/feature-flags'
import { insertActor } from '../factories'
import { createIntegrationApp, db } from './global-setup'

// The sign-in count goes to PostHog; the mock makes it observable without an HTTP request.
const { capturePosthogMock } = vi.hoisted(() => ({
	capturePosthogMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: capturePosthogMock }))

const { default: microsoftRoutes } = await import('../../routes/auth-microsoft')
const { default: socialRoutes } = await import('../../routes/auth-social')

const CLIENT_ID = '11111111-2222-3333-4444-555555555555'
const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const FRONTEND = 'https://app.test'

function app() {
	return createIntegrationApp(
		{ path: '/api/auth', module: microsoftRoutes },
		{ path: '/api/auth', module: socialRoutes },
	)
}

function b64(obj: unknown) {
	return Buffer.from(JSON.stringify(obj)).toString('base64url')
}

/** The code is the claims, so each test says who Microsoft "returns". */
function codeFor(claims: Record<string, unknown>) {
	return b64(claims)
}

let tokenRequests: URLSearchParams[] = []

/**
 * A fake Microsoft at the network edge: only the token endpoint is faked, the real routes, the real
 * identity lookup and real Postgres run. Any other outbound URL fails the test.
 */
function stubMicrosoftTokenEndpoint() {
	tokenRequests = []
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input)
			if (url !== 'https://login.microsoftonline.com/common/oauth2/v2.0/token')
				throw new Error(`Unexpected fetch: ${url}`)
			const form = new URLSearchParams(String(init?.body))
			tokenRequests.push(form)
			if (form.get('client_secret') !== 'test-secret') {
				return new Response('{"error":"invalid_client"}', { status: 401 })
			}
			let claims: Record<string, unknown>
			try {
				claims = JSON.parse(Buffer.from(form.get('code') ?? '', 'base64url').toString())
			} catch {
				return new Response('{"error":"invalid_grant"}', { status: 400 })
			}
			const payload = {
				iss: `https://login.microsoftonline.com/${String(claims.tid ?? TENANT)}/v2.0`,
				aud: CLIENT_ID,
				tid: TENANT,
				exp: Math.floor(Date.now() / 1000) + 3600,
				...claims,
			}
			return new Response(
				JSON.stringify({ id_token: `${b64({ alg: 'RS256' })}.${b64(payload)}.sig` }),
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

async function start(jar: Map<string, string>, query = '') {
	const res = await app().request(`/api/auth/microsoft/start${query}`)
	cookiesFrom(res, jar)
	const location = new URL(res.headers.get('location') ?? 'http://none')
	return { res, location, state: location.searchParams.get('state') ?? '' }
}

async function callback(jar: Map<string, string>, claims: Record<string, unknown>, state: string) {
	const res = await app().request(
		`/api/auth/microsoft/callback?code=${codeFor(claims)}&state=${encodeURIComponent(state)}`,
		{ headers: cookieHeader(jar) },
	)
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

async function signInVia(claims: Record<string, unknown>) {
	const jar = new Map<string, string>()
	const { state } = await start(jar)
	const res = await callback(jar, claims, state)
	return { jar, res }
}

const uniq = () => Math.random().toString(36).slice(2, 10)
const guid = () => crypto.randomUUID()

describe('Continue with Microsoft', () => {
	beforeEach(() => {
		capturePosthogMock.mockClear()
		vi.stubEnv('MICROSOFT_SIGNIN_CLIENT_ID', CLIENT_ID)
		vi.stubEnv('MICROSOFT_SIGNIN_CLIENT_SECRET', 'test-secret')
		vi.stubEnv('FF_SIGNUP_FEATURES', 'microsoft-sign-in')
		vi.stubEnv('FRONTEND_URL', FRONTEND)
		vi.stubEnv('CORS_ORIGIN', 'https://api.test')
		_resetFeatureFlagConfig()
		stubMicrosoftTokenEndpoint()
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
			const config = await app().request('/api/auth/microsoft/config')
			expect(await config.json()).toEqual({ enabled: false })
			expect((await app().request('/api/auth/microsoft/start')).status).toBe(404)
			expect((await app().request('/api/auth/microsoft/callback?code=x&state=y')).status).toBe(404)
		})

		it('says not enabled while the Microsoft client is missing from settings', async () => {
			vi.stubEnv('MICROSOFT_SIGNIN_CLIENT_SECRET', '')
			const config = await app().request('/api/auth/microsoft/config')
			expect(await config.json()).toEqual({ enabled: false })
		})
	})

	describe('starting', () => {
		it('sends the browser to Microsoft with PKCE and a state bound to a cookie', async () => {
			const jar = new Map<string, string>()
			const { res, location } = await start(jar, '?redirect=/oauth/authorize%3Fa%3D1')
			expect(res.status).toBe(302)
			expect(location.origin + location.pathname).toBe(
				'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
			)
			expect(location.searchParams.get('client_id')).toBe(CLIENT_ID)
			expect(location.searchParams.get('code_challenge_method')).toBe('S256')
			expect(location.searchParams.get('scope')).toBe('openid email profile')
			expect(location.searchParams.get('redirect_uri')).toBe(
				'https://api.test/api/auth/microsoft/callback',
			)
			expect(location.searchParams.get('state')?.length).toBeGreaterThan(20)
			expect(jar.has('maskin_microsoft_oauth')).toBe(true)
			const setCookie = res.headers.getSetCookie().join(';')
			expect(setCookie).toMatch(/HttpOnly/i)
			expect(setCookie).toMatch(/SameSite=Lax/i)
		})

		it('drops a redirect that is not a path inside the app', async () => {
			const jar = new Map<string, string>()
			const { state } = await start(jar, '?redirect=//evil.example/x')
			const res = await callback(
				jar,
				{ oid: guid(), email: `${uniq()}@e.test`, xms_edov: true },
				state,
			)
			expect(res.status).toBe(302)
			const pending = await app().request('/api/auth/social/pending', {
				headers: cookieHeader(jar),
			})
			expect(await pending.json()).not.toHaveProperty('redirect')
		})
	})

	describe('the one-time state', () => {
		it('refuses a callback whose state is wrong', async () => {
			const jar = new Map<string, string>()
			await start(jar)
			const res = await callback(
				jar,
				{ oid: guid(), email: 'x@e.test', xms_edov: true },
				'not-the-state',
			)
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=expired`)
			expect(jar.has('maskin_social_pending')).toBe(false)
			expect(tokenRequests).toHaveLength(0)
		})

		it('refuses a callback from a browser that did not start the flow', async () => {
			const starter = new Map<string, string>()
			const { state } = await start(starter)
			const res = await callback(
				new Map(),
				{ oid: guid(), email: 'x@e.test', xms_edov: true },
				state,
			)
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=expired`)
			expect(tokenRequests).toHaveLength(0)
		})

		it('spends the state on the first callback, so a replay is refused', async () => {
			const jar = new Map<string, string>()
			const { state } = await start(jar)
			const claims = { oid: guid(), email: `${uniq()}@e.test`, xms_edov: true }
			const first = await callback(jar, claims, state)
			expect(first.headers.get('location')).toBe(`${FRONTEND}/auth/complete`)
			expect(jar.has('maskin_microsoft_oauth')).toBe(false)
			const replay = await callback(jar, claims, state)
			expect(replay.headers.get('location')).toBe(`${FRONTEND}/login?social_error=expired`)
			expect(tokenRequests).toHaveLength(1)
		})

		it('sends the PKCE verifier that matches the challenge Microsoft was given', async () => {
			const jar = new Map<string, string>()
			const { location, state } = await start(jar)
			await callback(jar, { oid: guid(), email: `${uniq()}@e.test`, xms_edov: true }, state)
			const form = tokenRequests[0]
			const verifier = form?.get('code_verifier') ?? ''
			expect(createHash('sha256').update(verifier).digest('base64url')).toBe(
				location.searchParams.get('code_challenge'),
			)
			expect(form?.get('redirect_uri')).toBe('https://api.test/api/auth/microsoft/callback')
		})

		it('reports a cancelled consent screen plainly', async () => {
			const jar = new Map<string, string>()
			const { state } = await start(jar)
			const res = await app().request(
				`/api/auth/microsoft/callback?error=access_denied&state=${encodeURIComponent(state)}`,
				{ headers: cookieHeader(jar) },
			)
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=denied`)
		})

		it('reports a refused code exchange', async () => {
			const jar = new Map<string, string>()
			const { state } = await start(jar)
			const res = await app().request(
				`/api/auth/microsoft/callback?code=garbage&state=${encodeURIComponent(state)}`,
				{ headers: cookieHeader(jar) },
			)
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=failed`)
		})
	})

	describe('a first-time person', () => {
		it('answers one short step, then gets an account and a workspace', async () => {
			const oid = guid()
			const email = `New.${uniq()}@Example.com`
			const { jar, res } = await signInVia({ oid, email, xms_edov: true, name: 'New Person' })
			expect(res.headers.get('location')).toBe(`${FRONTEND}/auth/complete`)

			const pending = await app().request('/api/auth/social/pending', {
				headers: cookieHeader(jar),
			})
			expect(await pending.json()).toEqual({
				kind: 'signup',
				provider: 'microsoft',
				name: 'New Person',
			})

			// Nothing exists yet, and the missing step does not spend the sign-in.
			const early = await complete(jar, {})
			expect(early.status).toBe(400)
			expect(
				await db.select().from(actors).where(eq(actors.email, email.toLowerCase())),
			).toHaveLength(0)

			const done = await complete(jar, { organization: 'Acme', role: 'CTO' })
			expect(done.status).toBe(201)
			const body = (await done.json()) as {
				id: string
				email: string
				api_key: string
				workspace_id?: string
			}
			expect(body.email).toBe(email.toLowerCase())
			expect(body.api_key.startsWith('ank_')).toBe(true)
			expect(body).not.toHaveProperty('password_hash')

			const [actor] = await db.select().from(actors).where(eq(actors.id, body.id))
			expect(actor?.passwordHash).toBeNull()
			const [identity] = await db
				.select()
				.from(actorIdentities)
				.where(eq(actorIdentities.actorId, body.id))
			expect(identity).toMatchObject({
				provider: 'microsoft',
				providerUserId: `${TENANT}:${oid}`,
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
				method: 'microsoft',
			})
			const sent = capturePosthogMock.mock.calls
				.map(([, , props]) => JSON.stringify(props ?? {}))
				.join()
			expect(sent).not.toContain(email.toLowerCase())

			// The sign-in is spent: the same cookie cannot finish it twice.
			expect(jar.has('maskin_social_pending')).toBe(false)
			expect((await complete(jar, { organization: 'Acme', role: 'CTO' })).status).toBe(400)
		})

		it('is refused when Microsoft has not confirmed the email, and no account is made', async () => {
			const email = `${uniq()}@example.com`
			const { jar, res } = await signInVia({ oid: guid(), email, xms_edov: false })
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=email_unverified`)
			expect(jar.has('maskin_social_pending')).toBe(false)
			expect(await db.select().from(actors).where(eq(actors.email, email))).toHaveLength(0)
		})

		it('rejects a damaged sign-in cookie', async () => {
			const jar = new Map([['maskin_social_pending', 'not-a-sealed-value']])
			expect((await complete(jar, { organization: 'A', role: 'B' })).status).toBe(400)
		})
	})

	describe('a returning person', () => {
		it('is found by Microsoft user id, even when the email on Microsoft changed', async () => {
			const oid = guid()
			const first = await signInVia({ oid, email: `${uniq()}@example.com`, xms_edov: true })
			const created = (await (
				await complete(first.jar, { organization: 'A', role: 'B' })
			).json()) as { id: string }

			capturePosthogMock.mockClear()
			const again = await signInVia({
				oid,
				email: `moved-${uniq()}@example.com`,
				xms_edov: true,
			})
			expect(again.res.headers.get('location')).toBe(`${FRONTEND}/auth/complete`)
			const pending = await app().request('/api/auth/social/pending', {
				headers: cookieHeader(again.jar),
			})
			expect(await pending.json()).toEqual({ kind: 'login', provider: 'microsoft' })

			const done = await complete(again.jar)
			expect(done.status).toBe(200)
			const body = (await done.json()) as { id: string; api_key: string }
			expect(body.id).toBe(created.id)
			expect(capturePosthogMock).toHaveBeenCalledWith('auth_completed', created.id, {
				kind: 'login',
				method: 'microsoft',
			})
			const keys = await db
				.select()
				.from(apiKeys)
				.where(
					and(
						eq(apiKeys.actorId, created.id),
						eq(apiKeys.kind, 'login'),
						isNull(apiKeys.revokedAt),
					),
				)
			expect(keys.length).toBeGreaterThan(0)
			expect(await db.select().from(actors).where(eq(actors.id, created.id))).toHaveLength(1)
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
				oid: guid(),
				email: email.toUpperCase(),
				xms_edov: true,
			})
			const done = await complete(jar)
			expect(done.status).toBe(200)
			expect(((await done.json()) as { id: string }).id).toBe(existing.id)

			const identities = await db
				.select()
				.from(actorIdentities)
				.where(eq(actorIdentities.actorId, existing.id))
			expect(identities).toHaveLength(2)
			// The old password-era login key was revoked by the join; only the new one is live.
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
			expect(
				await db.select().from(actors).where(eq(actors.email, email.toLowerCase())),
			).toHaveLength(1)
		})

		it('is refused while the email of an existing account is not proven, and nothing changes', async () => {
			const email = `${uniq()}@example.com`
			const existing = await insertActor(db, { email, type: 'human', passwordHash: 'x' })
			const { jar, res } = await signInVia({ oid: guid(), email, xms_edov: true })
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=email_not_proven`)
			expect(jar.has('maskin_social_pending')).toBe(false)
			expect(
				await db.select().from(actorIdentities).where(eq(actorIdentities.actorId, existing.id)),
			).toHaveLength(0)
			const [after] = await db.select().from(actors).where(eq(actors.id, existing.id))
			expect(after?.passwordHash).toBe('x')
			expect(await db.select().from(actors).where(eq(actors.email, email))).toHaveLength(1)
		})

		it('is refused when Microsoft has not confirmed the email of an existing account', async () => {
			const email = `${uniq()}@example.com`
			const existing = await insertActor(db, { email, type: 'human' })
			const { jar, res } = await signInVia({ oid: guid(), email, xms_edov: false })
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=email_unverified`)
			expect(jar.has('maskin_social_pending')).toBe(false)
			expect(
				await db.select().from(actorIdentities).where(eq(actorIdentities.actorId, existing.id)),
			).toHaveLength(0)
		})

		it('never makes a second account for one email', async () => {
			const email = `${uniq()}@example.com`
			const first = await signInVia({ oid: guid(), email, xms_edov: true })
			await complete(first.jar, { organization: 'A', role: 'B' })
			// A different Microsoft user claims the same address: the account already has a Microsoft identity.
			const second = await signInVia({ oid: guid(), email, xms_edov: true })
			expect(second.res.headers.get('location')).toBe(
				`${FRONTEND}/login?social_error=provider_already_linked`,
			)
			expect(await db.select().from(actors).where(eq(actors.email, email))).toHaveLength(1)
		})
	})
	describe('what Microsoft says about the email', () => {
		it('does not count a plain email claim as confirmed, whatever else the token carries', async () => {
			const email = `${uniq()}@example.com`
			// No xms_edov at all, and a Google-style email_verified that Microsoft never sends.
			const { jar, res } = await signInVia({ oid: guid(), email, email_verified: true })
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=email_unverified`)
			expect(jar.has('maskin_social_pending')).toBe(false)
			expect(await db.select().from(actors).where(eq(actors.email, email))).toHaveLength(0)
		})

		it('does not join an existing account by an unconfirmed email, and makes no second account', async () => {
			const email = `${uniq()}@example.com`
			const existing = await insertActor(db, { email, type: 'human' })
			const { res } = await signInVia({ oid: guid(), email })
			expect(res.headers.get('location')).toBe(`${FRONTEND}/login?social_error=email_unverified`)
			expect(
				await db.select().from(actorIdentities).where(eq(actorIdentities.actorId, existing.id)),
			).toHaveLength(0)
			expect(await db.select().from(actors).where(eq(actors.email, email))).toHaveLength(1)
		})

		it('keys the identity on tenant plus user id: the same user id in another tenant is another person', async () => {
			const oid = guid()
			const otherTenant = '99999999-8888-7777-6666-555555555555'
			const first = await signInVia({ oid, email: `${uniq()}@example.com`, xms_edov: true })
			await complete(first.jar, { organization: 'A', role: 'B' })
			const second = await signInVia({
				oid,
				tid: otherTenant,
				email: `${uniq()}@example.com`,
				xms_edov: true,
			})
			const pending = await app().request('/api/auth/social/pending', {
				headers: cookieHeader(second.jar),
			})
			expect((await pending.json()) as { kind: string }).toMatchObject({ kind: 'signup' })
			const rows = await db
				.select()
				.from(actorIdentities)
				.where(eq(actorIdentities.provider, 'microsoft'))
			expect(rows.filter((r) => r.providerUserId === `${TENANT}:${oid}`)).toHaveLength(1)
		})
	})
})
