import { randomUUID } from 'node:crypto'
import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import { rungOfAccess } from '@mandat/api'
import type { Database, Transaction } from '@maskin/db'
import {
	type AgentGrantAccess,
	type GroupLevels,
	agentChatGrants,
	agentGrants,
	integrations,
	sessions,
} from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { trackIntegrationOwnerSet } from '../lib/analytics/integration-events'
import { capturePosthogEvent } from '../lib/analytics/posthog'
import { createApiError, validationFailureHook } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { accessCovers, levelForClient, levelNotAllowed } from '../lib/integrations/access-level'
import {
	actorsAreWorkspaceAgents,
	groupsForGrant,
	isKeychainMode,
	resolveEffectiveLevel,
} from '../lib/integrations/agent-access'
import {
	removeAgentGrant,
	replaceAgentGrants,
	upsertAgentGrant,
} from '../lib/integrations/agent-grants'
import { chatLiftExpiry, isChatLiftable } from '../lib/integrations/chat-lift'
import { insertCredentialAccessLog } from '../lib/integrations/credential-audit'
import { hasDraftRow, isGatedRow } from '../lib/integrations/custom-mcp'
import { assertIcloudSendRule } from '../lib/integrations/providers/icloud/send-rule'
import {
	checkGroupLevels,
	effectiveGroupLevels,
	groupsOf,
	shownGroupLevels,
} from '../lib/integrations/tool-groups'
import { logger } from '../lib/logger'
import { allowCredentialForAgents, allowCredentialInChat } from '../lib/mandates/credential-grants'
import { isWorkspaceMoved } from '../lib/mandates/moved-marker'
import {
	agentGrantAccessSchema,
	agentGrantSchema,
	defaultAgentAccessSchema,
	errorSchema,
	groupLevelsSchema,
	workspaceIdHeader,
} from '../lib/openapi-schemas'
import { assertWorkspaceWriterRole, isWorkspaceHumanAdminOrOwner } from '../lib/workspace-auth'

import { resolveCardFromAction } from '../services/card-resolution'
import { relaunchChatSession } from '../services/chat-relaunch'
import type { SessionManager } from '../services/session-manager'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		workspaceRole?: string
		sessionManager: SessionManager
	}
}

// Agent grants for any integration: which agents may use it, and how. Keychain
// credentials are explicit-grant and on/off (stored as read_write); every other
// integration has a default for agents with no row plus per-agent overrides.
const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const grantParams = z.object({
	id: z.string().uuid(),
	actorId: z.string().uuid(),
})
const idParams = z.object({ id: z.string().uuid() })

const grantsResponseSchema = z.object({
	integrationId: z.string().uuid(),
	// 'keychain': explicit-grant, on/off. 'standard': default plus overrides.
	mode: z.enum(['keychain', 'standard']),
	defaultAgentAccess: defaultAgentAccessSchema,
	defaultGroupLevels: groupLevelsSchema.nullable().optional(),
	grants: z.array(agentGrantSchema),
})

// ── GET /api/integrations/:id/grants ─────────────────────────────────────

const getGrantsRoute = createRoute({
	method: 'get',
	path: '/{id}/grants',
	tags: ['integrations'],
	summary: 'List which agents may use an integration, and how',
	request: { headers: workspaceIdHeader, params: idParams },
	responses: {
		200: {
			description: 'Default access and explicit agent grants',
			content: { 'application/json': { schema: grantsResponseSchema } },
		},
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
	},
})

app.openapi(getGrantsRoute, (async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')

	const [row] = await db
		.select({
			provider: integrations.provider,
			providerMode: integrations.providerMode,
			defaultAgentAccess: integrations.defaultAgentAccess,
			defaultGroupLevels: integrations.defaultGroupLevels,
		})
		.from(integrations)
		.where(and(eq(integrations.id, id), eq(integrations.workspaceId, workspaceId)))
		.limit(1)
	if (!row) return c.json(createApiError('NOT_FOUND', 'Integration not found'), 404)

	const grants = await db
		.select({
			actorId: agentGrants.actorId,
			access: agentGrants.access,
			groupLevels: agentGrants.groupLevels,
		})
		.from(agentGrants)
		.where(eq(agentGrants.integrationId, id))

	// An Apple build from before Draft is shown Draft as Read (see levelForClient).
	const client = {
		source: c.req.header('x-client-source'),
		levels: c.req.header('x-client-levels'),
	}
	return c.json(
		{
			integrationId: id,
			mode: isKeychainMode(row.providerMode) ? ('keychain' as const) : ('standard' as const),
			defaultAgentAccess: levelForClient(row.defaultAgentAccess, client),
			defaultGroupLevels: shownGroupLevels(row.provider, row.defaultGroupLevels),
			grants: grants.map((g) => ({
				...g,
				access: levelForClient(g.access, client),
				// The groups as the gate reads them, including a default the row did not set.
				groupLevels: shownGroupLevels(
					row.provider,
					groupsForGrant(row.provider, g.access, g.groupLevels, row.defaultGroupLevels),
				),
			})),
		},
		200,
	)
}) as RouteHandler<typeof getGrantsRoute, Env>)

// ── shared: who may change grants, on what ───────────────────────────────

type Editable =
	| {
			ok: true
			provider: string
			providerMode: string
			gated: boolean
			drafts: boolean
			before: unknown
	  }
	| { ok: false; reason: 'not_found' | 'forbidden' | 'not_editable' | 'moved' }

/** Locks the row and checks the caller may change its grants. Humans only. */
async function loadEditable(
	db: Database,
	tx: Transaction,
	input: {
		id: string
		workspaceId: string
		callerId: string
		/** For a caller that writes a grant instead of an old row (a saved key shared from a chat). */
		allowMoved?: boolean
	},
): Promise<Editable> {
	const [row] = await tx
		.select({
			createdBy: integrations.createdBy,
			providerMode: integrations.providerMode,
			status: integrations.status,
			provider: integrations.provider,
			defaultAgentAccess: integrations.defaultAgentAccess,
			config: integrations.config,
		})
		.from(integrations)
		.where(and(eq(integrations.id, input.id), eq(integrations.workspaceId, input.workspaceId)))
		.for('update')
		.limit(1)
	if (!row) return { ok: false, reason: 'not_found' }
	if (
		row.createdBy !== input.callerId &&
		!(await isWorkspaceHumanAdminOrOwner(db, input.callerId, input.workspaceId))
	) {
		return { ok: false, reason: 'forbidden' }
	}
	if (row.status !== 'active') return { ok: false, reason: 'not_editable' }
	// After the move to grants these tables are read-only: every caller of this is a write.
	if (!input.allowMoved && (await isWorkspaceMoved(tx, input.workspaceId))) {
		return { ok: false, reason: 'moved' }
	}
	return {
		ok: true,
		provider: row.provider,
		providerMode: row.providerMode,
		gated: isGatedRow(row.config),
		drafts: hasDraftRow(row.config),
		before: row.defaultAgentAccess,
	}
}

function failure(reason: string): {
	error: ReturnType<typeof createApiError>
	status: 400 | 403 | 404 | 409
} {
	switch (reason) {
		case 'not_found':
			return { error: createApiError('NOT_FOUND', 'Integration not found'), status: 404 }
		case 'forbidden':
			return {
				error: createApiError(
					'FORBIDDEN',
					'Only the person who connected this or a workspace admin can change which agents may use it',
				),
				status: 403,
			}
		case 'not_editable':
			return {
				error: createApiError('CONFLICT', 'Access can only be changed on an active integration'),
				status: 409,
			}
		case 'moved':
			return {
				error: createApiError(
					'CONFLICT',
					'This workspace has moved to grants, so the old access levels are read-only. Change the grant instead.',
				),
				status: 409,
			}
		case 'outside':
			return {
				error: createApiError('BAD_REQUEST', 'That actor is not an agent in this workspace'),
				status: 400,
			}
		case 'custom_access':
			return {
				error: createApiError(
					'BAD_REQUEST',
					'This tool server runs inside the agent, so Maskin cannot limit it to reading: use read_write or none',
				),
				status: 400,
			}
		case 'draft_unavailable':
			return {
				error: createApiError(
					'BAD_REQUEST',
					'Draft is not available for this integration, because none of its tools only prepare something a person checks: use read, read_write or none',
				),
				status: 400,
			}
		case 'keychain_access':
			return {
				error: createApiError(
					'BAD_REQUEST',
					'A saved key or login is on or off for an agent: use read_write or none',
				),
				status: 400,
			}
		case 'not_liftable':
			return {
				error: createApiError(
					'FORBIDDEN',
					'This integration cannot be allowed for just one chat. Change its access under Settings → Integrations.',
				),
				status: 403,
			}
		case 'keychain_default':
			return {
				error: createApiError(
					'BAD_REQUEST',
					'A saved key is on or off for all other agents: use read or none',
				),
				status: 400,
			}
		default:
			if (reason.startsWith('group_draft_unavailable:')) {
				const label = groupLabel(reason)
				return {
					error: createApiError(
						'BAD_REQUEST',
						`Draft is not available for ${label}, because nothing in it can be prepared for a person to check: use read or read_write`,
					),
					status: 400,
				}
			}
			if (reason.startsWith('group_not_a_level:')) {
				return {
					error: createApiError(
						'BAD_REQUEST',
						`${groupLabel(reason)} can be set to read, draft or read_write`,
					),
					status: 400,
				}
			}
			return {
				error: createApiError('BAD_REQUEST', 'Not allowed for this integration'),
				status: 400,
			}
	}
}

/** The label in a group rejection ("group_not_a_level:Posts" is "Posts"). */
function groupLabel(reason: string): string {
	return reason.slice(reason.indexOf(':') + 1)
}

/**
 * Checks the group levels a person wants to save for a provider: unknown groups are dropped, Draft
 * is refused where the group has no draft path. Undefined stays undefined (leave what is saved),
 * and an empty result is null (clear). A rejection is a reason string for failure().
 */
function checkGroups(
	provider: string,
	input: GroupLevels | null | undefined,
): { levels: GroupLevels | null | undefined } | string {
	if (input === undefined) return { levels: undefined }
	const checked = checkGroupLevels(provider, input)
	if (checked.ok) return { levels: checked.levels }
	const label = groupsOf(provider).find((g) => g.key === checked.group)?.label ?? checked.group
	return `group_${checked.reason}:${label}`
}

const errorResponses = {
	400: { description: 'Invalid', content: { 'application/json': { schema: errorSchema } } },
	403: { description: 'Not allowed', content: { 'application/json': { schema: errorSchema } } },
	404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
	409: { description: 'Not active', content: { 'application/json': { schema: errorSchema } } },
}

// ── PUT /api/integrations/:id/grants ─────────────────────────────────────

const replaceGrantsRoute = createRoute({
	method: 'put',
	path: '/{id}/grants',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Replace every explicit agent grant on an integration (humans only)',
	request: {
		headers: workspaceIdHeader,
		params: idParams,
		body: {
			content: {
				'application/json': {
					schema: z.object({ grants: z.array(agentGrantSchema).max(100) }).strict(),
				},
			},
			required: true,
		},
	},
	responses: {
		200: {
			description: 'Saved. Applies to sessions started after this call',
			content: { 'application/json': { schema: z.object({ grants: z.array(agentGrantSchema) }) } },
		},
		...errorResponses,
	},
})

app.openapi(replaceGrantsRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const { id } = c.req.valid('param')
	const { grants } = c.req.valid('json')

	if (c.get('actorType') !== 'human') {
		return c.json(createApiError('FORBIDDEN', 'Only a person can change agent access'), 403)
	}

	const outcome = await db.transaction(async (tx) => {
		const target = await loadEditable(db, tx, { id, workspaceId, callerId })
		if (!target.ok) return target.reason
		const keychain = isKeychainMode(target.providerMode as never)
		const toSave: {
			actorId: string
			access: (typeof grants)[number]['access']
			groupLevels?: GroupLevels | null
		}[] = []
		for (const g of grants) {
			const bad = levelNotAllowed(target, g.access)
			if (bad) return bad
			const groups = checkGroups(target.provider, g.groupLevels)
			if (typeof groups === 'string') return groups
			toSave.push({ actorId: g.actorId, access: g.access, groupLevels: groups.levels })
		}
		if (
			!(await actorsAreWorkspaceAgents(
				tx,
				workspaceId,
				grants.map((g) => g.actorId),
			))
		) {
			return 'outside' as const
		}
		const { before, after } = await replaceAgentGrants(tx, {
			workspaceId,
			integrationId: id,
			grants: toSave,
			createdBy: callerId,
		})
		if (keychain) {
			await insertCredentialAccessLog(tx, {
				workspaceId,
				integrationId: id,
				actorId: callerId,
				action: 'scope_changed',
				source: 'admin_ui',
				requestId: `grant-change:${id}:${randomUUID()}`,
			})
		}
		await recordEvent(tx, {
			workspaceId,
			actorId: callerId,
			action: 'updated',
			entityType: 'integration',
			entityId: id,
			data: {
				change: 'agent_grants',
				provider: target.provider,
				grants_before: before,
				grants_after: after,
			},
		})
		return after
	})

	if (typeof outcome === 'string') {
		const f = failure(outcome)
		return c.json(f.error, f.status)
	}
	return c.json({ grants: outcome }, 200)
}) as RouteHandler<typeof replaceGrantsRoute, Env>)

// ── PUT /api/integrations/:id/grants/:actorId ────────────────────────────

const putGrantRoute = createRoute({
	method: 'put',
	path: '/{id}/grants/{actorId}',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Give an agent access to an integration, or change it (humans only)',
	request: {
		headers: workspaceIdHeader,
		params: grantParams,
		body: {
			content: {
				'application/json': {
					schema: z
						.object({
							access: agentGrantAccessSchema,
							// Left out: the groups already saved stay. null clears them.
							groupLevels: groupLevelsSchema.nullable().optional(),
						})
						.strict(),
				},
			},
			required: true,
		},
	},
	responses: {
		200: {
			description: 'Saved. Applies to sessions started after this call',
			content: { 'application/json': { schema: agentGrantSchema } },
		},
		...errorResponses,
	},
})

app.openapi(putGrantRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const { id, actorId } = c.req.valid('param')
	const { access, groupLevels: wantedGroups } = c.req.valid('json')

	// Grants come from a person, never from a session.
	if (c.get('actorType') !== 'human') {
		return c.json(createApiError('FORBIDDEN', 'Only a person can change agent access'), 403)
	}

	let provider = ''
	let savedGroups: GroupLevels | null = null
	let previousAccess: AgentGrantAccess | null = null
	const outcome = await db.transaction(async (tx) => {
		const target = await loadEditable(db, tx, { id, workspaceId, callerId })
		if (!target.ok) return target.reason
		provider = target.provider
		const bad = levelNotAllowed(target, access)
		if (bad) return bad
		const groups = checkGroups(target.provider, wantedGroups)
		if (typeof groups === 'string') return groups
		if (!(await actorsAreWorkspaceAgents(tx, workspaceId, [actorId]))) return 'outside' as const

		const [had] = await tx
			.select({ groupLevels: agentGrants.groupLevels })
			.from(agentGrants)
			.where(and(eq(agentGrants.integrationId, id), eq(agentGrants.actorId, actorId)))
			.limit(1)
		const previous = await upsertAgentGrant(tx, {
			workspaceId,
			integrationId: id,
			actorId,
			access,
			groupLevels: groups.levels,
			createdBy: callerId,
		})
		// What was saved for the agent after the write: the groups sent, else its own, else (a new
		// entry) the default's, as upsertAgentGrant decides.
		const [now] = await tx
			.select({ groupLevels: agentGrants.groupLevels })
			.from(agentGrants)
			.where(and(eq(agentGrants.integrationId, id), eq(agentGrants.actorId, actorId)))
			.limit(1)
		savedGroups = now?.groupLevels ?? null
		if (isKeychainMode(target.providerMode as never)) {
			await insertCredentialAccessLog(tx, {
				workspaceId,
				integrationId: id,
				actorId: callerId,
				action: 'scope_changed',
				source: 'admin_ui',
				requestId: `grant-change:${id}:${randomUUID()}`,
			})
		}
		await recordEvent(tx, {
			workspaceId,
			actorId: callerId,
			action: 'updated',
			entityType: 'integration',
			entityId: id,
			data: {
				change: 'agent_grant',
				provider: target.provider,
				agent_id: actorId,
				access_before: previous,
				access_after: access,
				group_levels_before: had?.groupLevels ?? null,
				group_levels_after: savedGroups,
			},
		})
		previousAccess = previous
		return 'saved' as const
	})

	if (outcome !== 'saved') {
		const f = failure(outcome)
		return c.json(f.error, f.status)
	}
	// One rung change, counts and ids only: no names, no text. Not sent when nothing moved.
	if (previousAccess !== access) {
		void capturePosthogEvent('grant_changed', callerId, {
			workspace_id: workspaceId,
			agent_id: actorId,
			capability: `tool:${provider}`,
			old_rung: previousAccess ? rungOfAccess(previousAccess) : null,
			new_rung: rungOfAccess(access),
		})
	}
	return c.json({ actorId, access, groupLevels: shownGroupLevels(provider, savedGroups) }, 200)
}) as RouteHandler<typeof putGrantRoute, Env>)

// ── PUT /api/integrations/:id/owner ──────────────────────────────────────

const putOwnerRoute = createRoute({
	method: 'put',
	path: '/{id}/owner',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Pick the one agent that owns an integration, or clear it (humans only)',
	request: {
		headers: workspaceIdHeader,
		params: idParams,
		body: {
			content: {
				'application/json': {
					schema: z.object({ actorId: z.string().uuid().nullable() }).strict(),
				},
			},
			required: true,
		},
	},
	responses: {
		200: {
			description: 'Saved',
			content: {
				'application/json': {
					schema: z.object({ ownerActorId: z.string().uuid().nullable() }),
				},
			},
		},
		...errorResponses,
	},
})

app.openapi(putOwnerRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const { id } = c.req.valid('param')
	const { actorId } = c.req.valid('json')

	// The owner is picked by a person, never by an agent for itself.
	if (c.get('actorType') !== 'human') {
		return c.json(createApiError('FORBIDDEN', 'Only a person can pick an integration owner'), 403)
	}

	const outcome = await db.transaction(async (tx) => {
		const target = await loadEditable(db, tx, { id, workspaceId, callerId })
		if (!target.ok) return target.reason
		if (actorId && !(await actorsAreWorkspaceAgents(tx, workspaceId, [actorId]))) {
			return 'outside' as const
		}
		const [previous] = await tx
			.select({ owner: integrations.ownerActorId })
			.from(integrations)
			.where(eq(integrations.id, id))
			.limit(1)
		await tx
			.update(integrations)
			.set({ ownerActorId: actorId, updatedAt: new Date() })
			.where(and(eq(integrations.id, id), eq(integrations.workspaceId, workspaceId)))
		await recordEvent(tx, {
			workspaceId,
			actorId: callerId,
			action: 'updated',
			entityType: 'integration',
			entityId: id,
			data: {
				change: 'owner',
				provider: target.provider,
				owner_before: previous?.owner ?? null,
				owner_after: actorId,
			},
		})
		return { provider: target.provider }
	})

	if (typeof outcome === 'string') {
		const f = failure(outcome)
		return c.json(f.error, f.status)
	}
	if (actorId) {
		// The level the new owner has now, read after the save. Never fails the save.
		const level = await resolveEffectiveLevel(db, workspaceId, id, actorId, null).catch(() => null)
		void trackIntegrationOwnerSet({
			integrationId: id,
			provider: outcome.provider,
			workspaceId,
			actorId: callerId,
			ownerActorId: actorId,
			accessLevel: level ?? 'none',
			// Set by the daily check task, and the readme by its own task: neither exists yet.
			dailyCheckTriggerId: null,
			hasReadme: false,
		})
	}
	return c.json({ ownerActorId: actorId }, 200)
}) as RouteHandler<typeof putOwnerRoute, Env>)

// ── DELETE /api/integrations/:id/grants/:actorId ─────────────────────────

const deleteGrantRoute = createRoute({
	method: 'delete',
	path: '/{id}/grants/{actorId}',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Remove an agent grant (humans only). The agent falls back to the default',
	request: { headers: workspaceIdHeader, params: grantParams },
	responses: {
		200: {
			description: 'Removed. Applies to sessions started after this call',
			content: { 'application/json': { schema: z.object({ actorId: z.string().uuid() }) } },
		},
		...errorResponses,
	},
})

app.openapi(deleteGrantRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const { id, actorId } = c.req.valid('param')

	if (c.get('actorType') !== 'human') {
		return c.json(createApiError('FORBIDDEN', 'Only a person can change agent access'), 403)
	}

	const outcome = await db.transaction(async (tx) => {
		const target = await loadEditable(db, tx, { id, workspaceId, callerId })
		if (!target.ok) return target.reason
		const previous = await removeAgentGrant(tx, { integrationId: id, actorId })
		// Without its own row the agent falls back to the default, which may be a way to send.
		await assertIcloudSendRule(tx, workspaceId, [actorId])
		// Turning a saved credential off for an agent also ends every chat-scoped Allow.
		const chatRemoved = await tx
			.delete(agentChatGrants)
			.where(and(eq(agentChatGrants.integrationId, id), eq(agentChatGrants.actorId, actorId)))
			.returning({ id: agentChatGrants.id })
		if (previous === null && chatRemoved.length === 0) return 'saved' as const
		if (isKeychainMode(target.providerMode as never)) {
			await insertCredentialAccessLog(tx, {
				workspaceId,
				integrationId: id,
				actorId: callerId,
				action: 'scope_changed',
				source: 'admin_ui',
				requestId: `grant-change:${id}:${randomUUID()}`,
			})
		}
		await recordEvent(tx, {
			workspaceId,
			actorId: callerId,
			action: 'updated',
			entityType: 'integration',
			entityId: id,
			data: {
				change: 'agent_grant',
				provider: target.provider,
				agent_id: actorId,
				access_before: previous,
				access_after: null,
				chats_removed: chatRemoved.length,
			},
		})
		return 'saved' as const
	})

	if (outcome !== 'saved') {
		const f = failure(outcome)
		return c.json(f.error, f.status)
	}
	return c.json({ actorId }, 200)
}) as RouteHandler<typeof deleteGrantRoute, Env>)

// ── DELETE /api/integrations/:id/chat-grants/:grantId ────────────────────

const deleteChatGrantRoute = createRoute({
	method: 'delete',
	path: '/{id}/chat-grants/{grantId}',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Remove one chat-only grant (humans only). The next call from that chat is refused',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), grantId: z.string().uuid() }),
	},
	responses: {
		200: {
			description: 'Removed',
			content: { 'application/json': { schema: z.object({ grantId: z.string().uuid() }) } },
		},
		...errorResponses,
	},
})

app.openapi(deleteChatGrantRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const { id, grantId } = c.req.valid('param')

	if (c.get('actorType') !== 'human') {
		return c.json(createApiError('FORBIDDEN', 'Only a person can change agent access'), 403)
	}

	const outcome = await db.transaction(async (tx) => {
		const target = await loadEditable(db, tx, { id, workspaceId, callerId })
		if (!target.ok) return target.reason
		const [removed] = await tx
			.delete(agentChatGrants)
			.where(
				and(
					eq(agentChatGrants.id, grantId),
					eq(agentChatGrants.integrationId, id),
					eq(agentChatGrants.workspaceId, workspaceId),
				),
			)
			.returning({
				actorId: agentChatGrants.actorId,
				conversationId: agentChatGrants.conversationId,
			})
		if (!removed) return 'grant_not_found' as const
		if (isKeychainMode(target.providerMode as never)) {
			await insertCredentialAccessLog(tx, {
				workspaceId,
				integrationId: id,
				actorId: callerId,
				action: 'scope_changed',
				source: 'admin_ui',
				requestId: `grant-change:${id}:${randomUUID()}`,
			})
		}
		await recordEvent(tx, {
			workspaceId,
			actorId: callerId,
			action: 'updated',
			entityType: 'integration',
			entityId: id,
			data: {
				change: 'agent_grant',
				provider: target.provider,
				agent_id: removed.actorId,
				access_after: null,
				via: 'settings',
				scope: 'chat',
				conversation_id: removed.conversationId,
			},
		})
		return 'saved' as const
	})

	if (outcome === 'grant_not_found') {
		return c.json(createApiError('NOT_FOUND', 'Chat grant not found'), 404)
	}
	if (outcome !== 'saved') {
		const f = failure(outcome)
		return c.json(f.error, f.status)
	}
	return c.json({ grantId }, 200)
}) as RouteHandler<typeof deleteChatGrantRoute, Env>)

// ── PUT /api/integrations/:id/default-access ─────────────────────────────

const putDefaultRoute = createRoute({
	method: 'put',
	path: '/{id}/default-access',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Set what agents without their own grant may do (humans only)',
	request: {
		headers: workspaceIdHeader,
		params: idParams,
		body: {
			content: {
				'application/json': {
					schema: z
						.object({
							defaultAgentAccess: defaultAgentAccessSchema,
							// Left out: the groups already saved stay. null clears them.
							defaultGroupLevels: groupLevelsSchema.nullable().optional(),
						})
						.strict(),
				},
			},
			required: true,
		},
	},
	responses: {
		200: {
			description: 'Saved. Applies to sessions started after this call',
			content: {
				'application/json': {
					schema: z.object({
						defaultAgentAccess: defaultAgentAccessSchema,
						defaultGroupLevels: groupLevelsSchema.nullable().optional(),
					}),
				},
			},
		},
		...errorResponses,
	},
})

app.openapi(putDefaultRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const { id } = c.req.valid('param')
	const { defaultAgentAccess, defaultGroupLevels: wantedGroups } = c.req.valid('json')

	if (c.get('actorType') !== 'human') {
		return c.json(createApiError('FORBIDDEN', 'Only a person can change agent access'), 403)
	}

	let provider = ''
	let savedGroups: GroupLevels | null = null
	const outcome = await db.transaction(async (tx) => {
		const target = await loadEditable(db, tx, { id, workspaceId, callerId })
		if (!target.ok) return target.reason
		provider = target.provider
		// A saved key's default is on ('read') or off ('none'). read_write would show as set but
		// be off at the server (see effectiveAccess), so it is refused rather than stored.
		if (isKeychainMode(target.providerMode as never) && defaultAgentAccess === 'read_write') {
			return 'keychain_default' as const
		}
		// Draft is only for a provider with a draft tool, as for a single agent's grant.
		const badDefault = levelNotAllowed(target, defaultAgentAccess)
		if (badDefault === 'draft_unavailable') return badDefault
		const groups = checkGroups(target.provider, wantedGroups)
		if (typeof groups === 'string') return groups
		const [had] = await tx
			.select({ defaultGroupLevels: integrations.defaultGroupLevels })
			.from(integrations)
			.where(eq(integrations.id, id))
			.limit(1)
		savedGroups = groups.levels === undefined ? (had?.defaultGroupLevels ?? null) : groups.levels
		await tx
			.update(integrations)
			.set({ defaultAgentAccess, defaultGroupLevels: savedGroups, updatedAt: new Date() })
			.where(eq(integrations.id, id))
		// The default reaches every agent with no row of its own: iCloud Read must not open to one that
		// can send, and a new way to send must not reach one that holds iCloud Read.
		await assertIcloudSendRule(tx, workspaceId, 'all')
		// A saved key's default decides which agents may read the secret, so it is audited
		// the same way a per-agent change is.
		if (isKeychainMode(target.providerMode as never)) {
			await insertCredentialAccessLog(tx, {
				workspaceId,
				integrationId: id,
				actorId: callerId,
				action: 'scope_changed',
				source: 'admin_ui',
				requestId: `grant-change:${id}:${randomUUID()}`,
			})
		}
		await recordEvent(tx, {
			workspaceId,
			actorId: callerId,
			action: 'updated',
			entityType: 'integration',
			entityId: id,
			data: {
				change: 'default_agent_access',
				provider: target.provider,
				access_before: target.before,
				access_after: defaultAgentAccess,
				group_levels_before: had?.defaultGroupLevels ?? null,
				group_levels_after: savedGroups,
			},
		})
		return 'saved' as const
	})

	if (outcome !== 'saved') {
		const f = failure(outcome)
		return c.json(f.error, f.status)
	}
	return c.json(
		{ defaultAgentAccess, defaultGroupLevels: shownGroupLevels(provider, savedGroups) },
		200,
	)
}) as RouteHandler<typeof putDefaultRoute, Env>)

// ── POST /api/integrations/:id/allow-from-chat ───────────────────────────

const allowFromChatRoute = createRoute({
	method: 'post',
	path: '/{id}/allow-from-chat',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Let the agent that asked in a chat use this saved credential (humans only)',
	request: {
		headers: workspaceIdHeader,
		params: idParams,
		body: {
			content: {
				'application/json': {
					schema: z
						.object({
							sessionId: z.string().uuid(),
							// 'chat': only this conversation. 'always': until a person removes it.
							scope: z.enum(['chat', 'always']).default('always'),
						})
						.strict(),
				},
			},
			required: true,
		},
	},
	responses: {
		200: {
			description: 'Granted. relaunch says whether the agent was restarted to pick it up',
			content: {
				'application/json': {
					schema: z.object({
						actorId: z.string().uuid(),
						relaunch: z.enum(['stopped', 'failed']),
					}),
				},
			},
		},
		...errorResponses,
	},
})

app.openapi(allowFromChatRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const { id } = c.req.valid('param')
	const { sessionId, scope } = c.req.valid('json')

	if (c.get('actorType') !== 'human') {
		return c.json(createApiError('FORBIDDEN', 'Only a person can change agent access'), 403)
	}

	// The agent is the one whose session asked: the card cannot name anyone else.
	const [session] = await db
		.select({ actorId: sessions.actorId, conversationId: sessions.conversationId })
		.from(sessions)
		.where(and(eq(sessions.id, sessionId), eq(sessions.workspaceId, workspaceId)))
		.limit(1)
	if (!session) return c.json(createApiError('NOT_FOUND', 'Session not found'), 404)
	if (scope === 'chat' && !session.conversationId) {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				'This session is not in a chat, so it cannot be allowed for one',
			),
			400,
		)
	}

	const outcome = await db.transaction(async (tx) => {
		const target = await loadEditable(db, tx, { id, workspaceId, callerId, allowMoved: true })
		if (!target.ok) return target.reason
		if (!isKeychainMode(target.providerMode as never)) return 'not_keychain' as const
		if (!(await actorsAreWorkspaceAgents(tx, workspaceId, [session.actorId]))) {
			return 'outside' as const
		}
		let previous: string | null = null
		if (await isWorkspaceMoved(tx, workspaceId)) {
			// A moved workspace keeps its access in grants: write the grant a person just allowed.
			const cause = 'Allowed from a chat card'
			if (scope === 'chat' && session.conversationId) {
				previous = await allowCredentialInChat(tx, {
					workspaceId,
					integrationId: id,
					agentId: session.actorId,
					conversationId: session.conversationId,
					setBy: callerId,
					cause,
				})
			} else {
				const before = await allowCredentialForAgents(tx, {
					workspaceId,
					integrationId: id,
					agentIds: [session.actorId],
					setBy: callerId,
					cause,
				})
				previous = before.get(session.actorId) ?? null
			}
		} else if (scope === 'chat' && session.conversationId) {
			await tx
				.insert(agentChatGrants)
				.values({
					workspaceId,
					integrationId: id,
					actorId: session.actorId,
					conversationId: session.conversationId,
					createdBy: callerId,
				})
				.onConflictDoNothing()
			await assertIcloudSendRule(tx, workspaceId, [session.actorId])
		} else {
			previous = await upsertAgentGrant(tx, {
				workspaceId,
				integrationId: id,
				actorId: session.actorId,
				access: 'read_write',
				createdBy: callerId,
			})
		}
		await insertCredentialAccessLog(tx, {
			workspaceId,
			integrationId: id,
			actorId: callerId,
			action: 'scope_changed',
			source: 'chat_card',
			requestId: `grant-change:${id}:${randomUUID()}`,
		})
		await recordEvent(tx, {
			workspaceId,
			actorId: callerId,
			action: 'updated',
			entityType: 'integration',
			entityId: id,
			data: {
				change: 'agent_grant',
				provider: target.provider,
				agent_id: session.actorId,
				access_before: previous,
				access_after: 'read_write',
				via: 'chat_card',
				scope,
				...(scope === 'chat' ? { conversation_id: session.conversationId } : {}),
			},
		})
		return 'saved' as const
	})

	if (outcome === 'not_keychain') {
		return c.json(
			createApiError('BAD_REQUEST', 'Only a saved key or login can be shared from a chat'),
			400,
		)
	}
	if (outcome !== 'saved') {
		const f = failure(outcome)
		return c.json(f.error, f.status)
	}

	await resolveCardFromAction(db, {
		sessionId,
		key: 'keychain_access_request',
		integrationId: id,
		byActorId: callerId,
		at: new Date(),
		outcome: 'done',
	})

	// The running session has no credential in its environment: stop it, and the next
	// message starts a fresh one that does. Never fails the grant, which already committed.
	const relaunch = await relaunchChatSession(
		{ db, sessionManager: c.get('sessionManager') },
		{ workspaceId, originSessionId: sessionId },
	).catch((err: unknown) => {
		logger.error('Relaunch after a chat access grant threw', {
			workspaceId,
			sessionId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return 'failed' as const
	})
	return c.json({ actorId: session.actorId, relaunch }, 200)
}) as RouteHandler<typeof allowFromChatRoute, Env>)

// ── POST /api/integrations/:id/decline-from-chat ─────────────────────────

const declineFromChatRoute = createRoute({
	method: 'post',
	path: '/{id}/decline-from-chat',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Record that a person pressed Not now on an access card (humans only)',
	request: {
		headers: workspaceIdHeader,
		params: idParams,
		body: {
			content: {
				'application/json': {
					schema: z.object({ sessionId: z.string().uuid() }).strict(),
				},
			},
			required: true,
		},
	},
	responses: {
		200: {
			description: 'Recorded. Nothing is granted and no session is restarted',
			content: { 'application/json': { schema: z.object({ actorId: z.string().uuid() }) } },
		},
		...errorResponses,
	},
})

app.openapi(declineFromChatRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const { id } = c.req.valid('param')
	const { sessionId } = c.req.valid('json')

	if (c.get('actorType') !== 'human') {
		return c.json(createApiError('FORBIDDEN', 'Only a person can change agent access'), 403)
	}

	const [session] = await db
		.select({ actorId: sessions.actorId, conversationId: sessions.conversationId })
		.from(sessions)
		.where(and(eq(sessions.id, sessionId), eq(sessions.workspaceId, workspaceId)))
		.limit(1)
	if (!session) return c.json(createApiError('NOT_FOUND', 'Session not found'), 404)

	// Same who-may-click rule as Allow. Only a row in the event table: no grant, no relaunch.
	const outcome = await db.transaction(async (tx) => {
		const target = await loadEditable(db, tx, { id, workspaceId, callerId })
		if (!target.ok) return target.reason
		await recordEvent(tx, {
			workspaceId,
			actorId: callerId,
			action: 'updated',
			entityType: 'integration',
			entityId: id,
			data: {
				change: 'chat_access_card',
				outcome: 'declined',
				provider: target.provider,
				session_id: sessionId,
				agent_id: session.actorId,
				conversation_id: session.conversationId,
			},
		})
		return 'saved' as const
	})

	if (outcome !== 'saved') {
		const f = failure(outcome)
		return c.json(f.error, f.status)
	}
	return c.json({ actorId: session.actorId }, 200)
}) as RouteHandler<typeof declineFromChatRoute, Env>)

// ── POST /api/integrations/:id/allow-access ──────────────────────────────

const allowAccessRoute = createRoute({
	method: 'post',
	path: '/{id}/allow-access',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Let the agent that asked in a chat use a connected integration (humans only)',
	request: {
		headers: workspaceIdHeader,
		params: idParams,
		body: {
			content: {
				'application/json': {
					schema: z
						.object({
							sessionId: z.string().uuid(),
							level: z.enum(['read', 'draft', 'read_write']),
							// 'chat': read_write for 8 hours in the conversation that asked, for the
							// providers in chat-lift.ts only. 'always': a standing level, as in Settings.
							scope: z.enum(['chat', 'always']).default('always'),
							// The groups of actions the agent asked for (posts, messages) and the level it needs
							// in each. The level above is the lowest that does the rest of the job.
							groups: groupLevelsSchema.optional(),
							// A person's pick on the card: give it to this agent instead of the one that
							// asked. Only for a standing level, and only a person can send the call at all.
							agentId: z.string().uuid().optional(),
						})
						.strict(),
				},
			},
			required: true,
		},
	},
	responses: {
		200: {
			description:
				'Allowed. changed is false when the agent already had that much. relaunch says whether the agent was restarted to pick it up',
			content: {
				'application/json': {
					schema: z.object({
						actorId: z.string().uuid(),
						changed: z.boolean(),
						relaunch: z.enum(['stopped', 'failed']),
					}),
				},
			},
		},
		...errorResponses,
	},
})

app.openapi(allowAccessRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const { id } = c.req.valid('param')
	const { sessionId, level, scope, groups: askedGroups, agentId } = c.req.valid('json')

	if (c.get('actorType') !== 'human') {
		return c.json(createApiError('FORBIDDEN', 'Only a person can change agent access'), 403)
	}

	// The agent is the one whose session asked, unless the person picked another one on the card.
	const [session] = await db
		.select({ actorId: sessions.actorId, conversationId: sessions.conversationId })
		.from(sessions)
		.where(and(eq(sessions.id, sessionId), eq(sessions.workspaceId, workspaceId)))
		.limit(1)
	if (!session) return c.json(createApiError('NOT_FOUND', 'Session not found'), 404)
	if (scope === 'chat' && askedGroups && Object.keys(askedGroups).length > 0) {
		return c.json(
			createApiError('BAD_REQUEST', 'Allow in this chat does not cover action groups'),
			400,
		)
	}
	if (agentId && scope === 'chat') {
		return c.json(
			createApiError('BAD_REQUEST', 'Allow in this chat is for the agent that asked, not another'),
			400,
		)
	}
	const targetActorId = agentId ?? session.actorId
	if (scope === 'chat' && (!session.conversationId || level !== 'read_write')) {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				'Allow in this chat gives Full access for one chat, so it needs a chat session and the read_write level',
			),
			400,
		)
	}

	const outcome = await db.transaction(async (tx) => {
		const target = await loadEditable(db, tx, { id, workspaceId, callerId })
		if (!target.ok) return target.reason
		// A saved key or login is shared with request_keychain_access, not by level.
		if (isKeychainMode(target.providerMode as never)) return 'not_standard' as const
		const bad = levelNotAllowed(target, level)
		if (bad) return bad
		// The list is code, not config: any other provider is refused here, whatever the card said.
		if (scope === 'chat' && !isChatLiftable(target.provider)) return 'not_liftable' as const
		if (!(await actorsAreWorkspaceAgents(tx, workspaceId, [targetActorId]))) {
			return 'outside' as const
		}
		const asked = checkGroups(target.provider, askedGroups)
		if (typeof asked === 'string') return asked
		// Never narrows: an agent that already has this much (a grant or the default) keeps it.
		// The integration as a whole (no tool): what the agent already has, so a request never narrows it.
		const current = await resolveEffectiveLevel(tx, workspaceId, id, targetActorId, null)
		// The groups to raise: those where what the agent has now (its group level, else its level
		// for the integration) is below what it asked for. A group already at or above stays as it is.
		const [saved] = await tx
			.select({
				access: agentGrants.access,
				groupLevels: agentGrants.groupLevels,
			})
			.from(agentGrants)
			.where(and(eq(agentGrants.integrationId, id), eq(agentGrants.actorId, targetActorId)))
			.limit(1)
		const [integrationRow] = await tx
			.select({
				defaultAgentAccess: integrations.defaultAgentAccess,
				defaultGroupLevels: integrations.defaultGroupLevels,
			})
			.from(integrations)
			.where(eq(integrations.id, id))
			.limit(1)
		const savedAccess = saved?.access ?? integrationRow?.defaultAgentAccess ?? 'read'
		const savedGroupLevels = effectiveGroupLevels(
			target.provider,
			saved ? saved.groupLevels : integrationRow?.defaultGroupLevels,
		)
		const raisedGroups: GroupLevels = { ...savedGroupLevels }
		let groupsRaised = false
		for (const [key, wanted] of Object.entries(asked.levels ?? {})) {
			const has = savedGroupLevels[key] ?? savedAccess
			if (!accessCovers(has, wanted)) {
				raisedGroups[key] = wanted
				groupsRaised = true
			}
		}
		if (current && accessCovers(current, level) && !groupsRaised) return 'unchanged' as const
		// One row per card, matched by session and conversation: the Allow rate is these over the shown rows.
		const cardFields = {
			session_id: sessionId,
			...(session.conversationId ? { conversation_id: session.conversationId } : {}),
			outcome: 'allowed',
		}
		if (scope === 'chat' && session.conversationId) {
			const expiresAt = chatLiftExpiry()
			await tx
				.insert(agentChatGrants)
				.values({
					workspaceId,
					integrationId: id,
					actorId: targetActorId,
					conversationId: session.conversationId,
					createdBy: callerId,
					expiresAt,
				})
				.onConflictDoUpdate({
					target: [
						agentChatGrants.integrationId,
						agentChatGrants.actorId,
						agentChatGrants.conversationId,
					],
					set: { expiresAt, createdBy: callerId },
				})
			await assertIcloudSendRule(tx, workspaceId, [targetActorId])
			await recordEvent(tx, {
				workspaceId,
				actorId: callerId,
				action: 'updated',
				entityType: 'integration',
				entityId: id,
				data: {
					change: 'agent_grant',
					provider: target.provider,
					agent_id: targetActorId,
					access_before: current,
					access_after: level,
					via: 'chat_card',
					scope: 'chat',
					expires_at: expiresAt.toISOString(),
					...cardFields,
				},
			})
			return 'saved' as const
		}
		// The level only ever rises; a group the agent asked for rises on its own.
		const access = accessCovers(savedAccess, level) ? savedAccess : level
		const previous = await upsertAgentGrant(tx, {
			workspaceId,
			integrationId: id,
			actorId: targetActorId,
			access,
			groupLevels: groupsRaised ? raisedGroups : undefined,
			createdBy: callerId,
		})
		await recordEvent(tx, {
			workspaceId,
			actorId: callerId,
			action: 'updated',
			entityType: 'integration',
			entityId: id,
			data: {
				change: 'agent_grant',
				provider: target.provider,
				agent_id: targetActorId,
				access_before: previous,
				access_after: access,
				...(groupsRaised
					? { group_levels_before: saved?.groupLevels ?? null, group_levels_after: raisedGroups }
					: {}),
				via: 'chat_card',
				scope: 'always',
				...cardFields,
			},
		})
		return 'saved' as const
	})

	if (outcome === 'not_standard') {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				'A saved key or login is shared with request_keychain_access, not by access level',
			),
			400,
		)
	}
	if (outcome !== 'saved' && outcome !== 'unchanged') {
		const f = failure(outcome)
		return c.json(f.error, f.status)
	}
	// An Allow on an agent that already had this much still answers the card.
	await resolveCardFromAction(db, {
		sessionId,
		key: 'integration_access_request',
		integrationId: id,
		byActorId: callerId,
		at: new Date(),
		outcome: 'done',
	})
	if (outcome === 'unchanged') {
		return c.json({ actorId: targetActorId, changed: false, relaunch: 'stopped' as const }, 200)
	}

	// The running session was told its old access at launch: stop it, and the next message
	// starts a fresh one that knows. Never fails the grant, which already committed.
	const relaunch = await relaunchChatSession(
		{ db, sessionManager: c.get('sessionManager') },
		{
			workspaceId,
			originSessionId: sessionId,
			...(targetActorId !== session.actorId ? { agentId: targetActorId } : {}),
		},
	).catch((err: unknown) => {
		logger.error('Relaunch after an integration access grant threw', {
			workspaceId,
			sessionId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return 'failed' as const
	})
	return c.json({ actorId: targetActorId, changed: true, relaunch }, 200)
}) as RouteHandler<typeof allowAccessRoute, Env>)

export default app
