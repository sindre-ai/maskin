import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { actors } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { isEmailTaken, normalizeEmail } from '../lib/account-email'
import { toActorWithKeyResponse } from '../lib/actor-response'
import { CLIENT_SOURCE_HEADER } from '../lib/analytics/knowledge-events'
import { createApiError, validationFailureHook } from '../lib/errors'
import { createWindowLimiter } from '../lib/fixed-window-limiter'
import { actorWithKeySchema, errorSchema } from '../lib/openapi-schemas'
import {
	beginRegistration,
	beginSignIn,
	beginSignUp,
	finishRegistration,
	finishSignIn,
	finishSignUp,
	listPasskeys,
	passkeysEnabled,
	removePasskey,
} from '../lib/passkeys'
import { completeLogin } from '../lib/sign-in'
import { extractClientIp } from '../lib/trusted-proxy'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
	}
}

// Brakes on the signed-out routes, per IP. Each ceremony is two calls (options, verify).
const publicLimiter = createWindowLimiter({ limit: 40, windowMs: 15 * 60 * 1000 })
// Signed-in routes, per account.
const accountLimiter = createWindowLimiter({ limit: 30, windowMs: 15 * 60 * 1000 })

/** Test-only. */
export function _resetPasskeyLimiters(): void {
	publicLimiter.reset()
	accountLimiter.reset()
}

// The browser's own JSON for a WebAuthn ceremony. The library validates its shape and signature, so
// here it only has to be an object of bounded size.
const ceremonyResponse = z.record(z.unknown())
const challengeId = z.string().min(1).max(100)

// The challenge id plus the browser's WebAuthn options. The options are the library's own JSON, so
// they are typed as any here: a record of unknown makes Hono's response type collapse to never.
const optionsResponse = z.object({ challenge_id: z.string(), options: z.any() })
const errorResponses = {
	400: { content: { 'application/json': { schema: errorSchema } }, description: 'Refused' },
	404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not available' },
	429: { content: { 'application/json': { schema: errorSchema } }, description: 'Too many' },
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

function limitedByIp(c: { req: { raw: Request; header: (n: string) => string | undefined } }) {
	const socketIp = (c.req.raw as unknown as { remoteAddress?: string }).remoteAddress
	const ip = extractClientIp(socketIp, c.req.header('X-Forwarded-For'))
	return !publicLimiter.hit(ip).allowed
}

const off = () => createApiError('NOT_FOUND', 'Not found')
const tooMany = () => createApiError('RATE_LIMITED', 'Too many attempts, try again later')
const refused = () => createApiError('BAD_REQUEST', 'The passkey could not be checked. Try again.')

// GET /passkey/config: the switch the pages read, once.
app.openapi(
	createRoute({
		method: 'get',
		path: '/passkey/config',
		tags: ['Auth'],
		summary: 'Whether passkeys are switched on',
		responses: {
			200: {
				content: { 'application/json': { schema: z.object({ enabled: z.boolean() }) } },
				description: 'The passkey switch',
			},
		},
	}),
	(c) => {
		c.header('Cache-Control', 'no-store')
		return c.json({ enabled: passkeysEnabled() }, 200)
	},
)

// POST /passkey/sign-in/options
app.openapi(
	createRoute({
		method: 'post',
		path: '/passkey/sign-in/options',
		tags: ['Auth'],
		summary: 'Start a sign-in with a passkey',
		responses: {
			200: {
				content: { 'application/json': { schema: optionsResponse } },
				description: 'A one-time challenge for the browser',
			},
			...errorResponses,
		},
	}),
	async (c) => {
		if (!passkeysEnabled()) return c.json(off(), 404)
		if (limitedByIp(c)) return c.json(tooMany(), 429)
		const { challengeId: id, options } = await beginSignIn()
		return c.json({ challenge_id: id, options }, 200)
	},
)

// POST /passkey/sign-in/verify
app.openapi(
	createRoute({
		method: 'post',
		path: '/passkey/sign-in/verify',
		tags: ['Auth'],
		summary: 'Finish a sign-in with a passkey',
		request: {
			body: {
				content: {
					'application/json': {
						schema: z.object({ challenge_id: challengeId, response: ceremonyResponse }),
					},
				},
			},
		},
		responses: {
			200: {
				content: { 'application/json': { schema: actorWithKeySchema } },
				description: 'Signed in',
			},
			401: {
				content: { 'application/json': { schema: errorSchema } },
				description: 'The passkey was not accepted',
			},
			...errorResponses,
		},
	}),
	async (c) => {
		if (!passkeysEnabled()) return c.json(off(), 404)
		if (limitedByIp(c)) return c.json(tooMany(), 429)
		const db = c.get('db')
		const body = c.req.valid('json')
		const result = await finishSignIn(db, {
			challengeId: body.challenge_id,
			response: body.response as never,
		})
		// One answer for every refusal, so a caller cannot tell an unknown passkey from a bad one.
		if (!result.ok) return c.json(createApiError('UNAUTHORIZED', 'Passkey not accepted'), 401)

		const [actor] = await db.select().from(actors).where(eq(actors.id, result.actorId)).limit(1)
		if (!actor) return c.json(createApiError('UNAUTHORIZED', 'Passkey not accepted'), 401)
		const fromIos = c.req.header(CLIENT_SOURCE_HEADER)?.trim().toLowerCase() === 'ios'
		const key = await completeLogin(db, actor.id, {
			method: 'passkey',
			keyKind: fromIos ? 'login_ios' : 'login',
		})
		return c.json(toActorWithKeyResponse(actor, key), 200)
	},
)

// POST /passkey/sign-up/options
app.openapi(
	createRoute({
		method: 'post',
		path: '/passkey/sign-up/options',
		tags: ['Auth'],
		summary: 'Start a sign-up with an email and a new passkey',
		request: {
			body: {
				content: {
					'application/json': {
						schema: z.object({
							email: z.string().trim().email(),
							name: z.string().trim().min(1).max(200),
						}),
					},
				},
			},
		},
		responses: {
			200: {
				content: { 'application/json': { schema: optionsResponse } },
				description: 'A one-time challenge for the browser',
			},
			409: {
				content: { 'application/json': { schema: errorSchema } },
				description: 'An account with this email already exists',
			},
			...errorResponses,
		},
	}),
	async (c) => {
		if (!passkeysEnabled()) return c.json(off(), 404)
		if (limitedByIp(c)) return c.json(tooMany(), 429)
		const db = c.get('db')
		const body = c.req.valid('json')
		const email = normalizeEmail(body.email)
		// Same answer sign-up gives today. A passkey sign-up never joins an existing account: the
		// email is not verified, so the person who typed it has proved nothing about it.
		if (await isEmailTaken(db, email)) {
			return c.json(
				createApiError('CONFLICT', 'Email already exists', [
					{ field: 'email', message: 'An account with this email already exists' },
				]),
				409,
			)
		}
		const { challengeId: id, options } = await beginSignUp({ email, name: body.name })
		return c.json({ challenge_id: id, options }, 200)
	},
)

// POST /passkey/sign-up/verify
app.openapi(
	createRoute({
		method: 'post',
		path: '/passkey/sign-up/verify',
		tags: ['Auth'],
		summary: 'Check the new passkey and get a one-time sign-up ticket',
		request: {
			body: {
				content: {
					'application/json': {
						schema: z.object({ challenge_id: challengeId, response: ceremonyResponse }),
					},
				},
			},
		},
		responses: {
			200: {
				content: { 'application/json': { schema: z.object({ ticket: z.string() }) } },
				description: 'Send this as passkey_ticket to POST /api/actors',
			},
			...errorResponses,
		},
	}),
	async (c) => {
		if (!passkeysEnabled()) return c.json(off(), 404)
		if (limitedByIp(c)) return c.json(tooMany(), 429)
		const body = c.req.valid('json')
		const result = await finishSignUp(c.get('db'), {
			challengeId: body.challenge_id,
			response: body.response as never,
		})
		if (!result.ok) return c.json(refused(), 400)
		return c.json({ ticket: result.ticket }, 200)
	},
)

// ── Signed-in routes: add, list and remove passkeys ─────────────────────────

const passkeyRow = z.object({
	id: z.string(),
	label: z.string().nullable(),
	created_at: z.string(),
	last_used_at: z.string().nullable(),
})

app.openapi(
	createRoute({
		method: 'get',
		path: '/passkeys',
		tags: ['Auth'],
		summary: "List the signed-in person's passkeys",
		responses: {
			200: {
				content: { 'application/json': { schema: z.array(passkeyRow) } },
				description: 'The passkeys, newest first',
			},
			...errorResponses,
		},
	}),
	async (c) => {
		if (!passkeysEnabled()) return c.json(off(), 404)
		const rows = await listPasskeys(c.get('db'), c.get('actorId'))
		const sorted = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
		return c.json(
			sorted.map((r) => ({
				id: r.id,
				label: r.label,
				created_at: r.createdAt.toISOString(),
				last_used_at: r.lastUsedAt?.toISOString() ?? null,
			})),
			200,
		)
	},
)

app.openapi(
	createRoute({
		method: 'post',
		path: '/passkeys/options',
		tags: ['Auth'],
		summary: 'Start adding a passkey to the signed-in account',
		responses: {
			200: {
				content: { 'application/json': { schema: optionsResponse } },
				description: 'A one-time challenge for the browser',
			},
			...errorResponses,
		},
	}),
	async (c) => {
		if (!passkeysEnabled()) return c.json(off(), 404)
		const db = c.get('db')
		const actorId = c.get('actorId')
		if (!accountLimiter.hit(actorId).allowed) return c.json(tooMany(), 429)
		const [actor] = await db
			.select({ id: actors.id, name: actors.name, email: actors.email, type: actors.type })
			.from(actors)
			.where(eq(actors.id, actorId))
			.limit(1)
		if (!actor || actor.type !== 'human') {
			return c.json(createApiError('BAD_REQUEST', 'Only a person can add a passkey'), 400)
		}
		const { challengeId: id, options } = await beginRegistration(db, actor)
		return c.json({ challenge_id: id, options }, 200)
	},
)

app.openapi(
	createRoute({
		method: 'post',
		path: '/passkeys',
		tags: ['Auth'],
		summary: 'Finish adding a passkey to the signed-in account',
		request: {
			body: {
				content: {
					'application/json': {
						schema: z.object({
							challenge_id: challengeId,
							response: ceremonyResponse,
							label: z.string().trim().max(60).optional(),
						}),
					},
				},
			},
		},
		responses: {
			201: {
				content: { 'application/json': { schema: z.object({ id: z.string() }) } },
				description: 'Passkey added',
			},
			...errorResponses,
		},
	}),
	async (c) => {
		if (!passkeysEnabled()) return c.json(off(), 404)
		const actorId = c.get('actorId')
		if (!accountLimiter.hit(actorId).allowed) return c.json(tooMany(), 429)
		const body = c.req.valid('json')
		const result = await finishRegistration(c.get('db'), actorId, {
			challengeId: body.challenge_id,
			response: body.response as never,
			label: body.label,
		})
		if (!result.ok) {
			return c.json(
				result.reason === 'already_registered'
					? createApiError('BAD_REQUEST', 'This passkey is already added')
					: refused(),
				400,
			)
		}
		return c.json({ id: result.passkeyId }, 201)
	},
)

app.openapi(
	createRoute({
		method: 'delete',
		path: '/passkeys/{id}',
		tags: ['Auth'],
		summary: 'Remove one of the signed-in account passkeys',
		request: { params: z.object({ id: z.string().uuid() }) },
		responses: {
			200: {
				content: { 'application/json': { schema: z.object({ ok: z.literal(true) }) } },
				description: 'Removed',
			},
			409: {
				content: { 'application/json': { schema: errorSchema } },
				description: 'The last way in to the account, so it stays',
			},
			...errorResponses,
		},
	}),
	async (c) => {
		if (!passkeysEnabled()) return c.json(off(), 404)
		const actorId = c.get('actorId')
		if (!accountLimiter.hit(actorId).allowed) return c.json(tooMany(), 429)
		const outcome = await removePasskey(c.get('db'), actorId, c.req.valid('param').id)
		if (outcome === 'not_found')
			return c.json(createApiError('NOT_FOUND', 'Passkey not found'), 404)
		if (outcome === 'last_one') {
			return c.json(
				createApiError(
					'CONFLICT',
					'This is the only way to sign in to this account. Add another passkey first.',
				),
				409,
			)
		}
		return c.json({ ok: true as const }, 200)
	},
)

export default app
