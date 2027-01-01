import { randomUUID } from 'node:crypto'
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { INTEGRATION_STATUS_ACTIVE, integrations } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import {
	trackIntegrationConnectStarted,
	trackIntegrationConnected,
} from '../lib/analytics/integration-events'
import { encryptEnvelope } from '../lib/crypto'
import { createApiError, validationFailureHook } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { insertCredentialAccessLog } from '../lib/integrations/credential-audit'
import {
	type LoginCheckDeps,
	type ServiceChecks,
	checkLogins,
} from '../lib/integrations/providers/icloud/client'
import { ICLOUD_PROVIDER } from '../lib/integrations/providers/icloud/config'
import {
	ICLOUD_APPLE_ID_MAX_LENGTH,
	ICLOUD_PASSWORD_MAX_LENGTH,
	type ICloudCredentials,
	cleanAppPassword,
	encodeICloudCredentials,
} from '../lib/integrations/providers/icloud/credentials'
import { getKmsProvider } from '../lib/keychain-kms'
import { logger } from '../lib/logger'
import { errorSchema, workspaceIdHeader } from '../lib/openapi-schemas'
import { assertWorkspaceWriterRole } from '../lib/workspace-auth'

// iCloud connects from a two-field form (Apple ID and app-specific password), not a redirect.
// Mounted before the generic /api/integrations routes, like the other providers that have their
// own. The tools are in lib/integrations/providers/icloud/mcp-server.ts.

type Env = {
	Variables: {
		db: Database
		actorId: string
		/** Caller's role in the X-Workspace-Id workspace, set by authMiddleware. */
		workspaceRole?: string
		actorType: string
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const PROVIDER = ICLOUD_PROVIDER

/** Tests replace the calls to Apple. Never set in production code. */
export const icloudRouteDeps: { checks?: LoginCheckDeps } = {}

const connectBodySchema = z.object({
	apple_id: z.string().trim().min(1).max(ICLOUD_APPLE_ID_MAX_LENGTH),
	app_password: z.string().min(1).max(ICLOUD_PASSWORD_MAX_LENGTH),
})

const serviceCheckSchema = z.enum(['ok', 'rejected', 'unreachable'])

const connectRoute = createRoute({
	method: 'post',
	path: '/connect',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Connect iCloud with an Apple ID and an app-specific password',
	request: {
		headers: workspaceIdHeader,
		body: { content: { 'application/json': { schema: connectBodySchema } } },
	},
	responses: {
		200: {
			description: 'Stored. Says which of mail, calendar and contacts accepted the login.',
			content: {
				'application/json': {
					schema: z.object({
						integration_id: z.string(),
						services: z.object({
							mail: serviceCheckSchema,
							calendar: serviceCheckSchema,
							contacts: serviceCheckSchema,
						}),
					}),
				},
			},
		},
		400: {
			description: 'Apple refused the login for all three services. Nothing is stored.',
			content: { 'application/json': { schema: errorSchema } },
		},
		409: {
			description: 'Another Apple ID is already connected in this workspace',
			content: { 'application/json': { schema: errorSchema } },
		},
		500: {
			description: 'Signed in, but the connection could not be saved',
			content: { 'application/json': { schema: errorSchema } },
		},
		502: {
			description: 'Apple could not be reached. Nothing is stored.',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

/** Whether any service accepted the login, and if none did, whether Apple said no or just went quiet. */
function verdict(services: ServiceChecks): 'stored' | 'refused' | 'unreachable' {
	const all = [services.mail, services.calendar, services.contacts]
	if (all.includes('ok')) return 'stored'
	return all.includes('rejected') ? 'refused' : 'unreachable'
}

app.openapi(connectRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))

	const body = c.req.valid('json')
	const appleId = body.apple_id.toLowerCase()

	// One iCloud account per workspace to start: agents reach the oldest active connection.
	// Connecting the same Apple ID again replaces its password.
	const [existing] = await db
		.select({ id: integrations.id, externalId: integrations.externalId })
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, PROVIDER),
				eq(integrations.providerMode, 'registered'),
				eq(integrations.status, INTEGRATION_STATUS_ACTIVE),
			),
		)
		.limit(1)
	if (existing && existing.externalId !== appleId) {
		return c.json(
			createApiError(
				'CONFLICT',
				'An iCloud account is already connected in this workspace. Disconnect it first to connect another.',
			),
			409,
		)
	}

	// Try one login for each of mail, calendar and contacts and store only if Apple accepts at
	// least one, so a wrong password never leaves a row that looks connected. Nothing from the
	// body goes into a log or an event.
	const credentials: ICloudCredentials = {
		apple_id: appleId,
		app_password: cleanAppPassword(body.app_password),
	}
	const services = await checkLogins(credentials, icloudRouteDeps.checks)
	const outcome = verdict(services)
	if (outcome !== 'stored') {
		logger.warn('iCloud check at connect did not pass', { workspaceId, outcome })
		if (outcome === 'refused') {
			return c.json(
				createApiError(
					'BAD_REQUEST',
					'Apple did not accept this Apple ID and app-specific password. Check them, and make sure you made the password on your Apple Account page (your normal Apple password does not work).',
				),
				400,
			)
		}
		return c.json(
			createApiError('INTERNAL_ERROR', 'Apple could not be reached. Try again in a minute.'),
			502,
		)
	}

	// Envelope encryption: the Keychain way, not the older single-key encrypt().
	const kms = getKmsProvider()
	const sealed = await encryptEnvelope(kms, workspaceId, encodeICloudCredentials(credentials))

	let integrationId: string
	try {
		integrationId = await db.transaction(async (tx) => {
			let id = existing?.id
			if (id) {
				await tx
					.update(integrations)
					.set({
						status: INTEGRATION_STATUS_ACTIVE,
						credentials: sealed.credentials,
						dekCiphertext: sealed.dekCiphertext,
						updatedAt: new Date(),
					})
					.where(and(eq(integrations.id, id), eq(integrations.workspaceId, workspaceId)))
			} else {
				id = randomUUID()
				await tx.insert(integrations).values({
					id,
					workspaceId,
					provider: PROVIDER,
					status: INTEGRATION_STATUS_ACTIVE,
					externalId: appleId,
					credentials: sealed.credentials,
					dekCiphertext: sealed.dekCiphertext,
					providerMode: 'registered',
					// Explicit grant only: this login opens a person's private mail.
					defaultAgentAccess: 'none',
					source: 'admin_ui',
					createdBy: actorId,
				})
			}
			await insertCredentialAccessLog(tx, {
				workspaceId,
				integrationId: id,
				actorId,
				action: existing ? 'rotated' : 'create',
				source: 'admin_ui',
				requestId: `icloud-connect:${id}`,
			})
			await recordEvent(tx, {
				workspaceId,
				actorId,
				action: existing ? 'updated' : 'created',
				entityType: 'integration',
				entityId: id,
				// Never the password, the ciphertext or the wrapped key.
				data: { provider: PROVIDER, external_id: appleId, auth_type: 'manual' },
			})
			return id
		})
	} catch (err) {
		logger.error('iCloud connection could not be saved', {
			workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return c.json(createApiError('INTERNAL_ERROR', 'Failed to save the connection'), 500)
	}

	logger.info('iCloud connected', { workspaceId, integrationId, services })
	void trackIntegrationConnected({
		provider: PROVIDER,
		workspaceId,
		actorId,
		integrationId,
		authType: 'manual',
	})

	return c.json({ integration_id: integrationId, services }, 200)
})

const startedRoute = createRoute({
	method: 'post',
	path: '/connect-started',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Record that a person opened the iCloud connect form',
	request: { headers: workspaceIdHeader },
	responses: {
		204: { description: 'Recorded' },
	},
})

// The form has no redirect, so nothing else marks the moment a person starts. The client calls this
// once when the form opens; integration_connected on a successful connect closes the pair.
app.openapi(startedRoute, async (c) => {
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	void trackIntegrationConnectStarted({
		provider: PROVIDER,
		workspaceId,
		actorId,
		authType: 'manual',
	})
	return c.body(null, 204)
})

export default app
