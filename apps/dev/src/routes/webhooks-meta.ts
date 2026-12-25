import type { Database } from '@maskin/db'
import { integrations, webhookDeliveries } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { createApiError } from '../lib/errors'
import { decryptMetaCredentials } from '../lib/integrations/providers/meta/credentials'
import {
	type MetaEventItem,
	answerHandshake,
	mapMetaDelivery,
	verifyMetaSignature,
} from '../lib/integrations/providers/meta/webhook'
import { ClaimReleasedError, commitWebhookDelivery } from '../lib/integrations/webhooks/commit'
import { logger } from '../lib/logger'

/**
 * Meta's webhook, at /api/webhooks/meta/:token. Mounted before the generic webhook catch-all.
 * :token is the opaque routing token on the integration row (like Resend); the app secret in the
 * row's credentials is the authentication factor.
 *
 *  GET   the subscription handshake: answers hub.challenge when hub.verify_token is ours.
 *  POST  verify X-Hub-Signature-256 over the raw body, map the delivery to events, claim each
 *        message or comment id so a retry writes nothing twice, commit events and claims together.
 *
 * Meta retries on anything but 200, so a delivery with nothing we keep (a read receipt, an echo of
 * our own reply) is answered 200 and dropped.
 */

type Env = { Variables: { db: Database } }

const app = new Hono<Env>()

const PROVIDER = 'meta'

async function connectionFor(db: Database, token: string) {
	const [row] = await db
		.select()
		.from(integrations)
		.where(
			and(
				eq(integrations.provider, PROVIDER),
				eq(integrations.externalId, token),
				eq(integrations.status, 'active'),
			),
		)
		.limit(1)
	return row ?? null
}

app.get('/:token', async (c) => {
	const db = c.get('db')
	const row = await connectionFor(db, c.req.param('token'))
	const credentials = row ? decryptMetaCredentials(row.credentials) : null
	if (!row || !credentials) return c.json(createApiError('NOT_FOUND', 'Unknown webhook'), 404)

	const answer = answerHandshake(
		{
			mode: c.req.query('hub.mode'),
			verifyToken: c.req.query('hub.verify_token'),
			challenge: c.req.query('hub.challenge'),
		},
		credentials.verifyToken,
	)
	if (!answer.ok) return c.json(createApiError('FORBIDDEN', 'Verification failed'), 403)
	// Meta wants the challenge back as plain text.
	return c.text(answer.challenge, 200)
})

app.post('/:token', async (c) => {
	const db = c.get('db')
	const row = await connectionFor(db, c.req.param('token'))
	if (!row) return c.json(createApiError('NOT_FOUND', 'Unknown webhook'), 404)
	const credentials = decryptMetaCredentials(row.credentials)
	if (!credentials) {
		logger.error('Meta webhook: credentials are missing or unreadable', { integrationId: row.id })
		return c.json(createApiError('CONFLICT', 'This Meta connection has no usable credentials'), 409)
	}

	const rawBody = await c.req.text()
	if (!verifyMetaSignature(rawBody, c.req.header('x-hub-signature-256'), credentials.appSecret)) {
		logger.warn('Meta webhook: signature verification failed', { integrationId: row.id })
		return c.json(createApiError('UNAUTHORIZED', 'Invalid webhook signature'), 401)
	}

	const systemActorId = (row.config as { system_actor_id?: string } | null)?.system_actor_id
	if (!systemActorId) {
		logger.error('Meta webhook: integration missing system_actor_id', { integrationId: row.id })
		return c.json(createApiError('INTERNAL_ERROR', 'Integration misconfigured'), 500)
	}

	let payload: unknown
	try {
		payload = JSON.parse(rawBody)
	} catch {
		return c.json(createApiError('BAD_REQUEST', 'Invalid JSON'), 400)
	}

	const items = mapMetaDelivery(payload)
	if (items.length === 0) return c.json({ ok: true, skipped: 'nothing_to_keep' })

	// Claim every item first. An id already claimed is a retry: if its first run finished it is
	// skipped, and if it is still in flight Meta is told to try again (a 2xx now could lose it).
	const fresh: { item: MetaEventItem; claimId: string }[] = []
	for (const item of items) {
		const claimed = await db
			.insert(webhookDeliveries)
			.values({ provider: PROVIDER, externalId: item.dedupeKey, workspaceId: row.workspaceId })
			.onConflictDoNothing({
				target: [
					webhookDeliveries.provider,
					webhookDeliveries.externalId,
					webhookDeliveries.workspaceId,
				],
			})
			.returning({ id: webhookDeliveries.id })
		if (claimed[0]) {
			fresh.push({ item, claimId: claimed[0].id })
			continue
		}
		const [existing] = await db
			.select({ processedAt: webhookDeliveries.processedAt })
			.from(webhookDeliveries)
			.where(
				and(
					eq(webhookDeliveries.provider, PROVIDER),
					eq(webhookDeliveries.externalId, item.dedupeKey),
					eq(webhookDeliveries.workspaceId, row.workspaceId),
				),
			)
			.limit(1)
		if (!existing?.processedAt) {
			await releaseClaims(
				db,
				fresh.map((f) => f.claimId),
			)
			return c.json(createApiError('CONFLICT', 'Delivery still in flight, will retry'), 409)
		}
	}
	if (fresh.length === 0) return c.json({ ok: true, skipped: 'duplicate' })

	try {
		await commitWebhookDelivery(db, {
			eventRows: fresh.map(({ item }) => ({
				workspaceId: row.workspaceId,
				actorId: systemActorId,
				action: 'received',
				entityType: item.entityType,
				entityId: row.id,
				data: item.data,
			})),
			claimRowId: null,
			additionalClaimRowIds: fresh.map((f) => f.claimId),
		})
		logger.info('meta.webhook.received', { workspace_id: row.workspaceId, items: fresh.length })
		return c.json({ ok: true, items: fresh.length })
	} catch (err) {
		if (err instanceof ClaimReleasedError) return c.json({ ok: true, skipped: true })
		logger.error('Meta webhook processing failed', {
			integrationId: row.id,
			error: err instanceof Error ? err.message : String(err),
		})
		await releaseClaims(
			db,
			fresh.map((f) => f.claimId),
		)
		return c.json(createApiError('INTERNAL_ERROR', 'Failed to process webhook'), 500)
	}
})

async function releaseClaims(db: Database, ids: string[]) {
	for (const id of ids) {
		try {
			await db.delete(webhookDeliveries).where(eq(webhookDeliveries.id, id))
		} catch (err) {
			logger.error('Failed to release a Meta webhook claim', {
				error: err instanceof Error ? err.message : String(err),
			})
		}
	}
}

export default app
