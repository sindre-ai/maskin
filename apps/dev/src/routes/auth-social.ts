import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { socialCompleteSchema } from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { toActorWithKeyResponse } from '../lib/actor-response'
import { createApiError, validationFailureHook } from '../lib/errors'
import { actorWithKeySchema, errorSchema } from '../lib/openapi-schemas'
import { completeLogin, trackAuthCompleted } from '../lib/sign-in'
import {
	EmailTakenError,
	SOCIAL_REFUSAL_MESSAGES,
	clearSocialPending,
	createSocialAccount,
	findSignInActor,
	readSocialPending,
} from '../lib/social-sign-in'
import type { AgentStorageManager } from '../services/agent-storage'
import type { SessionManager } from '../services/session-manager'

type Env = {
	Variables: {
		db: Database
		sessionManager: SessionManager
		agentStorage: AgentStorageManager
		storageProvider?: StorageProvider
	}
}

const pendingSchema = z.object({
	kind: z.enum(['login', 'signup']),
	provider: z.string(),
	/** The name the provider gave, for a first-time person. */
	name: z.string().optional(),
	/** Where to land after sign-in. Already checked as a path inside the app. */
	redirect: z.string().optional(),
})

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

// The tail of every provider sign-in. The provider's callback parks who the person is in a sealed,
// single-use, httpOnly cookie; these two routes read and spend it. No sign-in key ever sits in a URL.

const pendingRoute = createRoute({
	method: 'get',
	path: '/social/pending',
	tags: ['Auth'],
	summary: 'What the sign-in that just came back from a provider needs next',
	description: 'Reads the sign-in cookie without spending it.',
	responses: {
		200: {
			content: { 'application/json': { schema: pendingSchema } },
			description: 'A sign-in is waiting',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'No sign-in is waiting, or it has expired',
		},
	},
})

app.openapi(pendingRoute, (c) => {
	c.header('Cache-Control', 'no-store')
	const pending = readSocialPending(c)
	if (!pending) {
		return c.json(createApiError('NOT_FOUND', SOCIAL_REFUSAL_MESSAGES.expired ?? 'Expired'), 404)
	}
	return c.json(
		{
			kind: pending.kind,
			provider: pending.provider,
			...(pending.kind === 'signup' && { name: pending.name }),
			...(pending.redirect && { redirect: pending.redirect }),
		},
		200,
	)
})

const completeRoute = createRoute({
	method: 'post',
	path: '/social/complete',
	tags: ['Auth'],
	summary: 'Finish a provider sign-in',
	description:
		'Spends the sign-in cookie. A returning person gets a session key. A first-time person must send organization and role, and gets a new account and workspace.',
	request: { body: { content: { 'application/json': { schema: socialCompleteSchema } } } },
	responses: {
		200: {
			content: { 'application/json': { schema: actorWithKeySchema } },
			description: 'Signed in',
		},
		201: {
			content: { 'application/json': { schema: actorWithKeySchema } },
			description: 'Account and workspace created',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'No sign-in is waiting, or organization and role are missing',
		},
		409: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'An account with this email already exists',
		},
	},
})

app.openapi(completeRoute, async (c) => {
	c.header('Cache-Control', 'no-store')
	const db = c.get('db')
	const body = c.req.valid('json')
	const pending = readSocialPending(c)
	if (!pending) {
		return c.json(createApiError('BAD_REQUEST', SOCIAL_REFUSAL_MESSAGES.expired ?? 'Expired'), 400)
	}

	if (pending.kind === 'login') {
		clearSocialPending(c)
		const actor = await findSignInActor(db, pending.actorId)
		if (!actor) {
			return c.json(createApiError('BAD_REQUEST', SOCIAL_REFUSAL_MESSAGES.failed ?? 'Failed'), 400)
		}
		// The same key function password login uses, so the per-kind cap and the revoke on a
		// password reset apply to this sign-in too.
		const key = await completeLogin(db, actor.id, { method: pending.provider, keyKind: 'login' })
		return c.json(toActorWithKeyResponse(actor, key), 200)
	}

	// A first-time person answers the one short step before anything is created. Left unspent when
	// it is missing, so they can answer and send again.
	if (!body.organization || !body.role) {
		return c.json(
			createApiError('BAD_REQUEST', 'Organization and role are required', [
				...(!body.organization
					? [{ field: 'organization', message: 'Organization is required' }]
					: []),
				...(!body.role ? [{ field: 'role', message: 'Role is required' }] : []),
			]),
			400,
		)
	}

	clearSocialPending(c)
	try {
		const created = await createSocialAccount({
			db,
			agentStorage: c.get('agentStorage'),
			storageProvider: c.get('storageProvider'),
			sessionManager: c.get('sessionManager'),
			identity: pending.identity,
			name: pending.name,
			cardStep: body.card_step,
		})
		trackAuthCompleted(created.actor.id, { kind: 'signup', method: pending.provider })
		return c.json(
			toActorWithKeyResponse(created.actor, created.apiKey, {
				...(created.workspaceId && { workspace_id: created.workspaceId }),
				...(created.workspaceProvisioningFailed && {
					workspace_provisioning_failed: true as const,
				}),
			}),
			201,
		)
	} catch (err) {
		if (err instanceof EmailTakenError) {
			return c.json(
				createApiError(
					'CONFLICT',
					'An account with this email already exists. Sign in the way you did before.',
				),
				409,
			)
		}
		throw err
	}
})

export default app
