import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const capturePosthogEvent = vi.fn(async (..._args: unknown[]) => 'sent')
vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: (...args: unknown[]) => capturePosthogEvent(...args),
}))

import { signEmailFeedbackToken } from '../../lib/email-feedback-token'
import emailDigestFeedbackRoutes from '../../routes/email-digest-feedback'

const ACTOR = '11111111-1111-4111-8111-111111111111'

describe('GET and POST /api/email/digest-feedback', () => {
	const saved = process.env.EMAIL_STOP_LINK_SECRET
	beforeEach(() => {
		process.env.EMAIL_STOP_LINK_SECRET = 'y'.repeat(40)
		capturePosthogEvent.mockClear()
	})
	afterEach(() => {
		if (saved === undefined) process.env.EMAIL_STOP_LINK_SECRET = undefined
		else process.env.EMAIL_STOP_LINK_SECRET = saved
	})

	it('GET shows a confirm page and records nothing, so a mail scanner cannot answer', async () => {
		const token = signEmailFeedbackToken(ACTOR, 'yes')
		const res = await emailDigestFeedbackRoutes.request(`/?token=${encodeURIComponent(token)}`)
		expect(res.status).toBe(200)
		expect(await res.text()).toContain('Yes, it was useful')
		expect(capturePosthogEvent).not.toHaveBeenCalled()
	})

	it('POST records one digest_feedback event with the answer only', async () => {
		const token = signEmailFeedbackToken(ACTOR, 'no')
		const res = await emailDigestFeedbackRoutes.request(`/?token=${encodeURIComponent(token)}`, {
			method: 'POST',
		})
		expect(res.status).toBe(200)
		expect(capturePosthogEvent).toHaveBeenCalledTimes(1)
		expect(capturePosthogEvent).toHaveBeenCalledWith('digest_feedback', ACTOR, {
			actor_id: ACTOR,
			actor_type: 'human',
			kind: 'digest',
			answer: 'no',
		})
	})

	it('POST also takes the token from the confirm form', async () => {
		const token = signEmailFeedbackToken(ACTOR, 'yes')
		const res = await emailDigestFeedbackRoutes.request('/', {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: `token=${encodeURIComponent(token)}`,
		})
		expect(res.status).toBe(200)
		expect(capturePosthogEvent).toHaveBeenCalledWith(
			'digest_feedback',
			ACTOR,
			expect.objectContaining({ answer: 'yes' }),
		)
	})

	it('refuses a bad token and records nothing', async () => {
		const res = await emailDigestFeedbackRoutes.request('/?token=junk', { method: 'POST' })
		expect(res.status).toBe(400)
		expect(capturePosthogEvent).not.toHaveBeenCalled()
	})

	it('says it cannot be used when no secret is set', async () => {
		const token = signEmailFeedbackToken(ACTOR, 'yes')
		process.env.EMAIL_STOP_LINK_SECRET = undefined
		const res = await emailDigestFeedbackRoutes.request(`/?token=${encodeURIComponent(token)}`, {
			method: 'POST',
		})
		expect(res.status).toBe(503)
		expect(capturePosthogEvent).not.toHaveBeenCalled()
	})
})
