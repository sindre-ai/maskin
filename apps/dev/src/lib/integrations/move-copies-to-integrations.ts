import type { Database } from '@maskin/db'
import {
	INTEGRATION_STATUS_ACTIVE,
	actors,
	agentGrants,
	integrations,
	workspaceMembers,
} from '@maskin/db/schema'
import { and, asc, eq, ne, sql } from 'drizzle-orm'
import { maskActorTools } from '../actor-tools-redaction'
import { decrypt } from '../crypto'
import { recordEvent } from '../events/record-event'
import { logger } from '../logger'
import { isMaskinMcpEntry } from '../mcp-session-header'
import { upsertAgentGrant } from './agent-grants'
import { CUSTOM_MCP_PROVIDER } from './custom-mcp'
import { entryMatcherFor } from './mcp-entries'
import { entryReferencesEnvKey } from './mcp-server-spec-refs'
import { belongsToAnIntegration } from './migrate-agent-tool-servers'
import { getProvider } from './registry'

/**
 * Takes a copy of a connected integration's tool server off an agent and gives the agent a grant
 * on that integration instead, so one token rotation is one edit.
 *
 * A copy moves only when it is the same credential as an integration the workspace already has:
 * - it points at the integration's own token (the GitHub installation variable, the provider's
 *   token variable, the provider's own address), read from the provider's config in mcp-entries.ts;
 * - or it carries the very same secret the integration stores.
 * Anything else stays on the agent and is listed by agent name and server name.
 *
 * The move never gives an agent less or more than the copy did. The grant is written at full
 * (read_write), which is what a copy gave. An agent that already has a narrower grant keeps its
 * copy, because removing it would take power away. An integration that is not exposed to agent
 * sessions keeps the copy too.
 *
 * Nothing here logs, returns or journals a token value. Output carries agent names, server names
 * and integration names only. The journal keeps the old entry with every value masked.
 *
 * Runs at startup after migrateAgentToolServers. Without MASKIN_MOVE_TOOL_COPIES=apply it only
 * plans and logs (a dry run), so a person reads the plan before anything changes. A second run
 * finds nothing left to move.
 */

const ADVISORY_LOCK_KEY = 'maskin:move-agent-tool-copies'
export const MOVE_COPIES_ENV = 'MASKIN_MOVE_TOOL_COPIES'

type Spec = Record<string, unknown>

export type MoveVerdict =
	| { moves: true; integrationId: string; how: 'reference' | 'same_secret' }
	| { moves: false; reason: string }

export interface CopyCandidate {
	id: string
	provider: string
	displayName: string | null
	config: unknown
	unipileAccSlug: string | null
	/** The values of the stored credential that are secrets, for an exact comparison. */
	secrets: string[]
	/** False when the integration is switched off for agent sessions. */
	exposed: boolean
}

const BARE_GITHUB_TOKEN = 'GITHUB_TOKEN'
/** Credentials read only through getCredential, which scope-checks and audits (see credential-readers.guard.test.ts). */
const AUDITED_READ_PROVIDERS = new Set(['linkedin-unipile', 'google-meet'])
const MIN_SECRET_LENGTH = 8
const SECRET_KEY = /token|key|secret|password/i

/** The secret-looking strings of a stored credential (never returned outside this module). */
export function credentialSecrets(blob: unknown): string[] {
	if (!blob || typeof blob !== 'object') return []
	const out: string[] = []
	for (const [key, value] of Object.entries(blob as Record<string, unknown>)) {
		if (!SECRET_KEY.test(key) || typeof value !== 'string') continue
		if (value.length >= MIN_SECRET_LENGTH && !value.startsWith('$')) out.push(value)
	}
	return out
}

const FLAG_NAME = /^-{1,2}[\w-]+$/
const SCHEME = /^(?:[\w-]+\s*[:=]\s*)?(?:(?:Bearer|Basic|Token)\s+)?/i

function secretOf(value: unknown): string | null {
	if (typeof value !== 'string') return null
	const bare = value.trim().replace(SCHEME, '')
	return bare.length >= MIN_SECRET_LENGTH && !bare.startsWith('$') ? bare : null
}

/** The values on an agent's entry that could be a credential: env, headers and args. */
export function entrySecrets(spec: Spec): string[] {
	const out: string[] = []
	for (const field of ['env', 'headers'] as const) {
		const values = spec[field]
		if (!values || typeof values !== 'object') continue
		for (const v of Object.values(values as Record<string, unknown>)) {
			const s = secretOf(v)
			if (s) out.push(s)
		}
	}
	if (Array.isArray(spec.args)) {
		for (const a of spec.args) {
			// A bare flag name (--api-key) is not a value; the value is the next arg.
			if (typeof a === 'string' && FLAG_NAME.test(a.trim())) continue
			const s = secretOf(a)
			if (s) out.push(s)
		}
	}
	return out
}

function configOf(provider: string) {
	try {
		return getProvider(provider)?.config ?? null
	} catch {
		return null
	}
}

function ownerLoginOf(c: CopyCandidate): string {
	const login = (c.config as { owner_login?: unknown } | null)?.owner_login
	return typeof login === 'string' ? login : ''
}

/** Which one connected integration, if exactly one, this entry is the same credential as. */
export function matchCopy(spec: Spec, candidates: CopyCandidate[]): MoveVerdict {
	const byReference: CopyCandidate[] = []
	for (const c of candidates) {
		const config = configOf(c.provider)
		if (!config) continue
		const others = candidates.filter((o) => o.provider === c.provider && o.id !== c.id)
		const matches = entryMatcherFor(config, c, others)
		if (matches?.(spec)) byReference.push(c)
	}
	// The bare ${GITHUB_TOKEN} is the first installation (session-manager aliases it so): oldest wins.
	if (byReference.length === 0 && entryReferencesEnvKey(spec, BARE_GITHUB_TOKEN)) {
		const first = candidates.find((c) => c.provider === 'github' && ownerLoginOf(c) !== '')
		if (first) byReference.push(first)
	}
	if (byReference.length === 1 && byReference[0]) {
		return { moves: true, integrationId: byReference[0].id, how: 'reference' }
	}
	if (byReference.length > 1) {
		return { moves: false, reason: 'more than one connected integration could be the match' }
	}

	const secrets = entrySecrets(spec)
	if (secrets.length > 0) {
		const same = candidates.filter((c) => c.secrets.some((s) => secrets.includes(s)))
		if (same.length === 1 && same[0]) {
			return { moves: true, integrationId: same[0].id, how: 'same_secret' }
		}
		if (same.length > 1) {
			return { moves: false, reason: 'the same secret is stored on more than one integration' }
		}
	}
	return { moves: false, reason: 'no connected integration has the same credential' }
}

export interface PlannedCopy {
	agentId: string
	agentName: string
	serverName: string
	verdict: MoveVerdict
	integrationName?: string
}

export interface MoveSummary {
	apply: boolean
	moved: number
	stayed: number
	agents: number
}

function integrationLabel(c: CopyCandidate): string {
	return c.displayName ?? c.provider
}

export function isApplyMode(): boolean {
	return (process.env[MOVE_COPIES_ENV] ?? '').trim().toLowerCase() === 'apply'
}

export async function moveCopiesOntoIntegrations(
	db: Database,
	opts: { apply?: boolean } = {},
): Promise<MoveSummary> {
	const apply = opts.apply ?? isApplyMode()
	const memberships = await db
		.selectDistinct({ workspaceId: workspaceMembers.workspaceId })
		.from(workspaceMembers)
		.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
		.where(
			and(
				eq(actors.type, 'agent'),
				sql`jsonb_typeof(${actors.tools} -> 'mcpServers') = 'object'`,
				sql`${actors.tools} -> 'mcpServers' <> '{}'::jsonb`,
			),
		)

	const total: MoveSummary = { apply, moved: 0, stayed: 0, agents: 0 }
	for (const { workspaceId } of memberships) {
		try {
			const result = await db.transaction(async (tx) => {
				const [lock] = await tx.execute<{ locked: boolean }>(
					sql`SELECT pg_try_advisory_xact_lock(hashtext(${ADVISORY_LOCK_KEY}), hashtext(${workspaceId})) AS locked`,
				)
				if (!lock?.locked) return null

				const rows = await tx
					.select()
					.from(integrations)
					.where(
						and(
							eq(integrations.workspaceId, workspaceId),
							eq(integrations.status, INTEGRATION_STATUS_ACTIVE),
							eq(integrations.providerMode, 'registered'),
							ne(integrations.provider, CUSTOM_MCP_PROVIDER),
						),
					)
					.orderBy(asc(integrations.createdAt), asc(integrations.id))
				if (rows.length === 0) return null

				const candidates: CopyCandidate[] = rows.map((r) => {
					let secrets: string[] = []
					try {
						if (r.credentials && !AUDITED_READ_PROVIDERS.has(r.provider))
							secrets = credentialSecrets(JSON.parse(decrypt(r.credentials)))
					} catch {
						// An unreadable credential matches nothing; the copy stays.
					}
					return {
						id: r.id,
						provider: r.provider,
						displayName: r.displayName,
						config: r.config,
						unipileAccSlug: r.unipileAccSlug,
						secrets,
						exposed:
							(r.config as { expose_to_agent_sessions?: unknown } | null)
								?.expose_to_agent_sessions !== false,
					}
				})
				const byId = new Map(candidates.map((c) => [c.id, c]))

				const grantRows = await tx
					.select({
						integrationId: agentGrants.integrationId,
						actorId: agentGrants.actorId,
						access: agentGrants.access,
					})
					.from(agentGrants)
					.where(eq(agentGrants.workspaceId, workspaceId))
				const grants = new Map(grantRows.map((g) => [`${g.integrationId}:${g.actorId}`, g.access]))

				const agentRows = await tx
					.select({ id: actors.id, name: actors.name, tools: actors.tools })
					.from(actors)
					.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
					.where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(actors.type, 'agent')))
					.orderBy(asc(actors.name), asc(actors.id))
					.for('update', { of: actors })

				const [owner] = await tx
					.select({ actorId: workspaceMembers.actorId })
					.from(workspaceMembers)
					.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
					.where(
						and(
							eq(workspaceMembers.workspaceId, workspaceId),
							eq(workspaceMembers.role, 'owner'),
							eq(actors.type, 'human'),
						),
					)
					.orderBy(asc(workspaceMembers.joinedAt))
					.limit(1)

				const planned: PlannedCopy[] = []
				const removals = new Map<
					string,
					{ tools: Record<string, unknown>; moved: { server: string; integrationId: string }[] }
				>()
				for (const agent of agentRows) {
					const tools = (agent.tools ?? {}) as Record<string, unknown>
					const map = tools.mcpServers
					if (!map || typeof map !== 'object' || Array.isArray(map)) continue
					const kept: Record<string, unknown> = {}
					const moved: { server: string; integrationId: string }[] = []
					for (const [name, spec] of Object.entries(map as Record<string, unknown>)) {
						// Only copies of a connected integration's server are this job's. The Maskin
						// server and the servers people added by hand are not.
						if (
							!spec ||
							typeof spec !== 'object' ||
							Array.isArray(spec) ||
							isMaskinMcpEntry(spec) ||
							!belongsToAnIntegration(name, spec as Spec)
						) {
							kept[name] = spec
							continue
						}
						let verdict = matchCopy(spec as Spec, candidates)
						const target = verdict.moves ? byId.get(verdict.integrationId) : undefined
						if (verdict.moves && target) {
							const held = grants.get(`${target.id}:${agent.id}`)
							if (!target.exposed) {
								verdict = {
									moves: false,
									reason: 'the integration is not exposed to agent sessions',
								}
							} else if (held !== undefined && held !== 'read_write') {
								verdict = {
									moves: false,
									reason: 'the agent has a narrower grant than the copy gave',
								}
							}
						}
						planned.push({
							agentId: agent.id,
							agentName: agent.name,
							serverName: name,
							verdict,
							integrationName: target ? integrationLabel(target) : undefined,
						})
						if (verdict.moves) moved.push({ server: name, integrationId: verdict.integrationId })
						else kept[name] = spec
					}
					if (moved.length > 0)
						removals.set(agent.id, { tools: { ...tools, mcpServers: kept }, moved })
				}

				for (const p of planned) {
					logger.info(
						p.verdict.moves
							? apply
								? 'Moved agent tool server copy to its integration'
								: 'Dry run: would move agent tool server copy to its integration'
							: 'Agent tool server copy stays on the agent',
						{
							workspaceId,
							agent: p.agentName,
							server: p.serverName,
							integration: p.integrationName,
							...(p.verdict.moves ? { how: p.verdict.how } : { reason: p.verdict.reason }),
						},
					)
				}

				if (apply) {
					const createdBy = owner?.actorId
					for (const [agentId, change] of removals) {
						const before = agentRows.find((a) => a.id === agentId)
						const actorId = createdBy ?? agentId
						const journal = []
						for (const m of change.moved) {
							const key = `${m.integrationId}:${agentId}`
							const alreadyHeld = grants.get(key) === 'read_write'
							if (!alreadyHeld) {
								await upsertAgentGrant(tx, {
									workspaceId,
									integrationId: m.integrationId,
									actorId: agentId,
									access: 'read_write',
									groupLevels: null,
									createdBy: actorId,
								})
								grants.set(key, 'read_write')
							}
							const old = (before?.tools as { mcpServers?: Record<string, unknown> } | null)
								?.mcpServers?.[m.server]
							const masked = maskActorTools({ mcpServers: { [m.server]: old } }) as {
								mcpServers: Record<string, unknown>
							}
							journal.push({
								server: m.server,
								integration_id: m.integrationId,
								grant_created: !alreadyHeld,
								// Every env and header value and every secret-looking arg is masked.
								entry_without_secrets: masked.mcpServers[m.server],
							})
						}
						await tx.update(actors).set({ tools: change.tools }).where(eq(actors.id, agentId))
						await recordEvent(tx, {
							workspaceId,
							actorId,
							action: 'updated',
							entityType: 'actor',
							entityId: agentId,
							data: { change: 'tool_server_copies_moved_to_integrations', moved: journal },
						})
					}
				}

				return {
					moved: planned.filter((p) => p.verdict.moves).length,
					stayed: planned.filter((p) => !p.verdict.moves).length,
					agents: removals.size,
				}
			})
			if (result) {
				total.moved += result.moved
				total.stayed += result.stayed
				total.agents += result.agents
			}
		} catch (err) {
			// One workspace failing must not stop the rest, or block startup.
			logger.error('Could not move agent tool server copies to integrations', {
				workspaceId,
				error: String(err),
			})
		}
	}
	return total
}
