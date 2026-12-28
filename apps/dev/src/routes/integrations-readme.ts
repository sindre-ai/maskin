import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { actors, integrations } from '@maskin/db/schema'
import { byoApiKeyEnvName, byoLoginEnvNames } from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import { probeSource } from '../lib/capabilities/probe'
import { enumerateSources } from '../lib/capabilities/sources'
import { createApiError, validationFailureHook } from '../lib/errors'
import { buildReadmeMarkdown, readmeToolKind } from '../lib/integrations/readme'
import { logger } from '../lib/logger'
import { defaultAgentAccessSchema, errorSchema, workspaceIdHeader } from '../lib/openapi-schemas'

type Env = {
	Variables: {
		db: Database
		// The system connection, set by the workspace scope middleware on the runtime login.
		systemDb?: Database
		actorId: string
	}
}

// The readme of one integration: its tools, built from what the provider's own server lists,
// with the owner and the default access from the card. Nothing here is written per provider.
const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const readmeSchema = z.object({
	integrationId: z.string().uuid(),
	provider: z.string(),
	name: z.string(),
	owner: z.object({ actorId: z.string().uuid(), name: z.string() }).nullable(),
	defaultAgentAccess: defaultAgentAccessSchema,
	/** null: this provider has no tool list Maskin can read (a saved key or login says what it is in the note). */
	tools: z
		.array(
			z.object({
				name: z.string(),
				kind: z.enum(['read', 'write']),
				description: z.string().nullable(),
			}),
		)
		.nullable(),
	note: z.string().nullable(),
	markdown: z.string(),
})

const route = createRoute({
	method: 'get',
	path: '/{id}/readme',
	tags: ['integrations'],
	summary: 'Readme of an integration: what it offers and its tools',
	request: { headers: workspaceIdHeader, params: z.object({ id: z.string().uuid() }) },
	responses: {
		200: {
			description: 'The readme',
			content: { 'application/json': { schema: readmeSchema } },
		},
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
	},
})

app.openapi(route, (async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')

	const [row] = await db
		.select({
			provider: integrations.provider,
			providerMode: integrations.providerMode,
			displayName: integrations.displayName,
			status: integrations.status,
			config: integrations.config,
			createdBy: integrations.createdBy,
			defaultAgentAccess: integrations.defaultAgentAccess,
		})
		.from(integrations)
		.where(and(eq(integrations.id, id), eq(integrations.workspaceId, workspaceId)))
		.limit(1)
	if (!row) return c.json(createApiError('NOT_FOUND', 'Integration not found'), 404)

	let owner: { actorId: string; name: string } | null = null
	if (row.createdBy) {
		// The person who connected it may have left the workspace, and on the runtime login an actor
		// who is not a member of it is hidden. Their name is read on the system connection when there
		// is one: the id comes from this workspace's own integration row.
		const [actor] = await (c.get('systemDb') ?? db)
			.select({ name: actors.name })
			.from(actors)
			.where(eq(actors.id, row.createdBy))
			.limit(1)
		if (actor) owner = { actorId: row.createdBy, name: actor.name }
	}

	const name = row.displayName?.trim() || row.provider
	// The launch injects a key, and lets a login be typed, only for an active or pending-undo
	// credential that is not switched off for agent sessions (buildKeychainEnv, keychain-typing).
	// The note says what the agent really gets, so it follows the same rule.
	const live = row.status === 'active' || row.status === 'pending_undo'
	const exposed =
		(row.config as { expose_to_agent_sessions?: boolean } | null)?.expose_to_agent_sessions !==
		false

	let tools: Array<{ name: string; kind: 'read' | 'write'; description: string | null }> | null =
		null
	let note: string | null = 'This tool has no tool list Maskin can read.'
	if (row.providerMode === 'byo_apikey') {
		// A saved key has no tools: it reaches the agent as an env var and the agent calls the
		// service's own API. Say that, instead of "no tool list", which reads as broken.
		const envName = row.displayName?.trim() ? byoApiKeyEnvName(row.displayName) : null
		if (!live) {
			note =
				"A saved API key that is not active, so it is not in the agent's environment. Reconnect it and the agent gets it again."
		} else if (!exposed) {
			note =
				"A saved API key that is switched off for agent sessions, so it is not in the agent's environment. Switch it back on for agents and the agent gets it."
		} else if (envName) {
			note = `A saved API key: it is in the agent's environment as ${envName}, and there are no tools for it. The agent calls the service's own API with the key.`
		} else {
			note =
				'A saved API key whose name has no characters an environment variable can use, so it is not in the environment. Rename it so the agent gets it.'
		}
	} else if (row.providerMode === 'byo_login') {
		// A saved login is typed through a reference Maskin swaps for the value, so the agent
		// never reads the secret. A name with no usable characters cannot be referenced.
		if (!live) {
			note =
				'A saved login that is not active, so the agent cannot sign in with it. Reconnect it and the agent can use it again.'
		} else if (!exposed) {
			note =
				'A saved login that is switched off for agent sessions, so the agent cannot sign in with it. Switch it back on for agents and the agent can use it.'
		} else if (row.displayName?.trim() && byoLoginEnvNames(row.displayName)) {
			note = `A saved login: it is never in the environment. When the service asks for a sign-in, the agent calls desktop_type with exactly {{keychain:${row.displayName.trim()}.username}} and then with {{keychain:${row.displayName.trim()}.password}} as the whole text, and Maskin swaps in the saved values.`
		} else {
			note =
				'A saved login whose name has no characters a reference can use, so the agent cannot type it. Rename it so the agent gets it.'
		}
	} else if (row.status === 'active') {
		const sources = await enumerateSources(db, workspaceId)
		const source = sources.find((s) => s.integrationId === id)
		if (source && (source.probe === 'in_process' || source.probe === 'hosted_http')) {
			try {
				await probeSource(db, workspaceId, source, (listed) => {
					tools = listed
						.map((t) => ({
							name: t.name,
							kind: readmeToolKind(t, row.provider),
							description: t.description?.trim() ? t.description.trim().slice(0, 400) : null,
						}))
						.sort((a, b) => a.name.localeCompare(b.name))
				})
				note = null
			} catch (err) {
				logger.warn('integration readme: tool list failed', {
					integrationId: id,
					error: String(err),
				})
				tools = []
				note = 'The tool list could not be read right now. Try again in a moment.'
			}
		}
	} else {
		note = 'Connect this tool to see what it offers.'
	}

	const defaultAgentAccess = row.defaultAgentAccess
	return c.json(
		{
			integrationId: id,
			provider: row.provider,
			name,
			owner,
			defaultAgentAccess,
			tools,
			note,
			markdown: buildReadmeMarkdown({
				name,
				owner: owner?.name ?? null,
				defaultAgentAccess,
				tools,
				note,
			}),
		},
		200,
	)
}) as RouteHandler<typeof route, Env>)

export default app
