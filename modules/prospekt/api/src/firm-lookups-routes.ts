import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import { getOAuthPin } from '@maskin/auth'
import type { Database } from '@maskin/db'
import { actors } from '@maskin/db/schema'
import { createApiError } from '@maskin/shared'
import { eq } from 'drizzle-orm'
import { type LookupDebit, createLookupDebit } from './firm-lookup/debit'
import { trackFirmLookupCompleted } from './firm-lookup/events'
import { firmLookupsAvailable, getRegisterAdapter } from './firm-lookup/register-adapter'
import { LookupRefused, MAX_PAGE_SIZE, createFirmLookupService } from './firm-lookup/service'
import { EMPLOYEE_BANDS, type RegisterAdapter } from './firm-lookup/types'
import { type WindowLimiterLike, getProspektHost } from './host'

type Env = {
	Variables: {
		db: Database
		actorId: string
		workspaceRole?: string
		maskinSessionId?: string
	}
}

const callId = z.string().min(1).max(200).optional().openapi({
	description:
		'Your id for this call. Send the same id when you retry the same call and it is debited once. Omit it and each call is its own.',
})

const findBody = z
	.object({
		industry_code: z
			.string()
			.regex(/^\d{2,6}$/, 'industry_code must be 2 to 6 digits')
			.optional()
			.openapi({
				description: 'Industry code, 2 to 6 digits. Fewer digits match the whole branch.',
			}),
		employee_band: z
			.array(z.enum(EMPLOYEE_BANDS))
			.min(1)
			.optional()
			.openapi({ description: 'Employee bands, for example 20-49.' }),
		postcodes: z.array(z.number().int().min(1000).max(9999)).min(1).max(100).optional(),
		postcode_from: z.number().int().min(1000).max(9999).optional(),
		postcode_to: z.number().int().min(1000).max(9999).optional(),
		legal_form: z
			.array(z.enum(['sole_proprietor', 'aps', 'as', 'other']))
			.min(1)
			.optional(),
		status: z.string().min(1).max(50).optional(),
		min_age_years: z.number().min(0).max(300).optional(),
		max_age_years: z.number().min(0).max(300).optional(),
		name: z.string().min(1).max(200).optional(),
		page: z.number().int().min(1).max(200).default(1),
		page_size: z.number().int().min(1).max(MAX_PAGE_SIZE).default(20),
		call_id: callId,
	})
	.openapi('FirmFindBody')

const cvrParam = z.object({
	cvr: z.string().regex(/^\d{8}$/, 'cvr must be 8 digits'),
})

const getQuery = z.object({ call_id: callId })

const anyJson = z.record(z.string(), z.any())

/** Lookups a workspace may start in one minute, before any allowance is spent. */
export const FIRM_LOOKUPS_PER_MINUTE = 30

export interface FirmLookupDeps {
	adapter?: RegisterAdapter
	debit?: LookupDebit
	/** Tests pass their own, so a run never shares a window with another. */
	limiter?: WindowLimiterLike
}

/**
 * Firm lookups for agents already in a workspace. Both calls go through the register adapter
 * and the per-call debit. With no register adapter they answer 404 (see firmLookupsAvailable).
 * X-Workspace-Id is required, and authMiddleware has already checked the caller is a member of it,
 * so an outsider has no way in.
 */
export function createFirmLookupRoutes(deps: FirmLookupDeps = {}) {
	const host = getProspektHost()
	const { errorSchema, workspaceIdHeader } = host
	const app = new OpenAPIHono<Env>({ defaultHook: host.validationFailureHook })
	// Read on every call, so the setting is never stale. A route only reaches this after the gate
	// below, which answers 404 when there is no adapter, so the fallback is never used.
	const currentAdapter = (): RegisterAdapter => {
		const adapter = deps.adapter ?? getRegisterAdapter()
		if (!adapter) throw new Error('No register adapter')
		return adapter
	}
	// With no real register adapter (and the sample not allowed) the lookups do not exist: 404 before
	// validation, the rate limit or the debit, so nothing is charged.
	app.use('*', async (c, next) => {
		if (!deps.adapter && !firmLookupsAvailable()) {
			return c.json(createApiError('NOT_FOUND', 'Firm lookups are not available'), 404)
		}
		return next()
	})
	const limiter =
		deps.limiter ?? host.createWindowLimiter({ limit: FIRM_LOOKUPS_PER_MINUTE, windowMs: 60_000 })
	/** A per-minute brake per workspace, checked before the debit so a refused call costs nothing. */
	const overLimit = (workspaceId: string) => {
		const { allowed, retryAfterMs } = limiter.hit(workspaceId)
		return allowed ? null : Math.max(1, Math.ceil(retryAfterMs / 1000))
	}
	// The real debit needs the request's database, so the service is made per call. Tests pass a debit.
	const serviceFor = (c: { get: (k: 'db') => Database }) =>
		createFirmLookupService({
			adapter: currentAdapter(),
			debit: deps.debit ?? createLookupDebit(c.get('db')),
		})

	// A person who reached a lookup through a connected Claude or ChatGPT client (a mat_ token, so
	// the OAuth pin is set) draws the free allowance first, keyed on their email. An agent inside a
	// workspace never does. Resolved here, once per call, so the debit stays a plain seam.
	async function freeEmail(c: { get: (k: 'db' | 'actorId') => never }): Promise<string | null> {
		if (!getOAuthPin()) return null
		const [row] = await (c.get('db') as Database)
			.select({ email: actors.email })
			.from(actors)
			.where(eq(actors.id, c.get('actorId') as string))
			.limit(1)
		return row?.email ?? null
	}

	function caller(c: {
		get: (k: 'workspaceRole' | 'actorId' | 'maskinSessionId') => string | undefined
		req: { header: (n: string) => string | undefined }
	}) {
		const role = c.get('workspaceRole')
		const workspaceId = c.req.header('X-Workspace-Id')
		const actorId = c.get('actorId')
		if (role === undefined || !workspaceId || !actorId) return null
		host.assertWorkspaceWriterRole(role)
		return { workspaceId, actorId, sessionId: c.get('maskinSessionId') ?? null }
	}

	async function run<T>(
		call: 'find_firms' | 'get_firm',
		who: { workspaceId: string; actorId: string; sessionId: string | null },
		fn: () => Promise<T>,
	) {
		let ok = false
		try {
			const out = await fn()
			ok = true
			return out
		} finally {
			// Fire and forget: capture never throws and never holds the answer back.
			void trackFirmLookupCompleted({ ...who, call, ok, source: currentAdapter().source })
		}
	}

	const findRoute = createRoute({
		method: 'post',
		path: '/find',
		'x-viewer-policy': 'writer',
		tags: ['Firm lookups'],
		summary: 'Find Danish firms that fit',
		description:
			'Searches the company register for firms by industry code, employee band, postcode or range, legal form, status, age and name. Paged, with a total. Firms with advertising protection, or where the register does not say, are left out. Every value carries source, fetched-on date and stated, derived or conflicting. Requires X-Workspace-Id and a member of that workspace. Each call is debited once; send call_id to make a retry free.',
		request: {
			headers: workspaceIdHeader,
			body: { content: { 'application/json': { schema: findBody } }, required: true },
		},
		responses: {
			200: { description: 'A page of firms', content: { 'application/json': { schema: anyJson } } },
			400: {
				description: 'Invalid search',
				content: { 'application/json': { schema: errorSchema } },
			},
			402: {
				description: 'Out of allowance',
				content: { 'application/json': { schema: errorSchema } },
			},
			429: {
				description: 'Too many lookups this minute',
				content: { 'application/json': { schema: errorSchema } },
			},
		},
	})

	app.openapi(findRoute, (async (c) => {
		const who = caller(c as never)
		if (!who) return c.json(createApiError('BAD_REQUEST', 'X-Workspace-Id header is required'), 400)
		const waitS = overLimit(who.workspaceId)
		if (waitS !== null) {
			c.header('Retry-After', String(waitS))
			return c.json(
				createApiError('RATE_LIMITED', 'Too many lookups this minute, try again shortly'),
				429,
			)
		}
		const { call_id: callId, ...search } = c.req.valid('json')
		const freeAllowanceEmail = await freeEmail(c as never)
		try {
			const result = await run('find_firms', who, () =>
				serviceFor(c as never).findFirms(search, {
					workspaceId: who.workspaceId,
					actorId: who.actorId,
					sessionId: who.sessionId,
					callId,
					freeAllowanceEmail,
				}),
			)
			return c.json(result as Record<string, unknown>, 200)
		} catch (err) {
			if (err instanceof LookupRefused)
				return c.json(createApiError('PLAN_CAP_EXCEEDED', err.message), 402)
			throw err
		}
	}) as RouteHandler<typeof findRoute, Env>)

	const getRoute = createRoute({
		method: 'get',
		path: '/firms/{cvr}',
		'x-viewer-policy': 'writer',
		tags: ['Firm lookups'],
		summary: 'Read one Danish firm',
		description:
			'Reads one firm by CVR number: owners and managers with role and since, legal form, the advertising protection flag, and the register main phone marked as a main line. A firm that is advertising protected, or where the register does not say, returns only its number, the flag, the date read and a plain line (withheld true). Requires X-Workspace-Id and a member of that workspace. Each call is debited once; send call_id to make a retry free.',
		request: { headers: workspaceIdHeader, params: cvrParam, query: getQuery },
		responses: {
			200: { description: 'The firm', content: { 'application/json': { schema: anyJson } } },
			400: {
				description: 'Missing X-Workspace-Id or malformed CVR number',
				content: { 'application/json': { schema: errorSchema } },
			},
			402: {
				description: 'Out of allowance',
				content: { 'application/json': { schema: errorSchema } },
			},
			429: {
				description: 'Too many lookups this minute',
				content: { 'application/json': { schema: errorSchema } },
			},
			404: {
				description: 'No such firm',
				content: { 'application/json': { schema: errorSchema } },
			},
		},
	})

	app.openapi(getRoute, (async (c) => {
		const who = caller(c as never)
		if (!who) return c.json(createApiError('BAD_REQUEST', 'X-Workspace-Id header is required'), 400)
		const waitS = overLimit(who.workspaceId)
		if (waitS !== null) {
			c.header('Retry-After', String(waitS))
			return c.json(
				createApiError('RATE_LIMITED', 'Too many lookups this minute, try again shortly'),
				429,
			)
		}
		const { cvr } = c.req.valid('param')
		const { call_id: callId } = c.req.valid('query')
		const freeAllowanceEmail = await freeEmail(c as never)
		try {
			const result = await run('get_firm', who, () =>
				serviceFor(c as never).getFirm(cvr, {
					workspaceId: who.workspaceId,
					actorId: who.actorId,
					sessionId: who.sessionId,
					callId,
					freeAllowanceEmail,
				}),
			)
			if (!result) return c.json(createApiError('NOT_FOUND', 'No firm with that number'), 404)
			return c.json(result as unknown as Record<string, unknown>, 200)
		} catch (err) {
			if (err instanceof LookupRefused)
				return c.json(createApiError('PLAN_CAP_EXCEEDED', err.message), 402)
			throw err
		}
	}) as RouteHandler<typeof getRoute, Env>)

	return app
}
