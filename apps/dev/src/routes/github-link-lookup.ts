import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { createApiError, validationFailureHook } from '../lib/errors'
import { githubLinkLookup } from '../lib/github-link-lookup/default'
import {
	type GithubLinkLookup,
	type LinkKind,
	UNAVAILABLE,
	normaliseClient,
} from '../lib/github-link-lookup/service'
import { logger } from '../lib/logger'
import { errorSchema, workspaceIdHeader } from '../lib/openapi-schemas'
import { isWorkspaceMember } from '../lib/workspace-auth'

type Env = {
	Variables: {
		db: Database
		actorId: string
	}
}

// The existing repo slug rule (letters, digits, dot, underscore, hyphen), plus: not only dots, so
// "." and ".." cannot walk the GitHub address. GitHub's own caps are 39 for an owner, 100 for a repo.
const slug = (max: number) =>
	z
		.string()
		.min(1)
		.max(max)
		.regex(/^[A-Za-z0-9._-]+$/, 'Letters, digits, dot, underscore and hyphen only')
		.refine((value) => !/^\.+$/.test(value), 'Not a valid name')

const lookupQuery = z.object({
	owner: slug(39),
	repo: slug(100),
	kind: z.enum(['pull', 'issue']),
	number: z
		.string()
		.regex(/^[1-9][0-9]{0,8}$/, 'A positive whole number of at most 9 digits')
		.transform(Number),
	// web or ios. Anything else is counted as web, so it is not rejected.
	client: z.string().max(32).optional(),
})

const lookupReply = z.object({
	ok: z.boolean(),
	kind: z.enum(['pull', 'issue']).optional(),
	repo: z.string().optional(),
	number: z.number().int().optional(),
	title: z.string().optional(),
	state: z.enum(['open', 'merged', 'closed', 'draft']).optional(),
	author: z.string().optional(),
	headBranch: z.string().optional(),
	baseBranch: z.string().optional(),
	updatedAt: z.string().optional(),
})

const lookupRoute = createRoute({
	method: 'get',
	path: '/',
	tags: ['GitHub links'],
	summary: 'Look up the state of a GitHub pull request or issue',
	description:
		'Answers only for an owner this workspace has an active GitHub connection for. Every other case is { ok: false }, with no reason given.',
	request: { headers: workspaceIdHeader, query: lookupQuery },
	responses: {
		200: {
			description: 'The pull request or issue, or { ok: false } when it cannot be shown',
			content: { 'application/json': { schema: lookupReply } },
		},
		400: { content: { 'application/json': { schema: errorSchema } }, description: 'Invalid input' },
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Not a member of the workspace',
		},
	},
})

export function createGithubLinkLookupRoutes(lookup: GithubLinkLookup<Database>) {
	const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

	app.openapi(lookupRoute, async (c) => {
		const db = c.get('db')
		const { 'x-workspace-id': workspaceId } = c.req.valid('header')
		const query = c.req.valid('query')

		// Before the cache is read, so a cached link is never served to a non-member.
		if (!(await isWorkspaceMember(db, c.get('actorId'), workspaceId))) {
			return c.json(createApiError('FORBIDDEN', 'Not a member of this workspace'), 403)
		}

		let reply: Awaited<ReturnType<typeof lookup.lookup>>
		try {
			reply = await lookup.lookup(
				db,
				workspaceId,
				{
					owner: query.owner,
					repo: query.repo,
					kind: query.kind as LinkKind,
					number: query.number,
				},
				normaliseClient(query.client),
			)
		} catch (err) {
			// A database or other server fault is still "unavailable" to the caller.
			logger.warn('github_link_lookup failed', { error: String(err) })
			reply = UNAVAILABLE
		}
		return c.json(reply, 200)
	})

	return app
}

export default createGithubLinkLookupRoutes(githubLinkLookup)
