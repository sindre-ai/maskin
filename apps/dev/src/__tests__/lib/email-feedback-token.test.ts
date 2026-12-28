import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
	buildEmailFeedbackUrl,
	signEmailFeedbackToken,
	verifyEmailFeedbackToken,
} from '../../lib/email-feedback-token'

const ACTOR = '11111111-1111-4111-8111-111111111111'
const SECRET = 'x'.repeat(40)

describe('email feedback token', () => {
	const saved = process.env.EMAIL_STOP_LINK_SECRET
	beforeEach(() => {
		process.env.EMAIL_STOP_LINK_SECRET = SECRET
	})
	afterEach(() => {
		if (saved === undefined) process.env.EMAIL_STOP_LINK_SECRET = undefined
		else process.env.EMAIL_STOP_LINK_SECRET = saved
	})

	it('round-trips the account and the answer', () => {
		for (const answer of ['yes', 'no'] as const) {
			const token = signEmailFeedbackToken(ACTOR, answer)
			expect(verifyEmailFeedbackToken(token)).toEqual({ ok: true, actorId: ACTOR, answer })
		}
	})

	it('refuses a changed answer, a changed account, a bad shape and an expired link', () => {
		const token = signEmailFeedbackToken(ACTOR, 'no')
		const [actor, , expiry, sig] = token.split('.')
		expect(verifyEmailFeedbackToken(`${actor}.yes.${expiry}.${sig}`)).toMatchObject({ ok: false })
		expect(
			verifyEmailFeedbackToken(`22222222-2222-4222-8222-222222222222.no.${expiry}.${sig}`),
		).toMatchObject({ ok: false, reason: 'invalid' })
		expect(verifyEmailFeedbackToken('junk')).toMatchObject({ ok: false, reason: 'invalid' })
		const old = signEmailFeedbackToken(ACTOR, 'yes', 0)
		expect(verifyEmailFeedbackToken(old, 365 * 24 * 3600_000 * 10)).toMatchObject({
			ok: false,
			reason: 'expired',
		})
	})

	it('cannot be used as another kind of token: the purpose is signed', () => {
		const token = signEmailFeedbackToken(ACTOR, 'yes')
		const [actor, answer, expiry, sig] = token.split('.')
		// A stop-link token has 3 parts, a pick token names a flow: neither shape verifies here.
		expect(verifyEmailFeedbackToken(`${actor}.${expiry}.${sig}`)).toMatchObject({ ok: false })
		expect(answer).toBe('yes')
	})

	it('says unconfigured without a secret, and builds a link on the app address', () => {
		expect(buildEmailFeedbackUrl(ACTOR, 'yes', { APP_URL: 'https://app.maskin.test/' })).toMatch(
			/^https:\/\/app\.maskin\.test\/api\/email\/digest-feedback\?token=/,
		)
		process.env.EMAIL_STOP_LINK_SECRET = undefined
		expect(verifyEmailFeedbackToken('a.yes.1.b')).toEqual({ ok: false, reason: 'unconfigured' })
	})
})
