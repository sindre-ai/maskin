import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import { evictApiKeyHash, hashPassword, revokeActorKeys, verifyPassword } from '@maskin/auth'
import type { Database } from '@maskin/db'
import { actors } from '@maskin/db/schema'
import { sendPasswordResetEmail, sendSignInLinkEmail } from '@maskin/email'
import {
	forgotPasswordSchema,
	loginSchema,
	resetPasswordSchema,
	signInLinkRequestSchema,
	signInLinkVerifySchema,
} from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { eq } from 'drizzle-orm'
import { findActorByEmail, lookupActorByEmail, normalizeEmail } from '../lib/account-email'
import { canRequestPasswordReset, resolveProviderIdentity } from '../lib/account-identities'
import { toActorWithKeyResponse } from '../lib/actor-response'
import { CLIENT_SOURCE_HEADER } from '../lib/analytics/knowledge-events'
import { createApiError, validationFailureHook } from '../lib/errors'
import { FLAGS, isSignupFlagEnabled } from '../lib/feature-flags'
import { createWindowLimiter } from '../lib/fixed-window-limiter'
import { signUpWithIdentity } from '../lib/identity-sign-up'
import { logger } from '../lib/logger'
import { actorWithKeySchema, errorSchema } from '../lib/openapi-schemas'
import {
	consumePasswordResetToken,
	createPasswordResetToken,
	resolvePasswordResetUrl,
} from '../lib/password-reset'
import { completeLogin } from '../lib/sign-in'
import {
	consumeSignInLinkToken,
	createSignInLinkToken,
	peekSignInLinkToken,
	resolveSignInLinkUrl,
} from '../lib/sign-in-link'
import { extractClientIp } from '../lib/trusted-proxy'
import type { AgentStorageManager } from '../services/agent-storage'
import type { SessionManager } from '../services/session-manager'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		sessionManager: SessionManager
		agentStorage: AgentStorageManager
		storageProvider?: StorageProvider
	}
}

// Brakes on the two signed-out reset routes. Per IP on both; per email on the request route so
// one inbox cannot be flooded. Past the per-email limit the answer stays the neutral 200 (a 429
// there would show the address has an account).
const forgotIpLimiter = createWindowLimiter({ limit: 10, windowMs: 15 * 60 * 1000 })
const forgotEmailLimiter = createWindowLimiter({ limit: 3, windowMs: 60 * 60 * 1000 })
const resetIpLimiter = createWindowLimiter({ limit: 10, windowMs: 15 * 60 * 1000 })

// The emailed sign-in link uses the same limits as password reset, on its own counters.
const linkRequestIpLimiter = createWindowLimiter({ limit: 10, windowMs: 15 * 60 * 1000 })
const linkRequestEmailLimiter = createWindowLimiter({ limit: 3, windowMs: 60 * 60 * 1000 })
const linkVerifyIpLimiter = createWindowLimiter({ limit: 10, windowMs: 15 * 60 * 1000 })

/** Test-only. */
export function _resetPasswordResetLimiters(): void {
	forgotIpLimiter.reset()
	forgotEmailLimiter.reset()
	resetIpLimiter.reset()
	linkRequestIpLimiter.reset()
	linkRequestEmailLimiter.reset()
	linkVerifyIpLimiter.reset()
}

/** Whether "Email me a link" is on. One read, shared by the methods route and both link routes. */
function emailLinkEnabled(): boolean {
	return isSignupFlagEnabled(FLAGS.EMAIL_LINK_SIGNIN)
}

const okSchema = z.object({ ok: z.literal(true) })

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

// POST /login
const loginRoute = createRoute({
	method: 'post',
	path: '/login',
	tags: ['Auth'],
	summary: 'Login with email and password',
	request: {
		body: {
			content: {
				'application/json': {
					schema: loginSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: { 'application/json': { schema: actorWithKeySchema } },
			description: 'Login successful',
		},
		401: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid credentials',
		},
	},
})

app.openapi(loginRoute, async (c) => {
	const db = c.get('db')
	const body = c.req.valid('json')

	const actor = await findActorByEmail(db, body.email)

	if (!actor || !actor.passwordHash) {
		return c.json(createApiError('UNAUTHORIZED', 'Invalid credentials'), 401)
	}

	const valid = await verifyPassword(body.password, actor.passwordHash)
	if (!valid) {
		return c.json(createApiError('UNAUTHORIZED', 'Invalid credentials'), 401)
	}

	// Stored keys are hashed, so a login mints a new key instead of reading one back. The phone app
	// names itself in X-Client-Source and gets its own kind, which keeps web logins from ever
	// revoking it through the per-kind cap. The header only picks a bucket; it grants nothing.
	const fromIos = c.req.header(CLIENT_SOURCE_HEADER)?.trim().toLowerCase() === 'ios'
	const key = await completeLogin(db, actor.id, {
		method: 'password',
		keyKind: fromIos ? 'login_ios' : 'login',
	})

	return c.json(toActorWithKeyResponse(actor, key), 200)
})

// POST /forgot-password
const forgotPasswordRoute = createRoute({
	method: 'post',
	path: '/forgot-password',
	tags: ['Auth'],
	summary: 'Email a password reset link',
	description:
		'Always answers the same 200, whether or not the email has an account with a password.',
	request: {
		body: { content: { 'application/json': { schema: forgotPasswordSchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: okSchema } },
			description: 'If the email has an account, a link was sent',
		},
		429: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Too many requests from this IP',
		},
	},
})

app.openapi(forgotPasswordRoute, async (c) => {
	const db = c.get('db')
	const body = c.req.valid('json')

	const socketIp = (c.req.raw as unknown as { remoteAddress?: string }).remoteAddress
	const ip = extractClientIp(socketIp, c.req.header('X-Forwarded-For'))
	if (!forgotIpLimiter.hit(ip).allowed) {
		return c.json(createApiError('RATE_LIMITED', 'Too many requests, try again later'), 429)
	}
	const withinEmailLimit = forgotEmailLimiter.hit(normalizeEmail(body.email)).allowed

	const actor = await findActorByEmail(db, body.email)

	if (withinEmailLimit && actor && (await canRequestPasswordReset(db, actor))) {
		const to = normalizeEmail(body.email)
		const actorId = actor.id
		// Not awaited: the token write and the send would make an existing account answer slower
		// than an unknown one. Failures are logged without the address or the token.
		void (async () => {
			const token = await createPasswordResetToken(db, actorId)
			const resetUrl = resolvePasswordResetUrl(token)
			if (!resetUrl) {
				logger.error('Password reset not sent: APP_URL is unset while RESEND_API_KEY is set')
				return
			}
			await sendPasswordResetEmail({ to, resetUrl })
		})().catch((err) => {
			logger.error('Password reset email failed', {
				error: err instanceof Error ? err.name : 'unknown',
			})
		})
	}

	return c.json({ ok: true as const }, 200)
})

// POST /reset-password
const resetPasswordRoute = createRoute({
	method: 'post',
	path: '/reset-password',
	tags: ['Auth'],
	summary: 'Set a new password with a reset link token',
	request: {
		body: { content: { 'application/json': { schema: resetPasswordSchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: okSchema } },
			description: 'Password changed; existing sign-ins ended',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'The link is invalid, used or expired',
		},
		429: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Too many attempts from this IP',
		},
	},
})

app.openapi(resetPasswordRoute, async (c) => {
	const db = c.get('db')
	const body = c.req.valid('json')

	const socketIp = (c.req.raw as unknown as { remoteAddress?: string }).remoteAddress
	const ip = extractClientIp(socketIp, c.req.header('X-Forwarded-For'))
	if (!resetIpLimiter.hit(ip).allowed) {
		return c.json(createApiError('RATE_LIMITED', 'Too many attempts, try again later'), 429)
	}

	const passwordHash = await hashPassword(body.password)
	const result = await db.transaction(async (tx) => {
		const id = await consumePasswordResetToken(tx, body.token)
		if (!id) return null
		await tx.update(actors).set({ passwordHash }).where(eq(actors.id, id))
		// Same kinds a key rotation ends (routes/actors.ts): web and iOS logins and the primary
		// key. Personal keys and agent session keys are left alone.
		const revokedKeyHashes = await revokeActorKeys(tx, id, ['primary', 'login', 'login_ios'])
		return { revokedKeyHashes }
	})
	if (!result) {
		return c.json(createApiError('BAD_REQUEST', 'This reset link is invalid or has expired'), 400)
	}

	// The eviction inside the transaction can be undone by a request that lands before the commit
	// and caches the still-live key again. Evict once more now that the revocation is visible.
	for (const keyHash of result.revokedKeyHashes) evictApiKeyHash(keyHash)

	return c.json({ ok: true as const }, 200)
})

// GET /methods
const methodsRoute = createRoute({
	method: 'get',
	path: '/methods',
	tags: ['Auth'],
	summary: 'Which extra sign-in methods the sign-up and login pages offer',
	responses: {
		200: {
			content: { 'application/json': { schema: z.object({ link: z.boolean() }) } },
			description: 'The methods that are on',
		},
	},
})

app.openapi(methodsRoute, (c) => {
	c.header('Cache-Control', 'no-store')
	return c.json({ link: emailLinkEnabled() }, 200)
})

// POST /link/request
const linkRequestRoute = createRoute({
	method: 'post',
	path: '/link/request',
	tags: ['Auth'],
	summary: 'Email a one-time sign-in link',
	description:
		'Always answers the same 200, whether or not the email has an account. A new address gets an account when the link is opened.',
	request: {
		body: { content: { 'application/json': { schema: signInLinkRequestSchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: okSchema } },
			description: 'If the address can receive email, a link was sent',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'The emailed link is not turned on',
		},
		429: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Too many requests from this IP',
		},
	},
})

app.openapi(linkRequestRoute, async (c) => {
	if (!emailLinkEnabled()) return c.json(createApiError('NOT_FOUND', 'Not found'), 404)
	const db = c.get('db')
	const body = c.req.valid('json')

	const socketIp = (c.req.raw as unknown as { remoteAddress?: string }).remoteAddress
	const ip = extractClientIp(socketIp, c.req.header('X-Forwarded-For'))
	if (!linkRequestIpLimiter.hit(ip).allowed) {
		return c.json(createApiError('RATE_LIMITED', 'Too many requests, try again later'), 429)
	}
	const to = normalizeEmail(body.email)
	// Past the per-email limit the answer stays the neutral 200 (a 429 would show the address is known).
	const withinEmailLimit = linkRequestEmailLimiter.hit(to).allowed

	if (withinEmailLimit) {
		// Not awaited, for the same reason as password reset: the write and the send must not make
		// one kind of address answer slower than another. Failures are logged without the address or
		// the token.
		void (async () => {
			const found = await lookupActorByEmail(db, to)
			// Two accounts that differ only by case: no link can say which one it is for.
			if (found.kind === 'ambiguous') return
			if (found.kind === 'found' && found.actor.type !== 'human') return
			const token = await createSignInLinkToken(db, {
				email: to,
				actorId: found.kind === 'found' ? found.actor.id : null,
			})
			const signInUrl = resolveSignInLinkUrl(token)
			if (!signInUrl) {
				logger.error('Sign-in link not sent: APP_URL is unset while RESEND_API_KEY is set')
				return
			}
			await sendSignInLinkEmail({ to, signInUrl })
		})().catch((err) => {
			logger.error('Sign-in link email failed', {
				error: err instanceof Error ? err.name : 'unknown',
			})
		})
	}

	return c.json({ ok: true as const }, 200)
})

// POST /link/verify
const linkVerifyResponseSchema = z.union([
	actorWithKeySchema,
	z.object({ status: z.literal('needs_details') }),
])

const linkVerifyRoute = createRoute({
	method: 'post',
	path: '/link/verify',
	tags: ['Auth'],
	summary: 'Sign in with the token from an emailed link',
	description:
		'A known address signs in. An address with no account answers needs_details until a name is sent, then the account and its first workspace are made. The token is spent only when someone is signed in.',
	request: {
		body: { content: { 'application/json': { schema: signInLinkVerifySchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: linkVerifyResponseSchema } },
			description: 'Signed in, or the name is still needed',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'The link is invalid, used or expired, or this address cannot use a link',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'The emailed link is not turned on',
		},
		429: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Too many attempts from this IP',
		},
	},
})

const LINK_INVALID = 'This sign-in link is invalid, has been used or has expired'

app.openapi(linkVerifyRoute, async (c) => {
	if (!emailLinkEnabled()) return c.json(createApiError('NOT_FOUND', 'Not found'), 404)
	const db = c.get('db')
	const body = c.req.valid('json')

	const socketIp = (c.req.raw as unknown as { remoteAddress?: string }).remoteAddress
	const ip = extractClientIp(socketIp, c.req.header('X-Forwarded-For'))
	if (!linkVerifyIpLimiter.hit(ip).allowed) {
		return c.json(createApiError('RATE_LIMITED', 'Too many attempts, try again later'), 429)
	}

	// Look first, spend later: an address with no account must give a name before the link is used up.
	const pending = await peekSignInLinkToken(db, body.token)
	if (!pending) return c.json(createApiError('BAD_REQUEST', LINK_INVALID), 400)
	const known = await lookupActorByEmail(db, pending.email)
	if (known.kind === 'ambiguous') {
		return c.json(createApiError('BAD_REQUEST', LINK_INVALID), 400)
	}
	if (known.kind === 'none' && !body.name) {
		return c.json({ status: 'needs_details' as const }, 200)
	}

	const spent = await db.transaction((tx) => consumeSignInLinkToken(tx, body.token))
	if (!spent) return c.json(createApiError('BAD_REQUEST', LINK_INVALID), 400)

	// The link proves the address, so the identity is verified. The identity id for this method is
	// the address itself (a link has no provider account); a changed account address is checked below.
	const identity = {
		provider: 'link' as const,
		providerUserId: spent.email,
		email: spent.email,
		emailVerified: true,
	}
	const resolution = await resolveProviderIdentity(db, identity)

	if (resolution.outcome === 'refused') {
		logger.warn('Sign-in link refused', { reason: resolution.reason })
		return c.json(
			createApiError('BAD_REQUEST', 'This address cannot sign in with a link. Use your password.'),
			400,
		)
	}

	if (resolution.outcome === 'new_account') {
		if (!body.name) return c.json(createApiError('BAD_REQUEST', LINK_INVALID), 400)
		const created = await signUpWithIdentity({
			db,
			agentStorage: c.get('agentStorage'),
			storageProvider: c.get('storageProvider'),
			sessionManager: c.get('sessionManager'),
			name: body.name,
			email: spent.email,
			identity,
			method: 'link',
			cardStep: body.card_step,
		})
		if (!created.ok) return c.json(createApiError('BAD_REQUEST', LINK_INVALID), 400)
		return c.json(
			toActorWithKeyResponse(created.actor, created.key, {
				...(created.workspaceId && { workspace_id: created.workspaceId }),
				...(created.workspaceProvisioningFailed && {
					workspace_provisioning_failed: true as const,
				}),
			}),
			200,
		)
	}

	const [actor] = await db.select().from(actors).where(eq(actors.id, resolution.actorId)).limit(1)
	// A link works only for the address the account holds now. An account whose address was changed
	// after it was linked must not be reachable from the old address.
	if (!actor || actor.type !== 'human' || normalizeEmail(actor.email ?? '') !== spent.email) {
		return c.json(createApiError('BAD_REQUEST', LINK_INVALID), 400)
	}
	const fromIos = c.req.header(CLIENT_SOURCE_HEADER)?.trim().toLowerCase() === 'ios'
	const key = await completeLogin(db, actor.id, {
		method: 'link',
		keyKind: fromIos ? 'login_ios' : 'login',
	})
	return c.json(toActorWithKeyResponse(actor, key), 200)
})

export default app
