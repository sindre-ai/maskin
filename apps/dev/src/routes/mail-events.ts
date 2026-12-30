import { OpenAPIHono } from '@hono/zod-openapi'
import { capturePosthogEvent } from '../lib/analytics/posthog'
import { verifyResendSvix } from '../lib/integrations/providers/resend/svix'
import { logger } from '../lib/logger'
import { mailEngagementFromDelivery } from '../lib/mail-events/engagement'

// Resend telling us a person opened or clicked the daily mail. One public route, signed by Svix,
// that turns each delivery into a PostHog event (email_opened, email_clicked). It reads no
// database and writes none: the mail's own tags name the person and the workspace.
//
//   MAIL_EVENTS_WEBHOOK_SECRET  the whsec_ secret of the Resend webhook that subscribes to
//                               email.opened and email.clicked for the sending domain
//
// Not set: the route answers 503 and nothing is read. Open and click tracking must also be on
// for the sending domain in Resend, or no delivery is ever made.

export const mailEventsWebhookApp = new OpenAPIHono()

// Not part of the OpenAPI spec: Resend calls it, and the signature is the only credential.
mailEventsWebhookApp.post('/mail-events', async (c) => {
	const secret = process.env.MAIL_EVENTS_WEBHOOK_SECRET?.trim()
	if (!secret) return c.json({ error: 'mail events are not set up' }, 503)

	const raw = await c.req.text()
	const headers: Record<string, string> = {}
	for (const name of ['svix-id', 'svix-timestamp', 'svix-signature']) {
		const v = c.req.header(name)
		if (v) headers[name] = v
	}
	if (!verifyResendSvix(raw, headers, secret)) return c.json({ error: 'bad signature' }, 401)

	let payload: unknown
	try {
		payload = JSON.parse(raw)
	} catch {
		// Signed but not ours to read. Answer success so it is not retried.
		return c.json({ ok: true, result: 'ignored' })
	}
	const hit = mailEngagementFromDelivery(payload, headers['svix-id'])
	if (!hit) return c.json({ ok: true, result: 'ignored' })

	const result = await capturePosthogEvent(hit.event, hit.distinctId, hit.properties, {
		timestamp: hit.timestamp,
	})
	// Counts and words only: no address, subject or link in the log.
	logger.info('mail_events.captured', { event: hit.event, result, block: hit.properties.block })
	// PostHog unreachable: ask Resend to deliver again (the insert id drops a repeat).
	if (result === 'failed') return c.json({ error: 'try again' }, 500)
	return c.json({ ok: true, result })
})
