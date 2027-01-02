import type { Database } from '@maskin/db'
import { objects } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import type { Context, MiddlewareHandler } from 'hono'
import { createApiError } from '../errors'
import { logger } from '../logger'
import { agentStopKind, recordProtectionStop } from './resolver'
import { isSendKind } from './send-kinds'

/**
 * The pause, at the API: while an agent (or the whole workspace) is paused, every write from it is
 * refused, whatever it writes: an object, a comment, a file, a graph edge, a flow. One check here
 * covers the object writes and every route no tool gate sees. Reads stay on. Saving a draft stays
 * on too: a draft is an object whose metadata.kind is one of the send kinds, and it sends nothing
 * (a send still goes through the send gate, which refuses a paused agent).
 *
 * Not covered, on purpose: the doors that ask the resolver themselves (the integration gateway,
 * the hosted tool servers, the GitHub proxy and the pilot check, which refuse a stopped agent by
 * their own call), and the routes an agent's own key needs to run and report (its session, its
 * notifications). A stop of the agent's running sessions goes through the existing stop-session
 * path.
 */
const WRITE_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

const ASKS_RESOLVER_ITSELF = [
	'/api/integrations',
	'/api/custom-mcp-servers',
	'/api/github-proxy',
	'/api/pilot-gate',
]
const AGENT_HOUSEKEEPING = [
	'/api/sessions',
	'/api/internal',
	'/api/telemetry',
	'/api/notifications',
	'/api/auth',
	'/api/data',
	'/api/search',
	'/api/rehearsal',
	'/api/feature-flags',
]

export const STOP_GUARD_EXEMPT_PREFIXES: readonly string[] = [
	...ASKS_RESOLVER_ITSELF,
	...AGENT_HOUSEKEEPING,
]

const exempt = (path: string): boolean =>
	STOP_GUARD_EXEMPT_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))

export const STOPPED_WRITE_MESSAGE =
	'This agent is paused, so it cannot send, post, write, book, spend or delete. Nothing was done. It can still read and save drafts. Do not look for another way. A person can resume it from the access page.'

export const WORKSPACE_STOPPED_WRITE_MESSAGE =
	'Every agent in this workspace is stopped, so this agent cannot send, post, write, book, spend or delete, and cannot save drafts. Nothing was done. Do not look for another way. A person can resume the workspace from the access page.'

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v)

const isDraftKind = (metadata: unknown): boolean =>
	isRecord(metadata) && typeof metadata.kind === 'string' && isSendKind(metadata.kind)

/**
 * Whether this write only saves a draft: a new object whose kind is a send kind, or an edit of the
 * text of an object that already is one. A write that sets the status or the driver, or changes
 * the kind, is not a draft save. Reading the body or the row failing means it is not one.
 */
async function isDraftSave(c: Context, db: Database, workspaceId: string): Promise<boolean> {
	const path = c.req.path.replace(/\/+$/, '')
	const method = c.req.method
	const body = await c.req.json().catch(() => null)
	if (!isRecord(body)) return false
	// A new draft takes the entry status and no driver. A status or a driver on it could start
	// another agent, so it is not a draft save, same as the edit rule below.
	if (method === 'POST' && path === '/api/objects') {
		if (body.status !== undefined || body.driver !== undefined) return false
		return isDraftKind(body.metadata)
	}
	const id = /^\/api\/objects\/([0-9a-f-]{36})$/i.exec(path)?.[1]
	if (method !== 'PATCH' || !id) return false
	if (body.status !== undefined || body.driver !== undefined) return false
	if (body.metadata !== undefined && !isDraftKind(body.metadata)) return false
	const [row] = await db
		.select({ metadata: objects.metadata })
		.from(objects)
		.where(and(eq(objects.id, id), eq(objects.workspaceId, workspaceId)))
		.limit(1)
	return isDraftKind(row?.metadata)
}

export function stopGuard(db: Database): MiddlewareHandler {
	return async (c, next) => {
		if (!WRITE_METHODS.has(c.req.method) || exempt(c.req.path)) return next()
		const actorType = c.get('actorType' as never) as string | undefined
		const actorId = c.get('actorId' as never) as string | undefined
		const workspaceId = c.req.header('x-workspace-id')
		if (actorType !== 'agent' || !actorId || !workspaceId) return next()
		try {
			const stop = await agentStopKind(db, workspaceId, actorId)
			if (stop) {
				// Only an agent's own Pause leaves drafts open. The workspace Stop holds every write.
				if (stop === 'agent' && (await isDraftSave(c, db, workspaceId).catch(() => false))) {
					return next()
				}
				await recordProtectionStop(db, {
					workspaceId,
					agentId: actorId,
					sessionId: c.req.header('x-maskin-session-id') ?? null,
					kind: `api_write:${c.req.method}`,
					kindLabel: 'writes',
					outcome: 'refuse',
					protection: 'stopped',
					door: 'api_write',
				})
				return c.json(
					createApiError(
						'FORBIDDEN',
						stop === 'agent' ? STOPPED_WRITE_MESSAGE : WORKSPACE_STOPPED_WRITE_MESSAGE,
					),
					403,
				)
			}
		} catch (err) {
			// Not being able to read a stop must not turn every agent write into an error: the
			// other doors still ask. It is logged, so a broken read is seen.
			logger.error('Could not read the stop state of an agent', {
				workspaceId,
				error: err instanceof Error ? err.name : 'unknown',
			})
		}
		return next()
	}
}
