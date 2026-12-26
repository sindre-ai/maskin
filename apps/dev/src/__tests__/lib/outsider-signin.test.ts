import '../../lib/prospekt'
import {
	OUTSIDER_VERIFY_TTL_MS,
	buildOutsiderVerifyUrl,
	isOutsiderSigninEnabled,
	outsiderSigninAvailable,
	signOutsiderVerifyToken,
	verifyOutsiderToken,
} from '@prospekt/api/outsider-signin'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const SECRET = 'outsider-test-secret-0123456789abcdef-0123'
const ACTOR = '3f1c5c3e-2f0a-4c43-9d1b-6a0e8d9a1b11'
const OTHER = '9a7d2f10-5b11-4e0a-8c55-1d2e3f4a5b6c'
const EMAIL = 'new.person@example.com'

beforeEach(() => {
	vi.stubEnv('EMAIL_STOP_LINK_SECRET', SECRET)
})
afterEach(() => {
	vi.unstubAllEnvs()
})

describe('isOutsiderSigninEnabled', () => {
	it.each([
		[undefined, false],
		['', false],
		['false', false],
		['yes', false],
		['true', true],
		[' TRUE ', true],
		['1', true],
	])('reads %j as %s', (raw, expected) => {
		expect(isOutsiderSigninEnabled(raw)).toBe(expected)
	})
})

describe('outsiderSigninAvailable', () => {
	it('needs both the Claude sign-in switch and this setting', () => {
		vi.stubEnv('MASKIN_MCP_OAUTH_ENABLED', 'true')
		vi.stubEnv('MASKIN_OUTSIDER_ACCESS_ENABLED', '')
		expect(outsiderSigninAvailable()).toBe(false)
		vi.stubEnv('MASKIN_OUTSIDER_ACCESS_ENABLED', 'true')
		expect(outsiderSigninAvailable()).toBe(true)
		vi.stubEnv('MASKIN_MCP_OAUTH_ENABLED', '')
		expect(outsiderSigninAvailable()).toBe(false)
	})

	it('acts as off when the link secret is not set, with no unsigned fallback', () => {
		vi.stubEnv('MASKIN_MCP_OAUTH_ENABLED', 'true')
		vi.stubEnv('MASKIN_OUTSIDER_ACCESS_ENABLED', 'true')
		expect(outsiderSigninAvailable()).toBe(true)
		vi.stubEnv('EMAIL_STOP_LINK_SECRET', '')
		expect(outsiderSigninAvailable()).toBe(false)
		vi.stubEnv('EMAIL_STOP_LINK_SECRET', 'too-short')
		expect(outsiderSigninAvailable()).toBe(false)
	})
})

describe('verify token', () => {
	it('accepts a fresh token for the same account and address, ignoring address case', () => {
		const token = signOutsiderVerifyToken(ACTOR, EMAIL)
		expect(verifyOutsiderToken(token, EMAIL.toUpperCase())).toEqual({ ok: true, actorId: ACTOR })
	})

	it('refuses an expired token', () => {
		const token = signOutsiderVerifyToken(ACTOR, EMAIL, 1_000)
		expect(verifyOutsiderToken(token, EMAIL, 1_000 + OUTSIDER_VERIFY_TTL_MS)).toEqual({
			ok: false,
			reason: 'expired',
		})
	})

	it('refuses the token once the account address has changed', () => {
		const token = signOutsiderVerifyToken(ACTOR, EMAIL)
		expect(verifyOutsiderToken(token, 'other@example.com')).toEqual({
			ok: false,
			reason: 'invalid',
		})
	})

	it('refuses a token whose account id was swapped', () => {
		const [, expiry, sig] = signOutsiderVerifyToken(ACTOR, EMAIL).split('.')
		expect(verifyOutsiderToken(`${OTHER}.${expiry}.${sig}`, EMAIL).ok).toBe(false)
	})

	it('refuses a stop-email token, which signs a different purpose', async () => {
		const { signEmailStopToken } = await import('../../lib/email-stop-token')
		expect(verifyOutsiderToken(signEmailStopToken(ACTOR), EMAIL).ok).toBe(false)
	})

	it('is refused by the stop-email and pick-dismiss checks', async () => {
		const { verifyEmailStopToken } = await import('../../lib/email-stop-token')
		const { verifyEmailPickToken } = await import('../../lib/email-pick-token')
		const token = signOutsiderVerifyToken(ACTOR, EMAIL)
		expect(verifyEmailStopToken(token).ok).toBe(false)
		expect(verifyEmailPickToken(token).ok).toBe(false)
		expect(verifyEmailStopToken(`${token}.x`).ok).toBe(false)
	})

	it('refuses a pick-dismiss token', async () => {
		const { signEmailPickToken } = await import('../../lib/email-pick-token')
		expect(verifyOutsiderToken(signEmailPickToken(ACTOR, OTHER), EMAIL).ok).toBe(false)
	})

	it.each(['', 'abc', 'a.b', `${ACTOR}.999999999999.`, `${ACTOR}.notnumber.sig`])(
		'refuses the malformed token %j',
		(token) => {
			expect(verifyOutsiderToken(token, EMAIL).ok).toBe(false)
		},
	)

	it('refuses everything without a secret', () => {
		const token = signOutsiderVerifyToken(ACTOR, EMAIL)
		vi.stubEnv('EMAIL_STOP_LINK_SECRET', '')
		expect(verifyOutsiderToken(token, EMAIL)).toEqual({ ok: false, reason: 'unconfigured' })
		expect(() => signOutsiderVerifyToken(ACTOR, EMAIL)).toThrow()
	})
})

describe('buildOutsiderVerifyUrl', () => {
	const request = {
		clientId: 'https://claude.ai/oauth/mcp-oauth-client-metadata',
		redirectUri: 'https://claude.ai/api/mcp/auth_callback',
		codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
		state: 'state-abcdef123456',
		resource: 'https://maskin.test/mcp',
	}

	it('returns to the consent page with the checked request and the token', () => {
		vi.stubEnv('APP_URL', 'https://maskin.test/')
		const url = new URL(buildOutsiderVerifyUrl(request, 'tok') as string)
		expect(url.origin + url.pathname).toBe('https://maskin.test/oauth/authorize')
		expect(url.searchParams.get('verify')).toBe('tok')
		expect(url.searchParams.get('code_challenge_method')).toBe('S256')
		expect(url.searchParams.get('redirect_uri')).toBe(request.redirectUri)
	})

	it('never builds a localhost link when mail is configured but APP_URL is not', () => {
		vi.stubEnv('APP_URL', '')
		vi.stubEnv('RESEND_API_KEY', 're_test')
		expect(buildOutsiderVerifyUrl(request, 'tok')).toBeNull()
	})
})
