import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { agentGrants, integrations, sessions } from '@maskin/db/schema'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { postToolChangeCard } from '../lib/access-cards/tool-change-card'
import { restoreMaskedToolValues } from '../lib/actor-tools-redaction'
import { encrypt } from '../lib/crypto'
import { createApiError, validationFailureHook } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { flatLevels, loadAgentLevels } from '../lib/integrations/agent-access'
import {
	CUSTOM_MCP_PROVIDER,
	type CustomMcpServer,
	customMcpServerSchema,
	customMcpServerWriteSchema,
	isGatewayable,
	isPublicHost,
	maskServer,
	readCustomServer,
	summarizeServer,
} from '../lib/integrations/custom-mcp'
import {
	KeychainReferenceError,
	credentialIndex,
	fillKeychainReferences,
	misplacedReferences,
	referencedVars,
} from '../lib/integrations/custom-mcp-keychain'
import { captureToolListing } from '../lib/integrations/tool-baseline'
import { recordToolJudgement } from '../lib/integrations/tool-changes'
import type { ToolPin } from '../lib/integrations/tool-fingerprint'
import { liveToolDefinitions } from '../lib/integrations/tool-live'
import {
	isPinnedLaunch,
	judgeListed,
	launchKey,
	runsInContainer,
} from '../lib/integrations/tool-trust'
import { OldTablesReadOnly, isWorkspaceMoved } from '../lib/mandates/moved-marker'
import { errorSchema, idParamSchema, workspaceIdHeader } from '../lib/openapi-schemas'
import {
	assertWorkspaceWriterRole,
	isWorkspaceHumanAdminOrOwner,
	isWorkspaceWriter,
} from '../lib/workspace-auth'
import { GatewayUpstreamError, proxyMcp } from './integrations-gateway'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		workspaceRole?: string
	}
}

// Custom MCP servers: a workspace's own tool servers, added by hand and shared with chosen
// agents through the same grants as an integration (PUT /api/integrations/:id/grants/:actorId).
// Each is one integrations row (provider 'custom-mcp'); the definition is the encrypted
// credentials blob and `config` carries only a summary every member may see. Removing one is
// DELETE /api/integrations/:id, like any integration.
const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const nameSchema = z.string().trim().min(1).max(60)

/** A save waits at most this long for the baseline probe, then saves with no baseline. */
const SAVE_PROBE_TIMEOUT_MS = 5000

const serverResponseSchema = z.object({
	id: z.string().uuid(),
	name: z.string(),
	// Env and header values come back as the mask; send the mask back to keep a value.
	server: customMcpServerSchema,
})

const writeBodySchema = z.object({ name: nameSchema, server: customMcpServerWriteSchema }).strict()

const errorResponses = {
	400: { description: 'Invalid', content: { 'application/json': { schema: errorSchema } } },
	403: { description: 'Not allowed', content: { 'application/json': { schema: errorSchema } } },
	404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
	409: { description: 'Name taken', content: { 'application/json': { schema: errorSchema } } },
}

function configFor(server: CustomMcpServer): Record<string, unknown> {
	return { custom_mcp: summarizeServer(server) }
}

async function nameTaken(
	db: Database,
	workspaceId: string,
	name: string,
	exceptId?: string,
): Promise<boolean> {
	const rows = await db
		.select({ id: integrations.id })
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, CUSTOM_MCP_PROVIDER),
				eq(integrations.status, 'active'),
				sql`lower(${integrations.displayName}) = ${name.toLowerCase()}`,
			),
		)
	return rows.some((r) => r.id !== exceptId)
}

async function loadRow(db: Database, workspaceId: string, id: string) {
	const [row] = await db
		.select()
		.from(integrations)
		.where(
			and(
				eq(integrations.id, id),
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, CUSTOM_MCP_PROVIDER),
				eq(integrations.status, 'active'),
			),
		)
		.limit(1)
	return row ?? null
}

function transportKey(server: CustomMcpServer): string {
	return JSON.stringify([
		server.type ?? null,
		server.command ?? null,
		server.url ?? null,
		server.args ?? [],
	])
}

type RefCheck = { ok: true } | { ok: false; status: 400 | 403; message: string }

/**
 * Where a server may name a saved credential, and who may point it there. A value can hold
 * `${KEYCHAIN_...}` only in env or headers, only for a credential that exists, and only if the
 * person saving may also decide who gets that credential (they saved it, or they are an admin):
 * otherwise anyone could aim a server they control at someone else's key. Re-checked when the
 * command or URL changes, since that is where a reference would be sent.
 */
async function checkReferences(
	db: Database,
	input: {
		workspaceId: string
		callerId: string
		server: CustomMcpServer
		stored: CustomMcpServer | null
	},
): Promise<RefCheck> {
	const { workspaceId, callerId, server, stored } = input
	if (misplacedReferences(server).length > 0) {
		return {
			ok: false,
			status: 400,
			message:
				'A saved credential can only be used in an environment variable or header value, written as ${KEYCHAIN_...}',
		}
	}
	const refs = referencedVars(server)
	if (refs.length === 0) return { ok: true }
	const index = await credentialIndex(db, workspaceId)
	for (const name of refs) {
		if (!index.has(name)) {
			return { ok: false, status: 400, message: `No saved credential matches ${name}` }
		}
	}
	const known = new Set(stored ? referencedVars(stored) : [])
	const targetChanged = !stored || transportKey(stored) !== transportKey(server)
	const toCheck = refs.filter((name) => targetChanged || !known.has(name))
	if (toCheck.length === 0) return { ok: true }
	const mayDecide = await isWorkspaceHumanAdminOrOwner(db, callerId, workspaceId)
	for (const name of toCheck) {
		const entry = index.get(name)
		if (entry && entry.createdBy !== callerId && !mayDecide) {
			return {
				ok: false,
				status: 403,
				message: `Only the person who saved "${entry.displayName}" or a workspace admin can use it in a tool server`,
			}
		}
	}
	return { ok: true }
}

// ── POST /api/custom-mcp-servers ─────────────────────────────────────────

const addServerRoute = createRoute({
	method: 'post',
	path: '/',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Add a custom MCP server to the workspace (humans only)',
	request: {
		headers: workspaceIdHeader,
		body: { content: { 'application/json': { schema: writeBodySchema } }, required: true },
	},
	responses: {
		201: {
			description: 'Added. No agent has it until it is granted',
			content: { 'application/json': { schema: serverResponseSchema } },
		},
		...errorResponses,
	},
})

app.openapi(addServerRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	if (c.get('actorType') !== 'human') {
		return c.json(createApiError('FORBIDDEN', 'Only a person can add a tool server'), 403)
	}
	const { name, server } = c.req.valid('json')
	if (await nameTaken(db, workspaceId, name)) {
		return c.json(createApiError('CONFLICT', 'A tool server with that name already exists'), 409)
	}

	const refCheck = await checkReferences(db, { workspaceId, callerId, server, stored: null })
	if (!refCheck.ok) {
		return c.json(
			createApiError(refCheck.status === 403 ? 'FORBIDDEN' : 'BAD_REQUEST', refCheck.message),
			refCheck.status,
		)
	}

	// The approved pins of each tool's definition, taken here from the server itself. A person
	// adding a server is the person trusting it, so it is stored as trusted by them when it could be
	// read (a hosted one) or when its command names one exact version (one that runs in the
	// container). Anything else is stored as it is and shows as Not trusted yet.
	const listing = await captureToolListing(db, {
		workspaceId,
		callerId,
		label: name,
		server,
		timeoutMs: SAVE_PROBE_TIMEOUT_MS,
	})
	const trustedAt = new Date().toISOString()
	const toStore: CustomMcpServer = listing
		? {
				...server,
				tool_fingerprints: listing.fingerprints,
				tool_pins: listing.pins,
				trusted: { by: callerId, at: trustedAt },
			}
		: runsInContainer(server) && isPinnedLaunch(server)
			? { ...server, trusted: { by: callerId, at: trustedAt, launch: launchKey(server) } }
			: server

	const created = await db.transaction(async (tx) => {
		const id = randomUUID()
		const [row] = await tx
			.insert(integrations)
			.values({
				id,
				// Unique per server: the index on (workspace, actor, provider) would otherwise let a
				// workspace hold only one.
				externalId: id,
				workspaceId,
				provider: CUSTOM_MCP_PROVIDER,
				status: 'active',
				credentials: encrypt(JSON.stringify({ server: toStore })),
				config: configFor(server),
				displayName: name,
				// Explicit grant only: a new server reaches no agent until a person picks them.
				defaultAgentAccess: 'none',
				createdBy: callerId,
			})
			.returning({ id: integrations.id })
		if (!row) throw new Error('Insert returned no row')
		await recordEvent(tx, {
			workspaceId,
			actorId: callerId,
			action: 'created',
			entityType: 'integration',
			entityId: row.id,
			data: { provider: CUSTOM_MCP_PROVIDER, name },
		})
		return row
	})

	return c.json({ id: created.id, name, server: maskServer(server) }, 201)
}) as RouteHandler<typeof addServerRoute, Env>)

// ── GET /api/custom-mcp-servers ──────────────────────────────────────────

// Only what a list row needs. Env and header values, and the keychain references inside them,
// are left out entirely rather than masked: open one by id to see those.
const listItemSchema = z.object({
	id: z.string().uuid(),
	name: z.string(),
	url: z.string().nullable(),
	status: z.string(),
})

const listServersRoute = createRoute({
	method: 'get',
	path: '/',
	tags: ['integrations'],
	summary: "List the workspace's custom MCP servers (no secret values)",
	request: { headers: workspaceIdHeader },
	responses: {
		200: {
			description: 'The active servers, by name. A stdio server has no URL',
			content: { 'application/json': { schema: z.array(listItemSchema) } },
		},
	},
})

app.openapi(listServersRoute, (async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const rows = await db
		.select()
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, CUSTOM_MCP_PROVIDER),
				eq(integrations.status, 'active'),
			),
		)
		.orderBy(sql`lower(${integrations.displayName})`)
	// A row whose definition cannot be read is skipped, as the by-id read answers 404 for it.
	const items = rows.flatMap((row) => {
		const server = readCustomServer(row)
		if (!server) return []
		return [
			{ id: row.id, name: row.displayName ?? '', url: server.url ?? null, status: row.status },
		]
	})
	return c.json(items, 200)
}) as RouteHandler<typeof listServersRoute, Env>)

// ── GET /api/custom-mcp-servers/:id ──────────────────────────────────────

const getServerRoute = createRoute({
	method: 'get',
	path: '/{id}',
	tags: ['integrations'],
	summary: 'Read a custom MCP server, with secret values masked',
	request: { headers: workspaceIdHeader, params: idParamSchema },
	responses: {
		200: {
			description: 'The server',
			content: { 'application/json': { schema: serverResponseSchema } },
		},
		404: errorResponses[404],
	},
})

app.openapi(getServerRoute, (async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')
	const row = await loadRow(db, workspaceId, id)
	const server = row ? readCustomServer(row) : null
	if (!row || !server) return c.json(createApiError('NOT_FOUND', 'Tool server not found'), 404)
	return c.json({ id, name: row.displayName ?? '', server: maskServer(server) }, 200)
}) as RouteHandler<typeof getServerRoute, Env>)

// ── PUT /api/custom-mcp-servers/:id ──────────────────────────────────────

const updateServerRoute = createRoute({
	method: 'put',
	path: '/{id}',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Change a custom MCP server (humans only)',
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
		body: { content: { 'application/json': { schema: writeBodySchema } }, required: true },
	},
	responses: {
		200: {
			description: 'Saved. Applies to sessions started after this call',
			content: { 'application/json': { schema: serverResponseSchema } },
		},
		...errorResponses,
	},
})

app.openapi(updateServerRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	if (c.get('actorType') !== 'human') {
		return c.json(createApiError('FORBIDDEN', 'Only a person can change a tool server'), 403)
	}
	const { id } = c.req.valid('param')
	const { name, server: incoming } = c.req.valid('json')

	const row = await loadRow(db, workspaceId, id)
	const stored = row ? readCustomServer(row) : null
	if (!row || !stored) return c.json(createApiError('NOT_FOUND', 'Tool server not found'), 404)
	if (
		row.createdBy !== callerId &&
		!(await isWorkspaceHumanAdminOrOwner(db, callerId, workspaceId))
	) {
		return c.json(
			createApiError(
				'FORBIDDEN',
				'Only the person who added this or a workspace admin can change it',
			),
			403,
		)
	}
	if (await nameTaken(db, workspaceId, name, id)) {
		return c.json(createApiError('CONFLICT', 'A tool server with that name already exists'), 409)
	}
	// An old list is moved to tool levels at startup. Saving over it now would drop the limit the
	// list set while its agents are still Read and write, so wait for the move.
	if (stored.allowed_tools) {
		return c.json(
			createApiError(
				'CONFLICT',
				'This server is being moved to tool levels. Try again in a minute.',
			),
			409,
		)
	}

	// A value read back masked keeps what is stored, but only while the command or URL is
	// unchanged: otherwise a mask could be used to send the stored secret somewhere new.
	const { tools, unresolved } = restoreMaskedToolValues(
		{ mcpServers: { s: incoming } },
		{ mcpServers: { s: stored } },
	)
	if (unresolved.length > 0) {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				'Re-enter the secret values: they cannot be kept when the command or URL changes',
			),
			400,
		)
	}
	const server = customMcpServerSchema.parse((tools.mcpServers as { s: unknown }).s)
	const refCheck = await checkReferences(db, { workspaceId, callerId, server, stored })
	if (!refCheck.ok) {
		return c.json(
			createApiError(refCheck.status === 403 ? 'FORBIDDEN' : 'BAD_REQUEST', refCheck.message),
			refCheck.status,
		)
	}

	// The pins are what a person approved. Saving the same server again keeps them, with the marks
	// and flags on them; pointing the server somewhere else (or having none yet) takes new ones,
	// which is reconnecting it. A server that runs in the container keeps its trust as it was: the
	// trust names the exact command, so editing the command or its arguments makes it Changed and
	// pauses it until a person approves it.
	const sameTarget = transportKey(stored) === transportKey(server)
	const container = runsInContainer(server)
	const keepTrust = container || (sameTarget && !!stored.tool_fingerprints)
	const listing = keepTrust
		? undefined
		: await captureToolListing(db, {
				workspaceId,
				callerId,
				label: name,
				server,
				timeoutMs: SAVE_PROBE_TIMEOUT_MS,
			})
	const carried: Partial<CustomMcpServer> = keepTrust
		? {
				...(stored.tool_fingerprints ? { tool_fingerprints: stored.tool_fingerprints } : {}),
				...(stored.tool_pins ? { tool_pins: stored.tool_pins } : {}),
				...(stored.changed_tools ? { changed_tools: stored.changed_tools } : {}),
				...(stored.new_tools ? { new_tools: stored.new_tools } : {}),
				...(stored.flagged_tools ? { flagged_tools: stored.flagged_tools } : {}),
				...(stored.flagged ? { flagged: stored.flagged } : {}),
				...(stored.trusted ? { trusted: stored.trusted } : {}),
			}
		: listing
			? {
					tool_fingerprints: listing.fingerprints,
					tool_pins: listing.pins,
					trusted: { by: callerId, at: new Date().toISOString() },
				}
			: {}
	const toStore: CustomMcpServer = { ...server, ...carried }

	// Pointing a gated server somewhere it cannot be gated rewrites the agents' old levels. After the
	// move those live in grants, so refuse the save rather than write rows nothing reads.
	if (!isGatewayable(server) && (await isWorkspaceMoved(db, workspaceId))) {
		return c.json(createApiError('CONFLICT', new OldTablesReadOnly().message), 409)
	}

	await db.transaction(async (tx) => {
		await tx
			.update(integrations)
			.set({
				credentials: encrypt(JSON.stringify({ server: toStore })),
				config: configFor(server),
				displayName: name,
				updatedAt: new Date(),
			})
			.where(eq(integrations.id, id))
		// Pointing a gated server somewhere it cannot be gated leaves no way to enforce Read or Draft,
		// so those levels become No access rather than quietly turning into Full.
		if (!isGatewayable(server)) {
			await tx
				.update(agentGrants)
				.set({ access: 'none' })
				.where(
					and(eq(agentGrants.integrationId, id), inArray(agentGrants.access, ['read', 'draft'])),
				)
		}
		await recordEvent(tx, {
			workspaceId,
			actorId: callerId,
			action: 'updated',
			entityType: 'integration',
			entityId: id,
			data: { provider: CUSTOM_MCP_PROVIDER, name, change: 'tool_server' },
		})
	})

	return c.json({ id, name, server: maskServer(server) }, 200)
}) as RouteHandler<typeof updateServerRoute, Env>)

// ── /api/custom-mcp-servers/:id/gateway ──────────────────────────────────
//
// The agent's way to a gated custom server (see isGatewayable): it signs in with its own key,
// Maskin holds the server's headers, and a write is refused for an agent without Read & write.
// The upstream URL comes only from the stored row, never from the request.

async function resolvesPublicly(host: string): Promise<boolean> {
	try {
		const addrs = await lookup(host, { all: true })
		return addrs.length > 0 && addrs.every((a) => isPublicHost(a.address))
	} catch {
		return false
	}
}

async function gateway(c: import('hono').Context<{ Variables: Env['Variables'] }>) {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const id = c.req.param('id') ?? ''
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId)
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	if (!z.string().uuid().safeParse(id).success) {
		return c.json(createApiError('NOT_FOUND', 'Tool server not found'), 404)
	}
	if (!(await isWorkspaceWriter(db, actorId, workspaceId))) {
		return c.json(createApiError('FORBIDDEN', 'Actor is not a member of this workspace'), 403)
	}
	const row = await loadRow(db, workspaceId, id)
	const server = row ? readCustomServer(row) : null
	if (!row || !server || !isGatewayable(server) || !server.url) {
		return c.json(createApiError('NOT_FOUND', 'Tool server not found'), 404)
	}
	const url = server.url
	const levels =
		(await loadAgentLevels(db, workspaceId, id, actorId)) ?? flatLevels('none', CUSTOM_MCP_PROVIDER)
	// The session the call comes from, so a credential allowed for only this chat counts. Taken
	// only when it is this agent's own session in this workspace.
	let session: { id: string; conversationId: string | null } | null = null
	const sessionHeader = c.req.header('x-maskin-session-id')
	if (sessionHeader && z.string().uuid().safeParse(sessionHeader).success) {
		const [row] = await db
			.select({ id: sessions.id, conversationId: sessions.conversationId })
			.from(sessions)
			.where(
				and(
					eq(sessions.id, sessionHeader),
					eq(sessions.workspaceId, workspaceId),
					eq(sessions.actorId, actorId),
				),
			)
			.limit(1)
		session = row ?? null
	}
	const label = row.displayName ?? 'This tool server'
	const resolveHeaders = async (): Promise<Record<string, string>> => {
		// The name may point somewhere private by now; check what it resolves to.
		if (!(await resolvesPublicly(new URL(url).hostname))) {
			throw new GatewayUpstreamError(
				`${row.displayName ?? 'This tool server'} points at an address Maskin will not call.`,
			)
		}
		let headers: Record<string, string>
		try {
			headers = await fillKeychainReferences(
				db,
				{
					workspaceId,
					actorId,
					conversationId: session?.conversationId ?? null,
					sessionId: session?.id ?? null,
					serverLabel: label,
					outboundTarget: new URL(url).hostname,
				},
				server.headers ?? {},
			)
		} catch (err) {
			if (err instanceof KeychainReferenceError) throw new GatewayUpstreamError(err.message)
			throw err
		}
		// A header still holding a ${PLACEHOLDER} only the container could fill is dropped.
		return Object.fromEntries(Object.entries(headers).filter(([, v]) => !/\$\{[^}]*\}/.test(v)))
	}
	// Keeps the marks and pins, and puts one card in front of the people who have the access page
	// when a tool is newly marked. A failure here never breaks the call.
	const judged = async (found: {
		changed: string[]
		added: string[]
		upgrades?: Record<string, ToolPin>
		seen?: Record<string, ToolPin>
	}) => {
		const marks = await recordToolJudgement(db, {
			workspaceId,
			integrationId: id,
			actorId,
			changed: found.changed,
			added: found.added,
			upgrades: found.upgrades,
		})
		if (marks.freshChanged.length > 0 || marks.freshAdded.length > 0) {
			await postToolChangeCard(db, {
				workspaceId,
				integrationId: id,
				agentId: actorId,
				sessionId: session?.id ?? null,
				serverName: label,
				changed: marks.freshChanged,
				added: marks.freshAdded,
				seen: found.seen ?? {},
			})
		}
	}
	return proxyMcp(c as never, {
		workspaceId,
		actorId,
		provider: CUSTOM_MCP_PROVIDER,
		label,
		integrationId: id,
		levels,
		cacheKey: `${workspaceId}:${id}`,
		upstreamUrl: url,
		// Only a row not yet moved to tool levels still has a list: it keeps being refused meanwhile.
		allowedTools: server.allowed_tools,
		toolLevels: server.tool_levels,
		toolTrust: server,
		// Judged live on a call, so a tool whose text changed is refused even if the agent never
		// listed tools first. Only a server with something approved has anything to check.
		liveTools:
			server.tool_pins || server.tool_fingerprints
				? async () => {
						const listed = await liveToolDefinitions(`${workspaceId}:${id}`, async () => {
							const headers = await resolveHeaders()
							return { url, headers }
						})
						if (!listed) return null
						const found = judgeListed(server, listed)
						await judged(found).catch(() => undefined)
						// On a trusted server only a tool with a pin (or the older fingerprint a pin is written
						// from) was approved. A call to any other name is refused as new.
						const approved =
							server.trusted && server.tool_pins
								? [
										...new Set([
											...Object.keys(server.tool_pins),
											...Object.keys(server.tool_fingerprints ?? {}),
										]),
									]
								: undefined
						return { changed: found.changed, added: found.added, approved }
					}
				: undefined,
		onJudged: (found) => judged(found),
		upstreamHeaders: resolveHeaders,
	})
}

app.on(['GET', 'POST', 'DELETE'], '/:id/gateway', gateway as never)

export default app
