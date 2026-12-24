import type { Database } from '@maskin/db'
import type { MiddlewareHandler } from 'hono'
import { createApiError } from '../errors'
import { logger } from '../logger'
import { isAgentStopped, recordProtectionStop } from './resolver'

/**
 * The stop, at the API: while an agent (or the whole workspace) is stopped, every write from it is
 * refused, whatever it writes: an object, a comment, a file, a graph edge, a flow. One check here
 * covers the object writes and every route no tool gate sees. Reads stay on.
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
	'A person stopped this agent, so it cannot write, send, spend or delete. Nothing was done. Do not look for another way. A person can resume it from the access page.'

export function stopGuard(db: Database): MiddlewareHandler {
	return async (c, next) => {
		if (!WRITE_METHODS.has(c.req.method) || exempt(c.req.path)) return next()
		const actorType = c.get('actorType' as never) as string | undefined
		const actorId = c.get('actorId' as never) as string | undefined
		const workspaceId = c.req.header('x-workspace-id')
		if (actorType !== 'agent' || !actorId || !workspaceId) return next()
		try {
			if (await isAgentStopped(db, workspaceId, actorId)) {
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
				return c.json(createApiError('FORBIDDEN', STOPPED_WRITE_MESSAGE), 403)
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
