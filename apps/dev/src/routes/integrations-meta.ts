import { randomBytes } from 'node:crypto'
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { integrations } from '@maskin/db/schema'
import { and, desc, eq } from 'drizzle-orm'
import { trackIntegrationConnected } from '../lib/analytics/integration-events'
import { createApiError, validationFailureHook } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { FLAGS, isFlagEnabled } from '../lib/feature-flags'
import {
	type MetaCredentials,
	type MetaToken,
	daysLeft,
	decryptMetaCredentials,
	encryptMetaCredentials,
} from '../lib/integrations/providers/meta/credentials'
import { inspectToken } from '../lib/integrations/providers/meta/graph'
import { ensureMetaSystemActor } from '../lib/integrations/providers/meta/system-actor'
import { logger } from '../lib/logger'
import { errorSchema, workspaceIdHeader } from '../lib/openapi-schemas'
import { assertWorkspaceWriterRole } from '../lib/workspace-auth'
import { resolvePublicOrigin } from './integrations'

// Meta connects from a form, not a redirect: the app id and secret of the Meta app we own and two
// system user tokens. Mounted before the generic /api/integrations routes (app-factory.ts), like
// Deepdots, so the generic connect never runs for it. Behind the meta-integration tester flag.
// One Meta connection per workspace: connecting again replaces the saved tokens and keeps the
// webhook address and verify token, so the callback saved in the Meta app keeps working.

type Env = {
	Variables: {
		db: Database
		actorId: string
		workspaceRole?: string
		actorType: string
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const PROVIDER = 'meta'

const connectBodySchema = z.object({
	app_id: z
		.string()
		.trim()
		.regex(/^\d{5,25}$/, 'The app id is the number at the top of the Meta app'),
	app_secret: z.string().trim().min(8).max(200),
	system_token: z.string().trim().min(20).max(1000),
	admin_token: z.string().trim().min(20).max(1000),
})

const tokenSummary = z.object({
	kind: z.enum(['system', 'admin']),
	expires_at: z.string().nullable(),
	days_left: z.number().nullable(),
})

const connectResponse = z.object({
	integration_id: z.string(),
	webhook_url: z.string(),
	verify_token: z.string(),
	tokens: z.array(tokenSummary),
})

const connectRoute = createRoute({
	method: 'post',
	path: '/connect',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Connect Meta with the app id, app secret and two system user tokens',
	request: {
		headers: workspaceIdHeader,
		body: { content: { 'application/json': { schema: connectBodySchema } } },
	},
	responses: {
		200: {
			description:
				'Both tokens checked and stored. Paste the webhook address and verify token into the Meta app.',
			content: { 'application/json': { schema: connectResponse } },
		},
		400: {
			description: 'Meta did not accept a token or the app id. Nothing is stored.',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Meta is not switched on for this person.',
			content: { 'application/json': { schema: errorSchema } },
		},
		500: {
			description: 'Checked, but the connection could not be saved',
			content: { 'application/json': { schema: errorSchema } },
		},
		502: {
			description: 'Meta could not be reached. Nothing is stored.',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

const summarise = (credentials: MetaCredentials, now = Date.now()) =>
	(['system', 'admin'] as const).map((kind) => ({
		kind,
		expires_at: credentials[kind].expiresAt
			? new Date(credentials[kind].expiresAt).toISOString()
			: null,
		days_left: daysLeft(credentials[kind], now),
	}))

async function checkedToken(input: {
	appId: string
	appSecret: string
	token: string
	label: string
}): Promise<{ ok: true; token: MetaToken } | { ok: false; status: 400 | 502; message: string }> {
	const info = await inspectToken(input)
	if (!info.ok) {
		return info.error.kind === 'unavailable'
			? { ok: false, status: 502, message: 'Meta could not be reached. Try again in a minute.' }
			: {
					ok: false,
					status: 400,
					message: `Meta did not accept the ${input.label}: check the app id, the app secret and the token. (Meta error ${info.error.code}.)`,
				}
	}
	if (!info.data.valid || (info.data.appId && info.data.appId !== input.appId)) {
		return {
			ok: false,
			status: 400,
			message: `The ${input.label} is not a valid token for this Meta app. Create a new system user token for this app.`,
		}
	}
	return {
		ok: true,
		token: { token: input.token, expiresAt: info.data.expiresAt, checkedAt: Date.now() },
	}
}

app.openapi(connectRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	if (!isFlagEnabled(actorId, FLAGS.META_INTEGRATION)) {
		return c.json(createApiError('NOT_FOUND', 'Unknown integration provider: meta'), 404)
	}

	const body = c.req.valid('json')
	// Checked one after the other and stored only if both pass, so a wrong token never leaves a
	// row that looks connected. Nothing from the body goes into a log or an event.
	const system = await checkedToken({
		appId: body.app_id,
		appSecret: body.app_secret,
		token: body.system_token,
		label: 'system user token',
	})
	if (!system.ok) return c.json(createApiError('BAD_REQUEST', system.message), system.status)
	const admin = await checkedToken({
		appId: body.app_id,
		appSecret: body.app_secret,
		token: body.admin_token,
		label: 'admin system user token',
	})
	if (!admin.ok) return c.json(createApiError('BAD_REQUEST', admin.message), admin.status)

	const [existing] = await db
		.select()
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, PROVIDER),
				eq(integrations.providerMode, 'registered'),
			),
		)
		.orderBy(desc(integrations.createdAt))
		.limit(1)

	const previous = existing ? decryptMetaCredentials(existing.credentials) : null
	const credentials: MetaCredentials = {
		appId: body.app_id,
		appSecret: body.app_secret,
		verifyToken: previous?.verifyToken ?? randomBytes(24).toString('base64url'),
		system: system.token,
		admin: admin.token,
	}
	const encrypted = encryptMetaCredentials(credentials)
	const routingToken = existing?.externalId ?? randomBytes(32).toString('base64url')

	let integrationId: string
	if (existing) {
		integrationId = existing.id
		const config = (existing.config ?? {}) as Record<string, unknown>
		await db
			.update(integrations)
			.set({
				status: 'active',
				credentials: encrypted,
				// New tokens, new expiry dates: the warnings start over.
				config: { ...config, meta_warned: {} },
				updatedAt: new Date(),
			})
			.where(eq(integrations.id, existing.id))
	} else {
		const systemActorId = await ensureMetaSystemActor(db, { workspaceId, createdBy: actorId })
		if (!systemActorId) {
			return c.json(createApiError('INTERNAL_ERROR', 'Failed to create system actor for Meta'), 500)
		}
		const [row] = await db
			.insert(integrations)
			.values({
				workspaceId,
				provider: PROVIDER,
				status: 'active',
				externalId: routingToken,
				credentials: encrypted,
				config: { system_actor_id: systemActorId },
				createdBy: actorId,
			})
			.returning({ id: integrations.id })
		if (!row) return c.json(createApiError('INTERNAL_ERROR', 'Failed to create integration'), 500)
		integrationId = row.id
	}

	await recordEvent(db, {
		workspaceId,
		actorId,
		action: 'created',
		entityType: 'integration',
		entityId: integrationId,
		// Never a token, the secret or the ciphertext.
		data: { provider: PROVIDER, auth_type: 'manual', reconnect: !!existing },
	})
	logger.info('Meta connected', { workspaceId, integrationId, reconnect: !!existing })
	void trackIntegrationConnected({
		provider: PROVIDER,
		workspaceId,
		actorId,
		integrationId,
		authType: 'manual',
	})

	return c.json(
		{
			integration_id: integrationId,
			webhook_url: `${resolvePublicOrigin(c.req.url, c.req.header())}/api/webhooks/meta/${routingToken}`,
			verify_token: credentials.verifyToken,
			tokens: summarise(credentials),
		},
		200,
	)
})

export default app
