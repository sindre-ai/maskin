import { describe, expect, it } from 'vitest'
import {
	MicrosoftSignInError,
	buildMicrosoftAuthorizationUrl,
	getMicrosoftSignInCredentials,
	parseMicrosoftIdToken,
} from '../../lib/microsoft-sign-in'

const CLIENT_ID = '11111111-2222-3333-4444-555555555555'
const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const OID = '12345678-1234-1234-1234-123456789abc'
const NOW = 1_800_000_000_000

function token(claims: Record<string, unknown>) {
	const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
	const payload = {
		iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
		aud: CLIENT_ID,
		tid: TENANT,
		oid: OID,
		exp: NOW / 1000 + 600,
		...claims,
	}
	return `${b64({ alg: 'RS256' })}.${b64(payload)}.sig`
}

describe('parseMicrosoftIdToken', () => {
	it('keys the person on tenant plus object id, lower-cased', () => {
		const profile = parseMicrosoftIdToken(
			token({
				tid: TENANT.toUpperCase(),
				iss: `https://login.microsoftonline.com/${TENANT.toUpperCase()}/v2.0`,
			}),
			CLIENT_ID,
			NOW,
		)
		expect(profile.subject).toBe(`${TENANT}:${OID}`)
	})

	it('counts the email as confirmed only when xms_edov says so', () => {
		const at = (claims: Record<string, unknown>) =>
			parseMicrosoftIdToken(token({ email: 'a@b.test', ...claims }), CLIENT_ID, NOW).emailVerified
		expect(at({ xms_edov: true })).toBe(true)
		expect(at({ xms_edov: '1' })).toBe(true)
		expect(at({ xms_edov: false })).toBe(false)
		expect(at({})).toBe(false)
		// Claims other providers use, or that Microsoft marks as unreliable, prove nothing.
		expect(at({ email_verified: true })).toBe(false)
		expect(at({ verified_primary_email: ['a@b.test'] })).toBe(false)
	})

	it('refuses a token for another tenant issuer, another client, an old token or no object id', () => {
		const bad = (claims: Record<string, unknown>) =>
			expect(() => parseMicrosoftIdToken(token(claims), CLIENT_ID, NOW)).toThrow(
				MicrosoftSignInError,
			)
		bad({ iss: 'https://login.microsoftonline.com/99999999-8888-7777-6666-555555555555/v2.0' })
		bad({ iss: 'https://accounts.google.com' })
		bad({ aud: 'someone-else' })
		bad({ exp: NOW / 1000 - 1 })
		bad({ oid: undefined })
		bad({ tid: 'not-a-guid' })
	})
})

describe('microsoft sign-in settings and URL', () => {
	it('has no credentials until both are set', () => {
		expect(getMicrosoftSignInCredentials({ MICROSOFT_SIGNIN_CLIENT_ID: 'x' })).toBeNull()
		expect(
			getMicrosoftSignInCredentials({
				MICROSOFT_SIGNIN_CLIENT_ID: ' x ',
				MICROSOFT_SIGNIN_CLIENT_SECRET: 'y',
			}),
		).toEqual({ clientId: 'x', clientSecret: 'y' })
	})

	it('asks for the basic identity scopes with PKCE', () => {
		const url = new URL(
			buildMicrosoftAuthorizationUrl({
				clientId: CLIENT_ID,
				redirectUri: 'https://api.test/api/auth/microsoft/callback',
				state: 's',
				codeVerifier: 'v'.repeat(43),
			}),
		)
		expect(url.searchParams.get('scope')).toBe('openid email profile')
		expect(url.searchParams.get('code_challenge_method')).toBe('S256')
		expect(url.searchParams.get('response_type')).toBe('code')
	})
})
