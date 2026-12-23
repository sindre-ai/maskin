import { OpenAPIHono, type RouteConfig, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { actors, workspaceMembers, workspaces } from '@maskin/db/schema'
import { sendOutsiderVerifyEmail } from '@maskin/email'
import {
	createApiError,
	oauthOutsiderLinkBodySchema,
	oauthOutsiderVerifyBodySchema,
	oauthOutsiderVerifyResponseSchema,
} from '@maskin/shared'
import { asc, eq } from 'drizzle-orm'
import { getProspektHost } from './host'
import {
	buildOutsiderVerifyUrl,
	isOutsiderVerifyConfigured,
	outsiderSigninAvailable,
	signOutsiderVerifyToken,
	verifyOutsiderToken,
} from './outsider-signin'

/**
 * What the OAuth route file hands over: its own checks and helpers, so the outsider routes sit
 * behind exactly the same gate as preview, approve and deny, and the host app is not imported here.
 */
export interface OutsiderSigninDeps {
	/** The checks shared by preview, approve and deny. A refusal to send, or null to carry on. */
	gateAuthorize(caller: { actorId: string; actorType: string }): {
		status: number
		body: unknown
	} | null
	authorizeErrorResponses: RouteConfig['responses']
	failureBody(failure: unknown): unknown
	validateAuthorizeRequest(body: z.infer<typeof oauthOutsiderLinkBodySchema>):
		| { ok: false; failure: unknown }
		| {
				ok: true
				request: {
					client: { client_id: string }
					redirectUri: string
					codeChallenge: string
					state: string
					resource: string
				}
		  }
	createRateLimiter(limit: number, windowMs: number): (key: string) => boolean
	requestClientIp(c: never): string
	logger: { error(message: string, meta?: Record<string, unknown>): void }
	newWorkspaceNeedsCard(db: Database, actorId: string, actorType: string): Promise<boolean>
	// biome-ignore lint/suspicious/noExplicitAny: the host's own provisioning parameters, passed straight through
	provisionWorkspace(params: any): Promise<{ id: string } | null>
	/** True for the error provisionWorkspace throws when the owner already has a workspace. */
	isAlreadyMemberError(err: unknown): boolean
	captureOutsiderWorkspaceCreated(input: { actorId: string }): void
}

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		agentStorage: unknown
		sessionManager: unknown
		storageProvider?: unknown
	}
}

/** The part of the request context these two handlers use. */
interface Ctx<Body> {
	get(key: 'db'): Database
	get(key: 'actorId' | 'actorType'): string
	get(key: 'agentStorage' | 'sessionManager' | 'storageProvider'): unknown
	header(name: string, value: string): void
	req: { valid(target: 'json'): Body }
	json(body: unknown, status?: number): Response
}

const jsonContent = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } })

/**
 * POST /api/oauth/outsider/link and /outsider/verify, added to the OAuth routes. Nothing here
 * runs unless the instance setting is on.
 */
export function mountOutsiderSignin(
	// biome-ignore lint/suspicious/noExplicitAny: the OAuth route file's own app, whatever its Env is
	parent: OpenAPIHono<any>,
	deps: OutsiderSigninDeps,
): void {
	const { errorSchema, validationFailureHook } = getProspektHost()
	const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })
	const { gateAuthorize, logger } = deps

	// ── POST /api/oauth/outsider/link and /outsider/verify ───────────────
	//
	// A person with no workspace proves their email before one is made. link emails a signed link that
	// returns to the consent page; verify, called by the page with that link's token, makes the
	// workspace once. Both sit behind MASKIN_OUTSIDER_ACCESS_ENABLED (404 when off) on top of the
	// preview/approve/deny checks. Nothing here creates anything before the token is checked.

	// The link is a way to send mail, so it is held tighter than preview, three ways: per person, per
	// email address (one a minute, so "Send it again" cannot be hammered) and per caller address.
	const allowOutsiderLink = deps.createRateLimiter(3, 10 * 60_000)
	const allowOutsiderLinkToAddress = deps.createRateLimiter(1, 60_000)
	const allowOutsiderLinkFromIp = deps.createRateLimiter(10, 10 * 60_000)

	const outsiderErrorResponses = {
		...deps.authorizeErrorResponses,
		409: { description: 'The person already has a workspace', content: jsonContent(errorSchema) },
		503: { description: 'The email link cannot be sent here', content: jsonContent(errorSchema) },
	}

	/** The shared gate plus the outsider setting: when it is off these routes do not exist. */
	function gateOutsider(caller: { actorId: string; actorType: string }) {
		if (!outsiderSigninAvailable()) {
			return { status: 404, body: createApiError('NOT_FOUND', 'Not found') }
		}
		return gateAuthorize(caller)
	}

	const outsiderLinkRoute = createRoute({
		method: 'post',
		path: '/outsider/link',
		tags: ['oauth'],
		summary: 'Email a new person a link that confirms their address and makes their workspace',
		request: { body: { content: jsonContent(oauthOutsiderLinkBodySchema) } },
		responses: {
			200: {
				description: 'The link was sent',
				content: jsonContent(z.object({ sent: z.literal(true) })),
			},
			...outsiderErrorResponses,
		},
	})

	app.openapi(outsiderLinkRoute, (async (c: Ctx<z.infer<typeof oauthOutsiderLinkBodySchema>>) => {
		const db = c.get('db')
		const actorId = c.get('actorId')
		const body = c.req.valid('json')
		c.header('Cache-Control', 'no-store')

		const gate = gateOutsider({ actorId, actorType: c.get('actorType') })
		if (gate) return c.json(gate.body as never, gate.status as never)

		const checked = deps.validateAuthorizeRequest(body)
		if (!checked.ok) return c.json(deps.failureBody(checked.failure) as never, 400)
		const { request } = checked

		const [member] = await db
			.select({ actorId: workspaceMembers.actorId })
			.from(workspaceMembers)
			.where(eq(workspaceMembers.actorId, actorId))
			.limit(1)
		if (member) {
			return c.json(createApiError('CONFLICT', 'You already have a workspace'), 409)
		}
		if (!allowOutsiderLink(actorId) || !allowOutsiderLinkFromIp(deps.requestClientIp(c as never))) {
			c.header('Retry-After', '600')
			return c.json(createApiError('RATE_LIMITED', 'Too many tries'), 429)
		}

		const [actor] = await db
			.select({ email: actors.email })
			.from(actors)
			.where(eq(actors.id, actorId))
			.limit(1)
		if (!actor?.email || !isOutsiderVerifyConfigured()) {
			return c.json(createApiError('INTERNAL_ERROR', 'The email link is not available'), 503)
		}
		if (!allowOutsiderLinkToAddress(actor.email.trim().toLowerCase())) {
			c.header('Retry-After', '60')
			return c.json(createApiError('RATE_LIMITED', 'Too many tries'), 429)
		}
		const url = buildOutsiderVerifyUrl(
			{
				clientId: request.client.client_id,
				redirectUri: request.redirectUri,
				codeChallenge: request.codeChallenge,
				state: request.state,
				resource: request.resource,
			},
			signOutsiderVerifyToken(actorId, actor.email),
		)
		if (!url) {
			logger.error('Outsider link not sent: APP_URL is unset while RESEND_API_KEY is set')
			return c.json(createApiError('INTERNAL_ERROR', 'The email link is not available'), 503)
		}
		try {
			if (!(await sendOutsiderVerifyEmail({ to: actor.email, verifyUrl: url }))) {
				return c.json(createApiError('INTERNAL_ERROR', 'The email link is not available'), 503)
			}
		} catch (err) {
			logger.error('Outsider link email failed', {
				error: err instanceof Error ? err.name : 'unknown',
			})
			return c.json(createApiError('INTERNAL_ERROR', 'The email link is not available'), 503)
		}
		return c.json({ sent: true as const }, 200)
	}) as never)

	const outsiderVerifyRoute = createRoute({
		method: 'post',
		path: '/outsider/verify',
		tags: ['oauth'],
		summary: 'Confirm the emailed link and make the person one workspace, once',
		request: { body: { content: jsonContent(oauthOutsiderVerifyBodySchema) } },
		responses: {
			200: {
				description: 'The workspace to connect to (the same one on every repeat)',
				content: jsonContent(oauthOutsiderVerifyResponseSchema),
			},
			...outsiderErrorResponses,
		},
	})

	app.openapi(outsiderVerifyRoute, (async (
		c: Ctx<z.infer<typeof oauthOutsiderVerifyBodySchema>>,
	) => {
		const db = c.get('db')
		const actorId = c.get('actorId')
		const body = c.req.valid('json')
		c.header('Cache-Control', 'no-store')

		const gate = gateOutsider({ actorId, actorType: c.get('actorType') })
		if (gate) return c.json(gate.body as never, gate.status as never)

		const [actor] = await db
			.select({ email: actors.email })
			.from(actors)
			.where(eq(actors.id, actorId))
			.limit(1)
		const verdict = actor?.email ? verifyOutsiderToken(body.token, actor.email) : null
		// The token must name the person who is signed in: a link forwarded to someone else is refused.
		if (!verdict?.ok || verdict.actorId !== actorId) {
			return c.json(
				{
					error: 'invalid_request' as const,
					error_description: 'This link is invalid or has expired',
				},
				400,
			)
		}

		let workspaceId: string
		let created = false
		try {
			const workspace = await deps.provisionWorkspace({
				db,
				agentStorage: c.get('agentStorage'),
				storageProvider: c.get('storageProvider'),
				sessionManager: c.get('sessionManager'),
				name: 'My workspace',
				ownerActorId: actorId,
				// Same card rule as every other new workspace, so this is no way round it.
				awaitingCard: await deps.newWorkspaceNeedsCard(db, actorId, 'human'),
				onlyIfNoMembership: true,
			})
			if (!workspace)
				return c.json(createApiError('INTERNAL_ERROR', 'Failed to create workspace'), 500)
			workspaceId = workspace.id
			created = true
		} catch (err) {
			if (!deps.isAlreadyMemberError(err)) throw err
			// A repeat of the same link, or a parallel one that won: hand back the workspace that exists.
			const [existing] = await db
				.select({ id: workspaceMembers.workspaceId })
				.from(workspaceMembers)
				.innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
				.where(eq(workspaceMembers.actorId, actorId))
				.orderBy(asc(workspaces.createdAt))
				.limit(1)
			if (!existing) return c.json(createApiError('CONFLICT', 'Try again'), 409)
			workspaceId = existing.id
		}

		if (created) deps.captureOutsiderWorkspaceCreated({ actorId })
		return c.json({ workspace_id: workspaceId }, 200)
	}) as never)

	parent.route('/', app)
}
