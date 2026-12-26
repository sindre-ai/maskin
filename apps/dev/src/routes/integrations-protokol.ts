import { randomBytes } from 'node:crypto'
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	actors,
	integrations,
	webhookDeliveries,
	workspaceMembers,
	workspaces,
} from '@maskin/db/schema'
import {
	PROTOKOL_CONNECT_REDIRECT_URIS,
	protokolConnectAuthorizeBodySchema,
	protokolConnectAuthorizeResponseSchema,
	protokolConnectExchangeBodySchema,
	protokolConnectExchangeResponseSchema,
	protokolDecisionPayloadSchema,
} from '@maskin/shared'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { decrypt, encrypt } from '../lib/crypto'
import { createApiError, validationFailureHook } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { requireCredentials } from '../lib/integrations/credential-column'
import { upsertProtokolDecision } from '../lib/integrations/providers/protokol/decision-sync'
import {
	CONNECT_CODE_TTL_MS,
	createRateLimiter,
	generateSigningSecret,
	hashConnectCode,
	isGrantLive,
	mintConnectCode,
	verifyPkce,
} from '../lib/integrations/providers/skjald/connect'
import { ClaimReleasedError, commitWebhookDelivery } from '../lib/integrations/webhooks/commit'
import { verifyTimestampSignature } from '../lib/integrations/webhooks/signatures'
import { logger } from '../lib/logger'
import { errorSchema, workspaceIdHeader } from '../lib/openapi-schemas'
import type { IntegrationConfig } from '../lib/types'
import { isWorkspaceHumanAdminOrOwner } from '../lib/workspace-auth'
import { resolvePublicOrigin } from './integrations'

// Protokol Cloud linked to one workspace. See packages/shared/src/schemas/protokol.ts for the handshake and
// lib/integrations/providers/protokol/decision-sync.ts for what a delivery may write.
//
// Design, in one place:
// - Only a human owner or admin of the workspace can create or end a link (the CTO's condition: a per-workspace key
//   an owner creates and can revoke).
// - The connect code is one-time, lives 2 minutes, is stored as a hash and is bound to a PKCE verifier, exactly as
//   in Skjald's one-click connect. The signing secret is made here and only the exchange ever returns it.
// - A delivery is signed with that secret (HMAC over "{timestamp}.{body}", 5 minute window). It can only create or
//   update knowledge objects with doc_type decision_record and source protokol. It reads nothing and touches no other type.
// - Ending the link sets the integration to revoked. The webhook then answers 404, new records stop, old ones stay.

type Env = {
	Variables: {
		db: Database
		actorId: string
		workspaceRole?: string
		actorType: string
	}
}

const PROVIDER = 'protokol'
const GRANT_KEY = 'protokol_connect'
const allowExchange = createRateLimiter(30, 60_000)

interface ProtokolConnectGrant {
	code_hash: string
	code_challenge: string
	expires_at: string
	secret_enc: string
	webhook_url: string
	workspace_name: string
}

function readGrant(config: unknown): ProtokolConnectGrant | null {
	const grant = (config as Record<string, Partial<ProtokolConnectGrant> | undefined> | null)?.[
		GRANT_KEY
	]
	if (
		grant &&
		typeof grant.code_hash === 'string' &&
		typeof grant.code_challenge === 'string' &&
		typeof grant.expires_at === 'string' &&
		typeof grant.secret_enc === 'string' &&
		typeof grant.webhook_url === 'string' &&
		typeof grant.workspace_name === 'string'
	) {
		return grant as ProtokolConnectGrant
	}
	return null
}

function redirectUrl(base: string, params: Record<string, string>): string {
	const url = new URL(base)
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
	return url.toString()
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

// ── POST /api/integrations/protokol/authorize ────────────────────────

const authorizeRoute = createRoute({
	method: 'post',
	path: '/authorize',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Approve Protokol Cloud for this workspace and mint a one-time connect code',
	request: {
		headers: workspaceIdHeader,
		body: { content: { 'application/json': { schema: protokolConnectAuthorizeBodySchema } } },
	},
	responses: {
		200: {
			description: 'Where to send the browser: Protokol with a one-time code',
			content: { 'application/json': { schema: protokolConnectAuthorizeResponseSchema } },
		},
		400: { description: 'Error', content: { 'application/json': { schema: errorSchema } } },
		403: {
			description: 'Not an owner or admin',
			content: { 'application/json': { schema: errorSchema } },
		},
		409: {
			description: 'Already linked',
			content: { 'application/json': { schema: errorSchema } },
		},
		500: { description: 'Server error', content: { 'application/json': { schema: errorSchema } } },
	},
})

app.openapi(authorizeRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const body = c.req.valid('json')

	if (!(await isWorkspaceHumanAdminOrOwner(db, actorId, workspaceId))) {
		return c.json(
			createApiError('FORBIDDEN', 'Only a workspace owner or admin can link Protokol'),
			403,
		)
	}
	if (!PROTOKOL_CONNECT_REDIRECT_URIS.includes(body.redirect_uri)) {
		return c.json(createApiError('BAD_REQUEST', 'redirect_uri is not allowed'), 400)
	}

	const [workspace] = await db
		.select({ name: workspaces.name })
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.limit(1)
	if (!workspace) return c.json(createApiError('BAD_REQUEST', 'Workspace not found'), 400)

	const [active] = await db
		.select({ id: integrations.id })
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, PROVIDER),
				eq(integrations.status, 'active'),
			),
		)
		.limit(1)
	if (active) {
		return c.json(
			createApiError('CONFLICT', 'This workspace is already linked to Protokol. Unlink it first.'),
			409,
		)
	}

	const systemActorId = await ensureProtokolSystemActor(db, workspaceId, actorId)

	// Reuse this person's own unfinished attempt so abandoned approvals do not pile up.
	const [existing] = await db
		.select()
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, PROVIDER),
				eq(integrations.status, 'awaiting_secret'),
				eq(integrations.createdBy, actorId),
				sql`${integrations.config} -> ${GRANT_KEY} is not null`,
			),
		)
		.orderBy(desc(integrations.createdAt))
		.limit(1)

	const token = existing?.externalId ?? randomBytes(24).toString('hex')
	const webhookUrl = `${resolvePublicOrigin(c.req.url, c.req.header())}/api/webhooks/${PROVIDER}/${token}`
	const { code, codeHash } = mintConnectCode()
	const grant: ProtokolConnectGrant = {
		code_hash: codeHash,
		code_challenge: body.code_challenge,
		expires_at: new Date(Date.now() + CONNECT_CODE_TTL_MS).toISOString(),
		secret_enc: encrypt(generateSigningSecret()),
		webhook_url: webhookUrl,
		workspace_name: workspace.name,
	}

	if (existing) {
		const config = {
			...(existing.config as IntegrationConfig),
			system_actor_id: systemActorId,
			[GRANT_KEY]: grant,
		}
		await db
			.update(integrations)
			.set({ config, externalId: token, updatedAt: new Date() })
			.where(eq(integrations.id, existing.id))
		await recordEvent(db, {
			workspaceId,
			actorId,
			action: 'updated',
			entityType: 'integration',
			entityId: existing.id,
			data: { provider: PROVIDER, via: 'protokol_connect' },
		})
	} else {
		const config: IntegrationConfig = { system_actor_id: systemActorId, [GRANT_KEY]: grant }
		const [row] = await db
			.insert(integrations)
			.values({
				workspaceId,
				provider: PROVIDER,
				status: 'awaiting_secret',
				externalId: token,
				credentials: '',
				config,
				createdBy: actorId,
			})
			.returning({ id: integrations.id })
		if (!row) return c.json(createApiError('INTERNAL_ERROR', 'Failed to create integration'), 500)
		await recordEvent(db, {
			workspaceId,
			actorId,
			action: 'created',
			entityType: 'integration',
			entityId: row.id,
			data: { provider: PROVIDER, auth_type: 'manual', via: 'protokol_connect' },
		})
	}

	return c.json(
		{
			redirect_url: redirectUrl(body.redirect_uri, { code, state: body.state }),
			workspace_name: workspace.name,
		},
		200,
	)
})

// ── POST /api/integrations/protokol/exchange (no API key: Protokol Cloud has none) ──

const exchangeRoute = createRoute({
	method: 'post',
	path: '/exchange',
	tags: ['integrations'],
	summary: 'Trade the one-time connect code for the webhook URL and signing secret',
	request: {
		body: { content: { 'application/json': { schema: protokolConnectExchangeBodySchema } } },
	},
	responses: {
		200: {
			description: 'The webhook URL and signing secret, once',
			content: { 'application/json': { schema: protokolConnectExchangeResponseSchema } },
		},
		404: {
			description: 'Unknown, expired or used code',
			content: { 'application/json': { schema: errorSchema } },
		},
		429: {
			description: 'Too many tries',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

const NOT_FOUND = createApiError('NOT_FOUND', 'This connection link is not valid any more')

app.openapi(exchangeRoute, async (c) => {
	const db = c.get('db')
	const ip = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
	if (!allowExchange(ip)) return c.json(createApiError('RATE_LIMITED', 'Too many tries'), 429)

	const { code, code_verifier: verifier } = c.req.valid('json')
	const codeHash = hashConnectCode(code)

	const [row] = await db
		.select()
		.from(integrations)
		.where(
			and(
				eq(integrations.provider, PROVIDER),
				sql`${integrations.config} -> ${GRANT_KEY} ->> 'code_hash' = ${codeHash}`,
			),
		)
		.limit(1)
	const grant = row ? readGrant(row.config) : null
	// Unknown, expired and wrong verifier all look the same from outside.
	if (!row || !grant || !isGrantLive(grant) || !verifyPkce(verifier, grant.code_challenge)) {
		return c.json(NOT_FOUND, 404)
	}

	// Single use: the grant is removed in the same statement that activates the integration, and only if it is
	// still there, so two exchanges of one code cannot both succeed.
	const { [GRANT_KEY]: _used, ...rest } = row.config as IntegrationConfig
	const secret = decrypt(grant.secret_enc)
	const claimed = await db
		.update(integrations)
		.set({ credentials: encrypt(secret), status: 'active', config: rest, updatedAt: new Date() })
		.where(
			and(
				eq(integrations.id, row.id),
				sql`${integrations.config} -> ${GRANT_KEY} ->> 'code_hash' = ${codeHash}`,
			),
		)
		.returning({ id: integrations.id })
	if (claimed.length === 0) return c.json(NOT_FOUND, 404)

	await recordEvent(db, {
		workspaceId: row.workspaceId,
		actorId: row.createdBy,
		action: 'updated',
		entityType: 'integration',
		entityId: row.id,
		data: { provider: PROVIDER, via: 'protokol_connect' },
	})
	logger.info('Protokol linked through one-click connect', { integrationId: row.id })

	return c.json(
		{
			webhook_url: grant.webhook_url,
			secret,
			workspace_name: grant.workspace_name,
			maskin_user_id: row.createdBy,
		},
		200,
	)
})

// ── POST /api/integrations/protokol/unlink ───────────────────────────

const unlinkRoute = createRoute({
	method: 'post',
	path: '/unlink',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'End the Protokol link: new records stop, records already received stay',
	request: { headers: workspaceIdHeader },
	responses: {
		200: {
			description: 'How many links were ended',
			content: { 'application/json': { schema: z.object({ unlinked: z.number() }) } },
		},
		403: {
			description: 'Not an owner or admin',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(unlinkRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	if (!(await isWorkspaceHumanAdminOrOwner(db, actorId, workspaceId))) {
		return c.json(
			createApiError('FORBIDDEN', 'Only a workspace owner or admin can unlink Protokol'),
			403,
		)
	}
	const ended = await db
		.update(integrations)
		.set({ status: 'revoked', credentials: '', updatedAt: new Date() })
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, PROVIDER),
				inArray(integrations.status, ['active', 'awaiting_secret']),
			),
		)
		.returning({ id: integrations.id })
	for (const { id } of ended) {
		await recordEvent(db, {
			workspaceId,
			actorId,
			action: 'updated',
			entityType: 'integration',
			entityId: id,
			data: { provider: PROVIDER, via: 'protokol_unlink' },
		})
	}
	return c.json({ unlinked: ended.length }, 200)
})

/** The system actor Protokol's decisions are written as, added to the workspace. */
async function ensureProtokolSystemActor(
	db: Database,
	workspaceId: string,
	createdBy: string,
): Promise<string> {
	const name = 'Protokol'
	let [systemActor] = await db
		.select()
		.from(actors)
		.where(and(eq(actors.type, 'system'), eq(actors.name, name)))
		.limit(1)
	if (!systemActor) {
		;[systemActor] = await db.insert(actors).values({ type: 'system', name, createdBy }).returning()
	}
	if (!systemActor) throw new Error('Failed to create system actor for integration')

	const [member] = await db
		.select()
		.from(workspaceMembers)
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				eq(workspaceMembers.actorId, systemActor.id),
			),
		)
		.limit(1)
	if (!member) {
		await db
			.insert(workspaceMembers)
			.values({ workspaceId, actorId: systemActor.id, role: 'system' })
	}
	return systemActor.id
}

export default app

// ── POST /api/webhooks/protokol/:token ───────────────────────────────

type WebhookEnv = { Variables: { db: Database } }

/** Mounted at /api/webhooks/protokol, before the generic /api/webhooks/:provider catch-all. */
export const protokolWebhookApp = new OpenAPIHono<WebhookEnv>()

protokolWebhookApp.post('/:token', async (c) => {
	const db = c.get('db')
	const token = c.req.param('token')

	const [integration] = await db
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
	if (!integration) return c.json(createApiError('NOT_FOUND', 'Unknown webhook'), 404)

	const body = await c.req.text()
	const headers: Record<string, string> = {}
	for (const [key, value] of Object.entries(c.req.header())) {
		if (typeof value === 'string') headers[key.toLowerCase()] = value
	}

	const secret = decrypt(requireCredentials(integration))
	const verified = verifyTimestampSignature(body, headers, secret, {
		signatureHeader: 'x-protokol-signature',
		timestampHeader: 'x-protokol-timestamp',
		bodyTemplate: '{timestamp}.{body}',
		signaturePrefix: 'sha256=',
		maxAgeSeconds: 300,
	})
	if (!verified) {
		logger.warn('Protokol webhook: signature verification failed', {
			integrationId: integration.id,
		})
		return c.json(createApiError('UNAUTHORIZED', 'Invalid webhook signature'), 401)
	}

	const systemActorId = (integration.config as IntegrationConfig)?.system_actor_id
	if (!systemActorId) {
		logger.error('Protokol webhook: integration missing system_actor_id', {
			integrationId: integration.id,
		})
		return c.json(createApiError('INTERNAL_ERROR', 'Integration misconfigured'), 500)
	}

	let payload: unknown
	try {
		payload = JSON.parse(body)
	} catch {
		return c.json(createApiError('BAD_REQUEST', 'Invalid JSON'), 400)
	}

	const eventType = headers['x-protokol-event']
	if (eventType !== 'decision.created' && eventType !== 'decision.updated') {
		// Unknown or future event type: acknowledge so Protokol does not retry, write nothing.
		return c.json({ ok: true, skipped: 'unhandled_event' })
	}
	const parsed = protokolDecisionPayloadSchema.safeParse(payload)
	if (!parsed.success) {
		return c.json(createApiError('BAD_REQUEST', `Invalid ${eventType} payload`), 400)
	}

	// Claim the delivery first so a retry that arrives while this one is in flight is seen as a duplicate.
	const deliveryId = headers['x-protokol-delivery-id'] ?? null
	let claimRowId: string | null = null
	if (deliveryId) {
		try {
			const rows = await db
				.insert(webhookDeliveries)
				.values({
					provider: PROVIDER,
					externalId: deliveryId,
					workspaceId: integration.workspaceId,
				})
				.onConflictDoNothing({
					target: [
						webhookDeliveries.provider,
						webhookDeliveries.externalId,
						webhookDeliveries.workspaceId,
					],
				})
				.returning({ id: webhookDeliveries.id })
			if (rows.length === 0) return c.json({ ok: true, skipped: true })
			claimRowId = rows[0]?.id ?? null
		} catch (err) {
			// Fail open: a dedup-table outage must not stop records arriving. The upsert is idempotent anyway.
			logger.error('Failed to claim protokol delivery; processing without dedup', {
				deliveryId,
				error: err instanceof Error ? err.message : String(err),
			})
		}
	}
	const releaseClaim = async () => {
		if (!claimRowId) return
		try {
			await db.delete(webhookDeliveries).where(eq(webhookDeliveries.id, claimRowId))
		} catch (err) {
			logger.error('Failed to release protokol webhook delivery claim', {
				deliveryId,
				error: err instanceof Error ? err.message : String(err),
			})
		}
	}

	try {
		const result = await upsertProtokolDecision(db, {
			workspaceId: integration.workspaceId,
			systemActorId,
			payload: parsed.data,
		})
		await commitWebhookDelivery(db, {
			eventRows: [
				{
					workspaceId: integration.workspaceId,
					actorId: systemActorId,
					action: result.action,
					entityType: 'knowledge',
					entityId: result.objectId,
					// Categories only. The decision text stays on the object (spec: no decision text in events).
					data: {
						source: 'protokol',
						colour: parsed.data.colour,
						status: parsed.data.status,
						format_version: parsed.data.format_version,
					},
				},
			],
			claimRowId,
		})
		return c.json({ ok: true, object_id: result.objectId, action: result.action })
	} catch (err) {
		if (err instanceof ClaimReleasedError) return c.json({ ok: true, skipped: true })
		logger.error('Protokol webhook processing failed', {
			integrationId: integration.id,
			error: err instanceof Error ? err.message : String(err),
		})
		await releaseClaim()
		return c.json(createApiError('INTERNAL_ERROR', 'Failed to process webhook'), 500)
	}
})
