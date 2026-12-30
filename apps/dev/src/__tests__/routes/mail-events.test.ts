import { createHmac, randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const capturePosthogEvent = vi.fn()
vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: (...args: unknown[]) => capturePosthogEvent(...args),
}))

import { mailEventsWebhookApp } from '../../routes/mail-events'

const SECRET = `whsec_${randomBytes(32).toString('base64')}`
const ACTOR = '3f1c2b9e-1d7a-4c55-9a53-0a1d6a1c2b3d'
const WORKSPACE = '9b2e6f10-4c1a-4f0e-8d2f-5a7b3c9d1e00'

function signed(body: string, secret = SECRET, id = 'msg_abc') {
	const ts = String(Math.floor(Date.now() / 1000))
	const key = Buffer.from(secret.slice('whsec_'.length), 'base64')
	const sig = createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64')
	return { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${sig}` }
}

const click = JSON.stringify({
	type: 'email.clicked',
	created_at: '2026-12-29T07:31:00.000Z',
	data: {
		email_id: 'em_1',
		to: ['person@example.com'],
		click: { link: 'https://app.maskin.io/x?surface=email&block=waiting' },
		tags: { mail_kind: 'digest', actor_id: ACTOR, workspace_id: WORKSPACE, step: 'daily' },
	},
})

function post(body: string, headers: Record<string, string>) {
	return mailEventsWebhookApp.request('/mail-events', { method: 'POST', body, headers })
}

describe('POST /mail-events', () => {
	beforeEach(() => {
		capturePosthogEvent.mockReset()
		capturePosthogEvent.mockResolvedValue('sent')
		vi.stubEnv('MAIL_EVENTS_WEBHOOK_SECRET', SECRET)
	})
	afterEach(() => vi.unstubAllEnvs())

	it('sends email_clicked to PostHog for a signed click', async () => {
		const res = await post(click, signed(click))
		expect(res.status).toBe(200)
		expect(capturePosthogEvent).toHaveBeenCalledOnce()
		const [event, distinctId, props] = capturePosthogEvent.mock.calls[0] as [
			string,
			string,
			Record<string, unknown>,
		]
		expect(event).toBe('email_clicked')
		expect(distinctId).toBe(ACTOR)
		expect(props).toMatchObject({
			block: 'waiting',
			workspace_id: WORKSPACE,
			$insert_id: 'msg_abc',
		})
		expect(JSON.stringify(props)).not.toContain('person@example.com')
	})

	it('refuses a bad signature and sends nothing', async () => {
		const other = `whsec_${randomBytes(32).toString('base64')}`
		const res = await post(click, signed(click, other))
		expect(res.status).toBe(401)
		expect(capturePosthogEvent).not.toHaveBeenCalled()
	})

	it('answers 503 when the secret is not set', async () => {
		vi.stubEnv('MAIL_EVENTS_WEBHOOK_SECRET', '')
		const res = await post(click, signed(click))
		expect(res.status).toBe(503)
		expect(capturePosthogEvent).not.toHaveBeenCalled()
	})

	it('answers success and sends nothing for mail that is not the daily mail', async () => {
		const body = JSON.stringify({ type: 'email.opened', data: { email_id: 'em_2', tags: {} } })
		const res = await post(body, signed(body))
		expect(res.status).toBe(200)
		expect(capturePosthogEvent).not.toHaveBeenCalled()
	})

	it('asks Resend to retry when PostHog could not be reached', async () => {
		capturePosthogEvent.mockResolvedValue('failed')
		const res = await post(click, signed(click))
		expect(res.status).toBe(500)
	})
})
