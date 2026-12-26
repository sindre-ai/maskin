import { randomUUID } from 'node:crypto'
import { hashPassword, validateApiKey } from '@maskin/auth'
import { actorIdentities, actors, passwordResetTokens } from '@maskin/db/schema'
import { and, eq, isNull } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { insertActor } from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
import { createIntegrationApp, db } from './global-setup'

// The route sends the mail without awaiting it. The send is mocked at the module boundary, so no
// Resend call is made and the link (and its token) can be read back.
const { sendSignInLinkEmailMock } = vi.hoisted(() => ({
	sendSignInLinkEmailMock: vi.fn().mockResolvedValue(true),
}))
vi.mock('@maskin/email', async (importOriginal) => ({
	...(await importOriginal<typeof import('@maskin/email')>()),
	sendSignInLinkEmail: sendSignInLinkEmailMock,
}))

// The flag is read through isSignupFlagEnabled; the test flips it directly.
const { flag } = vi.hoisted(() => ({ flag: { on: true } }))
vi.mock('../../lib/feature-flags', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/feature-flags')>()),
	isSignupFlagEnabled: () => flag.on,
}))

const { default: authRoutes, _resetPasswordResetLimiters } = await import('../../routes/auth')
const { createSignInLinkToken, SIGN_IN_LINK_TTL_MS } = await import('../../lib/sign-in-link')
const { createPasswordResetToken } = await import('../../lib/password-reset')

const uniqueEmail = () => `link-${randomUUID().slice(0, 8)}@example.com`

const app = () => createIntegrationApp({ path: '/api/auth', module: authRoutes as never })
const post = (path: string, body: unknown) =>
	app().request(jsonRequest('POST', `/api/auth${path}`, body))

/** The token in the newest link mailed to `to`, once the unawaited send has run. */
async function tokenSentTo(to: string): Promise<string> {
	let token = ''
	await vi.waitFor(() => {
		const call = sendSignInLinkEmailMock.mock.calls.map(([p]) => p).findLast((p) => p.to === to)
		expect(call).toBeDefined()
		token = new URL(call.signInUrl).searchParams.get('token') as string
	})
	return token
}

async function person(password: string | null = 'a password 123') {
	return insertActor(db, {
		type: 'human',
		email: uniqueEmail(),
		passwordHash: password ? await hashPassword(password) : null,
		apiKey: null,
	})
}

describe('Emailed sign-in link (real Postgres)', () => {
	beforeEach(() => {
		flag.on = true
		_resetPasswordResetLimiters()
		sendSignInLinkEmailMock.mockClear()
	})

	it('answers 404 on both routes and on the methods route while the flag is off', async () => {
		flag.on = false
		expect((await post('/link/request', { email: uniqueEmail() })).status).toBe(404)
		expect((await post('/link/verify', { token: 'lnk_x' })).status).toBe(404)
		const methods = await app().request(jsonGet('/api/auth/methods'))
		expect(await methods.json()).toEqual({ link: false })
		flag.on = true
		expect(await (await app().request(jsonGet('/api/auth/methods'))).json()).toEqual({
			link: true,
		})
	})

	it('gives the same answer for a known and an unknown address, and mails both', async () => {
		const p = await person()
		const unknown = uniqueEmail()
		const known = await post('/link/request', { email: ` ${(p.email as string).toUpperCase()} ` })
		const fresh = await post('/link/request', { email: unknown })
		expect(known.status).toBe(200)
		expect(await known.json()).toEqual(await fresh.json())
		await tokenSentTo(p.email as string)
		await tokenSentTo(unknown)
	})

	it('stores only a hash, lower-cased address, 15 minute life, and the account only when there is one', async () => {
		const p = await person()
		const unknown = uniqueEmail()
		await post('/link/request', { email: p.email })
		await post('/link/request', { email: unknown })
		const knownToken = await tokenSentTo(p.email as string)
		await tokenSentTo(unknown)

		const [known] = await db
			.select()
			.from(passwordResetTokens)
			.where(eq(passwordResetTokens.email, p.email as string))
		expect(known.purpose).toBe('link')
		expect(known.actorId).toBe(p.id)
		expect(known.tokenHash).not.toBe(knownToken)
		expect(known.expiresAt.getTime() - known.createdAt.getTime()).toBeLessThanOrEqual(
			SIGN_IN_LINK_TTL_MS,
		)
		const [none] = await db
			.select()
			.from(passwordResetTokens)
			.where(eq(passwordResetTokens.email, unknown))
		expect(none.actorId).toBeNull()
	})

	it('past the per-address limit the answer stays 200 and nothing more is mailed', async () => {
		const to = uniqueEmail()
		for (let i = 0; i < 4; i++) {
			expect((await post('/link/request', { email: to })).status).toBe(200)
		}
		await vi.waitFor(() =>
			expect(sendSignInLinkEmailMock.mock.calls.filter(([p]) => p.to === to)).toHaveLength(3),
		)
	})

	it('only the newest link for an address works', async () => {
		const p = await person()
		const first = await createSignInLinkToken(db, { email: p.email as string, actorId: p.id })
		const second = await createSignInLinkToken(db, { email: p.email as string, actorId: p.id })
		expect((await post('/link/verify', { token: first })).status).toBe(400)
		expect((await post('/link/verify', { token: second })).status).toBe(200)
	})

	it('signs a known address in once, and refuses the same link again', async () => {
		const p = await person()
		const token = await createSignInLinkToken(db, { email: p.email as string, actorId: p.id })

		const res = await post('/link/verify', { token })
		expect(res.status).toBe(200)
		const body = (await res.json()) as { id: string; api_key: string }
		expect(body.id).toBe(p.id)
		expect(await validateApiKey(db, body.api_key)).not.toBeNull()

		const again = await post('/link/verify', { token })
		expect(again.status).toBe(400)
		const [identity] = await db
			.select()
			.from(actorIdentities)
			.where(eq(actorIdentities.actorId, p.id))
		expect(identity.provider).toBe('link')
		expect(identity.emailVerified).toBe(true)
	})

	it('refuses an expired link', async () => {
		const p = await person()
		const longAgo = new Date(Date.now() - SIGN_IN_LINK_TTL_MS - 60_000)
		const token = await createSignInLinkToken(
			db,
			{ email: p.email as string, actorId: p.id },
			longAgo,
		)
		expect((await post('/link/verify', { token })).status).toBe(400)
	})

	it('a password reset token cannot sign anyone in', async () => {
		const p = await person()
		const resetToken = await createPasswordResetToken(db, p.id)
		expect((await post('/link/verify', { token: resetToken })).status).toBe(400)
		// And it was not spent by the attempt.
		expect(
			(await post('/reset-password', { token: resetToken, password: 'new password 456' })).status,
		).toBe(200)
	})

	it('a sign-in link token cannot reset a password, and is not spent by trying', async () => {
		const p = await person()
		const token = await createSignInLinkToken(db, { email: p.email as string, actorId: p.id })
		expect((await post('/reset-password', { token, password: 'new password 456' })).status).toBe(
			400,
		)
		const [row] = await db
			.select()
			.from(passwordResetTokens)
			.where(
				and(eq(passwordResetTokens.email, p.email as string), isNull(passwordResetTokens.usedAt)),
			)
		expect(row).toBeDefined()
		expect((await post('/link/verify', { token })).status).toBe(200)
	})

	it('a new address needs a name first, the link stays unspent, then the account is made once', async () => {
		const email = uniqueEmail()
		const token = await createSignInLinkToken(db, { email, actorId: null })

		const ask = await post('/link/verify', { token })
		expect(ask.status).toBe(200)
		expect(await ask.json()).toEqual({ status: 'needs_details' })
		expect(await db.select().from(actors).where(eq(actors.email, email))).toHaveLength(0)

		const made = await post('/link/verify', { token, name: 'Link Person' })
		expect(made.status).toBe(200)
		const body = (await made.json()) as { id: string; email: string; api_key: string }
		expect(body.email).toBe(email)
		expect(await validateApiKey(db, body.api_key)).not.toBeNull()
		const [created] = await db.select().from(actors).where(eq(actors.email, email))
		expect(created.passwordHash).toBeNull()
		const identities = await db
			.select()
			.from(actorIdentities)
			.where(eq(actorIdentities.actorId, created.id))
		expect(identities.map((i) => i.provider)).toEqual(['link'])

		expect((await post('/link/verify', { token, name: 'Link Person' })).status).toBe(400)
	})

	it('a returning link sign-in finds the same account, never a second one', async () => {
		const email = uniqueEmail()
		const first = await createSignInLinkToken(db, { email, actorId: null })
		const made = (await (
			await post('/link/verify', { token: first, name: 'Link Person' })
		).json()) as {
			id: string
		}
		const [row] = await db.select().from(actors).where(eq(actors.id, made.id))
		const second = await createSignInLinkToken(db, { email, actorId: row.id })
		const again = (await (await post('/link/verify', { token: second })).json()) as { id: string }
		expect(again.id).toBe(made.id)
		expect(await db.select().from(actors).where(eq(actors.email, email))).toHaveLength(1)
	})

	it('refuses a link for an old address once the account holds a different one', async () => {
		const email = uniqueEmail()
		const first = await createSignInLinkToken(db, { email, actorId: null })
		const made = (await (
			await post('/link/verify', { token: first, name: 'Link Person' })
		).json()) as {
			id: string
		}
		await db.update(actors).set({ email: uniqueEmail() }).where(eq(actors.id, made.id))

		const stale = await createSignInLinkToken(db, { email, actorId: null })
		expect((await post('/link/verify', { token: stale, name: 'Someone Else' })).status).toBe(400)
	})

	it('removes the password when a first link joins a password account', async () => {
		// Password sign-up does not verify the email, so the password on this account could belong to
		// whoever registered the address. Joining by link ends it (see resolveProviderIdentity).
		const p = await person('a password 123')
		const token = await createSignInLinkToken(db, { email: p.email as string, actorId: p.id })
		expect((await post('/link/verify', { token })).status).toBe(200)

		const [after] = await db.select().from(actors).where(eq(actors.id, p.id))
		expect(after.passwordHash).toBeNull()
		expect((await post('/login', { email: p.email, password: 'a password 123' })).status).toBe(401)

		// A returning link changes nothing further and signs in the same account.
		const again = await createSignInLinkToken(db, { email: p.email as string, actorId: p.id })
		expect((await post('/link/verify', { token: again })).status).toBe(200)
	})
})
