import type { Database } from '@maskin/db'
import { actors, sessions, triggers } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { classifyInitiator, loadInitiatorFacts } from './initiator'

/**
 * Where a session came from, for the outside-content ceiling (spec v3.1, 12.1 and 12.2). Written by
 * the server from its own records and never from anything the agent says.
 *
 * Inside the workspace: a person starting it, a schedule, a status change inside the workspace,
 * and a session started by another session (which inherits that session's origin). Everything
 * else is outside, and so is anything the records do not say: it fails closed.
 *
 * Known limit, said plainly: a status change an agent made while working from outside content
 * starts a clean session. The status change is inside the workspace and the event does not say
 * which session made it. The event's actor type is stored on the origin, so a later rule can
 * follow it.
 */
export type OriginKind = 'person' | 'schedule' | 'status_change' | 'agent' | 'outside' | 'unknown'

/** What is written into sessions.config.origin when an event trigger starts a session. */
export interface SessionOrigin {
	kind: OriginKind
	/** The event that fired the trigger: its action and entity type, never its content. */
	eventAction?: string
	eventEntityType?: string
	/** The type of the actor whose event fired it (agent, human), when known. */
	eventActorType?: string
}

/** Entity types of workspace items. A status change on one of these is inside the workspace. */
const WORKSPACE_ITEM_TYPES: ReadonlySet<string> = new Set([
	'task',
	'bet',
	'insight',
	'knowledge',
	'loop',
	'content',
	'event',
	'meeting',
	'company',
	'contact',
	'target',
	'object',
])

/** Whether an origin counts as outside. unknown and outside both do: the flag fails closed. */
export const isOutsideKind = (kind: OriginKind): boolean => kind === 'outside' || kind === 'unknown'

/**
 * The origin of a session an event trigger starts. Only a status change on a workspace item is
 * inside. Any other event, including every event that comes from an outside service (Slack,
 * Gmail, a webhook), is outside.
 */
export function originOfEvent(event: {
	action: string
	entityType: string
	actorType?: string | null
}): SessionOrigin {
	const inside = event.action === 'status_changed' && WORKSPACE_ITEM_TYPES.has(event.entityType)
	return {
		kind: inside ? 'status_change' : 'outside',
		eventAction: event.action,
		eventEntityType: event.entityType,
		...(event.actorType ? { eventActorType: event.actorType } : {}),
	}
}

/** Reads a stored origin off sessions.config. A shape that is not one is no origin at all. */
export function storedOrigin(config: unknown): SessionOrigin | null {
	const origin = (config as { origin?: unknown } | null | undefined)?.origin
	if (!origin || typeof origin !== 'object') return null
	const kind = (origin as { kind?: unknown }).kind
	if (
		kind !== 'person' &&
		kind !== 'schedule' &&
		kind !== 'status_change' &&
		kind !== 'agent' &&
		kind !== 'outside' &&
		kind !== 'unknown'
	) {
		return null
	}
	return { kind }
}

/** The trigger types that count as a schedule. Any other type of trigger is outside. */
const SCHEDULE_TRIGGER_TYPES: ReadonlySet<string> = new Set(['cron'])

export interface OriginNodeFacts {
	config: unknown
	triggerType: string | null
	spawnedBySessionId: string | null
	/** The initiator the existing records give (person, routine, agent, unknown). */
	initiator: ReturnType<typeof classifyInitiator>
	/** The type of the actor that created the session row, when no trigger or starter did. */
	createdByType?: string | null
}

/**
 * The origin of one session on its own, before its starter is looked at. A stored origin wins. A
 * session with no stored origin is read from its trigger and its starter: a cron trigger is a
 * schedule, an event trigger with no stored origin (a session from before this was kept) is
 * outside, and a session with a starter session is an agent handoff whose flag the starter gives.
 */
export function originOfNode(node: OriginNodeFacts): OriginKind {
	const stored = storedOrigin(node.config)
	if (stored) return stored.kind
	if (node.triggerType !== null) {
		return SCHEDULE_TRIGGER_TYPES.has(node.triggerType) ? 'schedule' : 'outside'
	}
	if (node.spawnedBySessionId) return 'agent'
	if (node.initiator === 'person' || node.createdByType === 'human') return 'person'
	if (node.initiator === 'routine') return 'schedule'
	return 'unknown'
}

/** How far up the starter chain the flag is read. A chain longer than this fails closed. */
export const MAX_ORIGIN_HOPS = 5

export interface SessionOriginChain {
	/** The flag: this session, or any session that started it, began from outside content. */
	outsideContent: boolean
	/** The session that started this one (spawned_by_session_id), when an agent did. */
	starterSessionId: string | null
	/** The origin of the session itself. */
	kind: OriginKind
}

/**
 * The outside-content flag of one session. It carries for the whole life of the session and down
 * the chain of sessions that started it. A session that cannot be found is unknown, so it counts
 * as outside, and so does a chain longer than the hop limit.
 */
export async function resolveSessionOrigin(
	db: Database,
	sessionId: string | null | undefined,
): Promise<SessionOriginChain> {
	if (!sessionId) return { outsideContent: false, starterSessionId: null, kind: 'person' }
	let current: string | null = sessionId
	let first: { kind: OriginKind; starter: string | null } | null = null
	for (let hop = 0; hop <= MAX_ORIGIN_HOPS && current; hop++) {
		const [row] = await db
			.select({
				config: sessions.config,
				triggerId: sessions.triggerId,
				spawnedBySessionId: sessions.spawnedBySessionId,
				createdBy: sessions.createdBy,
			})
			.from(sessions)
			.where(eq(sessions.id, current))
			.limit(1)
		if (!row) {
			const unknown: OriginKind = 'unknown'
			first ??= { kind: unknown, starter: null }
			return { outsideContent: true, starterSessionId: first.starter, kind: first.kind }
		}
		let triggerType: string | null = null
		if (row.triggerId) {
			const [trigger] = await db
				.select({ type: triggers.type })
				.from(triggers)
				.where(eq(triggers.id, row.triggerId))
				.limit(1)
			// A trigger that is gone leaves no type: not a schedule, so outside.
			triggerType = trigger?.type ?? 'unknown'
		}
		const facts = await loadInitiatorFacts(db, current)
		// A person who started a session by hand (no trigger, no starter) made the row themselves.
		let createdByType: string | null = null
		if (!row.triggerId && !row.spawnedBySessionId && row.createdBy) {
			const [creator] = await db
				.select({ type: actors.type })
				.from(actors)
				.where(eq(actors.id, row.createdBy))
				.limit(1)
			createdByType = creator?.type ?? null
		}
		const kind = originOfNode({
			config: row.config,
			triggerType,
			spawnedBySessionId: row.spawnedBySessionId,
			initiator: facts ? classifyInitiator(facts) : 'unknown',
			createdByType,
		})
		first ??= { kind, starter: row.spawnedBySessionId }
		if (isOutsideKind(kind)) {
			return { outsideContent: true, starterSessionId: first.starter, kind: first.kind }
		}
		current = kind === 'agent' || row.spawnedBySessionId ? row.spawnedBySessionId : null
		if (kind === 'agent' && !current) {
			// An agent started it and the starter is not recorded: it cannot be followed, so it fails closed.
			return { outsideContent: true, starterSessionId: null, kind: first.kind }
		}
	}
	// Ran out of hops while still following starters: fail closed.
	return {
		outsideContent: current !== null,
		starterSessionId: first?.starter ?? null,
		kind: first?.kind ?? 'unknown',
	}
}
