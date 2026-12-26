import { OpenAPIHono } from '@hono/zod-openapi'
import { actorIdentities, actorPasskeys, actors } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveProviderIdentity } from '../../lib/account-identities'
import {
	_resetPasskeyState,
	beginRegistration,
	beginSignIn,
	beginSignUp,
	consumeSignUpTicket,
	finishRegistration,
	finishSignIn,
	finishSignUp,
	getPasskeyRp,
	listPasskeys,
	removePasskey,
} from '../../lib/passkeys'
import { insertActor } from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
import { createSoftwarePasskey } from '../software-authenticator'
import { db } from './global-setup'

const flag = vi.hoisted(() => ({ on: false }))
vi.mock('../../lib/feature-flags', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/feature-flags')>()),
	isSignupFlagEnabled: () => flag.on,
}))

const { default: passkeyRoutes, _resetPasskeyLimiters } = await import('../../routes/passkeys')

// Real Postgres: the unique credential id, the cascade with the account, the compare-and-set on the
// counter and the delete on a join are database behaviour a mocked DB cannot show.
describe('passkeys (integration)', () => {
	const rp = () => ({ origin: getPasskeyRp().origins[0] as string, rpId: getPasskeyRp().rpId })
	let me: Awaited<ReturnType<typeof insertActor>>

	beforeEach(async () => {
		_resetPasskeyState()
		_resetPasskeyLimiters()
		me = await insertActor(db, {
			type: 'human',
			email: `ada-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`,
			passwordHash: 'x',
		})
	})

	async function addPasskey(actorId = me.id, key = createSoftwarePasskey()) {
		const { challengeId, options } = await beginRegistration(db, {
			id: actorId,
			name: 'Ada',
			email: 'ada@example.com',
		})
		const done = await finishRegistration(db, actorId, {
			challengeId,
			response: key.register({ challenge: options.challenge, ...rp() }),
			label: 'Laptop',
		})
		expect(done.ok).toBe(true)
		return key
	}

	async function signIn(key: ReturnType<typeof createSoftwarePasskey>, counter?: number) {
		const { challengeId, options } = await beginSignIn()
		return finishSignIn(db, {
			challengeId,
			response: key.signIn({ challenge: options.challenge, counter, ...rp() }),
		})
	}

	it('adds a passkey and signs in with it', async () => {
		const key = await addPasskey()
		expect(await signIn(key)).toEqual({ ok: true, actorId: me.id })
		const [row] = await db.select().from(actorPasskeys).where(eq(actorPasskeys.actorId, me.id))
		expect(row?.label).toBe('Laptop')
		expect(row?.counter).toBe(1)
		expect(row?.lastUsedAt).not.toBeNull()
	})

	it('refuses a replayed sign-in with an old counter', async () => {
		const key = await addPasskey()
		expect((await signIn(key, 5)).ok).toBe(true)
		expect((await signIn(key, 5)).ok).toBe(false)
		expect((await signIn(key, 3)).ok).toBe(false)
		expect((await signIn(key, 6)).ok).toBe(true)
	})

	it('accepts a passkey that always reports counter 0', async () => {
		const key = await addPasskey()
		expect((await signIn(key, 0)).ok).toBe(true)
		expect((await signIn(key, 0)).ok).toBe(true)
	})

	it('spends a challenge once', async () => {
		const key = await addPasskey()
		const { challengeId, options } = await beginSignIn()
		const response = key.signIn({ challenge: options.challenge, ...rp() })
		expect((await finishSignIn(db, { challengeId, response })).ok).toBe(true)
		expect(await finishSignIn(db, { challengeId, response })).toEqual({
			ok: false,
			reason: 'challenge',
		})
	})

	it('refuses a passkey nobody added', async () => {
		const stranger = createSoftwarePasskey()
		expect(await signIn(stranger)).toEqual({ ok: false, reason: 'unknown_credential' })
	})

	it('refuses an answer for another site', async () => {
		const key = await addPasskey()
		const { challengeId, options } = await beginSignIn()
		const result = await finishSignIn(db, {
			challengeId,
			response: key.signIn({
				challenge: options.challenge,
				origin: 'https://evil.example',
				rpId: getPasskeyRp().rpId,
			}),
		})
		expect(result.ok).toBe(false)
	})

	it('refuses the same passkey added twice, to the same or another account', async () => {
		const key = await addPasskey()
		const other = await insertActor(db, { type: 'human', email: `b-${Date.now()}@example.com` })
		const { challengeId, options } = await beginRegistration(db, {
			id: other.id,
			name: 'B',
			email: null,
		})
		const result = await finishRegistration(db, other.id, {
			challengeId,
			response: key.register({ challenge: options.challenge, ...rp() }),
		})
		expect(result).toEqual({ ok: false, reason: 'already_registered' })
	})

	it('deletes passkeys with the account', async () => {
		await addPasskey()
		await db.delete(actors).where(eq(actors.id, me.id))
		expect(await db.select().from(actorPasskeys).where(eq(actorPasskeys.actorId, me.id))).toEqual(
			[],
		)
	})

	it('keeps the last passkey of an account that has no password, lets a password account drop it', async () => {
		const passkeyOnly = await insertActor(db, {
			type: 'human',
			email: `p-${Date.now()}@example.com`,
			passwordHash: null,
		})
		await addPasskey(passkeyOnly.id)
		const [only] = await listPasskeys(db, passkeyOnly.id)
		expect(await removePasskey(db, passkeyOnly.id, only?.id as string)).toBe('last_one')
		await addPasskey(passkeyOnly.id)
		expect(await removePasskey(db, passkeyOnly.id, only?.id as string)).toBe('removed')

		await addPasskey()
		const [mine] = await listPasskeys(db, me.id)
		expect(await removePasskey(db, me.id, mine?.id as string)).toBe('removed')
		expect(await listPasskeys(db, me.id)).toEqual([])
	})

	it("does not remove someone else's passkey", async () => {
		await addPasskey()
		const other = await insertActor(db, { type: 'human', email: `o-${Date.now()}@example.com` })
		const [mine] = await listPasskeys(db, me.id)
		expect(await removePasskey(db, other.id, mine?.id as string)).toBe('not_found')
		expect(await listPasskeys(db, me.id)).toHaveLength(1)
	})

	it('a sign-up ticket is for one email and works once', async () => {
		const { challengeId, options } = await beginSignUp({ email: 'new@example.com', name: 'New' })
		const key = createSoftwarePasskey()
		const done = await finishSignUp(db, {
			challengeId,
			response: key.register({ challenge: options.challenge, ...rp() }),
		})
		expect(done.ok).toBe(true)
		const ticket = (done as { ticket: string }).ticket
		expect(consumeSignUpTicket(ticket, 'other@example.com')).toBeNull()
		// The wrong-email try spent it.
		expect(consumeSignUpTicket(ticket, 'new@example.com')).toBeNull()

		const again = await beginSignUp({ email: 'new@example.com', name: 'New' })
		const key2 = createSoftwarePasskey()
		const done2 = await finishSignUp(db, {
			challengeId: again.challengeId,
			response: key2.register({ challenge: again.options.challenge, ...rp() }),
		})
		const t2 = (done2 as { ticket: string }).ticket
		expect(consumeSignUpTicket(t2, 'new@example.com')?.credentialId).toBe(key2.credentialId)
		expect(consumeSignUpTicket(t2, 'new@example.com')).toBeNull()
	})

	it('a join by verified email deletes the account passkeys with the key revoke', async () => {
		const victim = await insertActor(db, {
			type: 'human',
			email: `v-${Date.now()}@example.com`,
			passwordHash: 'x',
		})
		await addPasskey(victim.id)
		// The emailed link is the one method that may join an account whose email is not proven yet.
		const result = await resolveProviderIdentity(db, {
			provider: 'link',
			providerUserId: victim.email as string,
			email: victim.email as string,
			emailVerified: true,
		})
		expect(result).toEqual({ outcome: 'joined', actorId: victim.id })
		expect(await listPasskeys(db, victim.id)).toEqual([])
		const identities = await db
			.select()
			.from(actorIdentities)
			.where(eq(actorIdentities.actorId, victim.id))
		expect(identities).toHaveLength(1)
	})

	describe('routes', () => {
		function appFor(actorId: string) {
			const a = new OpenAPIHono()
			a.use('*', async (c, next) => {
				// biome-ignore lint/suspicious/noExplicitAny: minimal context for the route under test
				const ctx = c as any
				ctx.set('db', db)
				ctx.set('actorId', actorId)
				ctx.set('actorType', 'human')
				await next()
			})
			a.route('/api/auth', passkeyRoutes)
			return a
		}

		beforeEach(() => {
			flag.on = false
		})

		it('answers 404 and says off while the flag is off', async () => {
			const app = appFor(me.id)
			expect((await (await app.request(jsonGet('/api/auth/passkey/config'))).json()).enabled).toBe(
				false,
			)
			expect(
				(await app.request(jsonRequest('POST', '/api/auth/passkey/sign-in/options', {}))).status,
			).toBe(404)
			expect((await app.request(jsonGet('/api/auth/passkeys'))).status).toBe(404)
		})

		it('adds a passkey, lists it, signs in with it and removes it over HTTP', async () => {
			flag.on = true
			const app = appFor(me.id)
			const key = createSoftwarePasskey()

			const start = await (
				await app.request(jsonRequest('POST', '/api/auth/passkeys/options', {}))
			).json()
			const added = await app.request(
				jsonRequest('POST', '/api/auth/passkeys', {
					challenge_id: start.challenge_id,
					response: key.register({ challenge: start.options.challenge, ...rp() }),
					label: 'Phone',
				}),
			)
			expect(added.status).toBe(201)
			const list = await (await app.request(jsonGet('/api/auth/passkeys'))).json()
			expect(list).toHaveLength(1)
			expect(list[0].label).toBe('Phone')

			const anon = appFor('00000000-0000-0000-0000-000000000000')
			const opts = await (
				await anon.request(jsonRequest('POST', '/api/auth/passkey/sign-in/options', {}))
			).json()
			const ok = await anon.request(
				jsonRequest('POST', '/api/auth/passkey/sign-in/verify', {
					challenge_id: opts.challenge_id,
					response: key.signIn({ challenge: opts.options.challenge, ...rp() }),
				}),
			)
			expect(ok.status).toBe(200)
			const body = await ok.json()
			expect(body.id).toBe(me.id)
			expect(body.api_key).toMatch(/^ank_/)

			// The same answer replayed is refused with the one generic answer.
			const opts2 = await (
				await anon.request(jsonRequest('POST', '/api/auth/passkey/sign-in/options', {}))
			).json()
			const stale = key.signIn({
				challenge: opts2.options.challenge,
				counter: 1,
				...rp(),
			})
			const replay = await anon.request(
				jsonRequest('POST', '/api/auth/passkey/sign-in/verify', {
					challenge_id: opts2.challenge_id,
					response: stale,
				}),
			)
			expect(replay.status).toBe(401)

			const del = await app.request(jsonRequest('DELETE', `/api/auth/passkeys/${list[0].id}`))
			expect(del.status).toBe(200)
		})

		it('signs up with an email and a passkey, and signs in with it afterwards', async () => {
			flag.on = true
			const { default: actorRoutes } = await import('../../routes/actors')
			const app = appFor('00000000-0000-0000-0000-000000000000')
			app.route('/api/actors', actorRoutes)
			const email = `New.Person-${Date.now()}@Example.com`
			const key = createSoftwarePasskey()

			const start = await (
				await app.request(
					jsonRequest('POST', '/api/auth/passkey/sign-up/options', { email, name: 'New Person' }),
				)
			).json()
			const checked = await (
				await app.request(
					jsonRequest('POST', '/api/auth/passkey/sign-up/verify', {
						challenge_id: start.challenge_id,
						response: key.register({ challenge: start.options.challenge, ...rp() }),
					}),
				)
			).json()

			// A ticket for one email does not open an account under another.
			const wrong = await app.request(
				jsonRequest('POST', '/api/actors', {
					type: 'human',
					name: 'X',
					email: 'someone-else@example.com',
					passkey_ticket: checked.ticket,
					auto_create_workspace: false,
				}),
			)
			expect(wrong.status).toBe(400)

			const again = await (
				await app.request(
					jsonRequest('POST', '/api/auth/passkey/sign-up/options', { email, name: 'New Person' }),
				)
			).json()
			const key2 = createSoftwarePasskey()
			const checked2 = await (
				await app.request(
					jsonRequest('POST', '/api/auth/passkey/sign-up/verify', {
						challenge_id: again.challenge_id,
						response: key2.register({ challenge: again.options.challenge, ...rp() }),
					}),
				)
			).json()
			const created = await app.request(
				jsonRequest('POST', '/api/actors', {
					type: 'human',
					name: 'New Person',
					email,
					passkey_ticket: checked2.ticket,
					auto_create_workspace: false,
				}),
			)
			expect(created.status).toBe(201)
			const account = await created.json()
			const [row] = await db.select().from(actors).where(eq(actors.id, account.id))
			expect(row?.email).toBe(email.toLowerCase())
			expect(row?.passwordHash).toBeNull()
			expect(await listPasskeys(db, account.id)).toHaveLength(1)

			const opts = await (
				await app.request(jsonRequest('POST', '/api/auth/passkey/sign-in/options', {}))
			).json()
			const signedIn = await app.request(
				jsonRequest('POST', '/api/auth/passkey/sign-in/verify', {
					challenge_id: opts.challenge_id,
					response: key2.signIn({ challenge: opts.options.challenge, ...rp() }),
				}),
			)
			expect(signedIn.status).toBe(200)
			expect((await signedIn.json()).id).toBe(account.id)
		})

		it('refuses sign-up options for an email that already has an account', async () => {
			flag.on = true
			const app = appFor(me.id)
			const res = await app.request(
				jsonRequest('POST', '/api/auth/passkey/sign-up/options', {
					email: (me.email as string).toUpperCase(),
					name: 'Ada',
				}),
			)
			expect(res.status).toBe(409)
		})
	})
})
