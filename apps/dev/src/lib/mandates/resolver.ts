import {
	type AgentCaps,
	BURST_WINDOW_MINUTES,
	type CapabilityTag,
	PROTECTION_IDS,
	type ProtectionId,
	type ProtectionMode,
	type ProtectionResult,
	allProtectionsOn,
	applyProtections,
	burstReason,
	decideByDate,
	defaultModes,
	directCallOutcome,
	isUseCaseGrantFromFirstCall,
	lowerRung,
	newDomainReason,
	rungOfAccess,
	rungOfOutcome,
} from '@mandat/api'
import type { Database } from '@maskin/db'
import type { CapabilityGrantRung } from '@maskin/db/schema'
import {
	events,
	accessProtections,
	accessStops,
	actors,
	agentCaps,
	capabilityGrants,
	sessions,
	workspaceMembers,
} from '@maskin/db/schema'
import type { GateOutcome } from '@maskin/shared'
import { and, asc, eq, gt, inArray, isNull, like, sql } from 'drizzle-orm'
import { recordEventReturning } from '../events/record-event'
import { loadAgentLevels } from '../integrations/agent-access'
import { classifyTool } from '../integrations/tool-kinds'
import { logger } from '../logger'
import { type SessionOriginChain, resolveSessionOrigin } from './origin'
import { notifyAutoPause } from './pause-notice'
import { recordGateDecision } from './record'
import { classifyUnplacedTool } from './tool-verb'
import type { DecisionCause, GateDecision } from './types'

/**
 * The host side of the one resolver. Every door that answers "may this agent do this now?" asks
 * here once: hosted tools, the gateway, the GitHub proxy, sends and object writes. The decision
 * itself is still today's pure one (decideAction, with the hard floors last, so a floor wins), and
 * this file adds what sits on top of it, in one place:
 *
 *   1. describe the call: the agent, the tag (read, send, change, spend, delete), the items
 *   2. read the grant, with no cache, so a rung change applies on the next try
 *   3. ceilings: stop, outside content, the agent that started the session, the daily count, a
 *      batch. They only ever lower a rung. Each starts in shadow: it does not enforce, it counts
 *   4. answer allow, hold or refuse, and write one record for every refusal
 *
 * What the tool-level pilot hold and the rule hold used to do one after another is now one answer:
 * a call a rule asks about and a flow in pilot also holds gets one card, not two.
 */

/** A protection that would have stopped a call but did not, because it is still in shadow. */
export const ACCESS_WOULD_HAVE_STOPPED_ACTION = 'access_would_have_stopped'
/** One count per agent, kind of action and day. Written by the resolver and never by a tool. */
export const ACCESS_DAILY_COUNT_ACTION = 'access_daily_count'
/** Who pressed Stop or Resume, and when. The access_stops row says the same: this is the audit line. */
export const ACCESS_STOP_ACTION = 'access_stopped'
export const ACCESS_RESUME_ACTION = 'access_resumed'
/** An agent asked to change a grant, a credential, an integration level or a tool server. */
export const ACCESS_CHANGE_REFUSED_ACTION = 'access_change_refused'

/** The doors, so a record says which one asked. */
export type AccessDoor =
	| 'hosted_tool'
	| 'gateway'
	| 'github_proxy'
	| 'send'
	| 'object_write'
	| 'pilot_check'
	| 'api_write'
	| 'access_change'

// ── Tag ──────────────────────────────────────────────────────────────────────

/**
 * The tag of a tool call. A tool nobody tagged is read from its name, the stricter reading wins,
 * and a write that is not recognised counts as a change.
 */
export function tagOfTool(input: {
	provider: string
	toolName: string
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } | null
	/** The floor the call falls on, when it has one: a finance floor is spend. */
	floor?: string | null
	/** true when the tool sends text to someone: it sits in a group that has a draft path. */
	sends?: boolean
}): CapabilityTag {
	const kind = classifyTool(input.provider, input.toolName, input.annotations ?? undefined)
	if (kind === 'read') return 'read'
	if (input.floor === 'paying' || input.floor === 'booking' || input.floor === 'finance_write') {
		return 'spend'
	}
	const unplaced = classifyUnplacedTool(input.toolName, input.annotations)
	if (
		input.floor === 'permanent_delete' ||
		unplaced.firstWord === 'delete' ||
		unplaced.firstWord === 'remove' ||
		input.annotations?.destructiveHint === true
	) {
		return 'delete'
	}
	if (input.sends || ['send', 'post', 'publish', 'reply'].includes(unplaced.firstWord))
		return 'send'
	return 'change'
}

// ── State ────────────────────────────────────────────────────────────────────

/** Which protections enforce in this workspace. A protection with no row only counts. */
export async function loadProtectionModes(
	db: Database,
	workspaceId: string,
): Promise<Partial<Record<ProtectionId, ProtectionMode>>> {
	const modes = defaultModes()
	const rows = await db
		.select({ protection: accessProtections.protection, mode: accessProtections.mode })
		.from(accessProtections)
		.where(eq(accessProtections.workspaceId, workspaceId))
	for (const row of rows) {
		if ((PROTECTION_IDS as readonly string[]).includes(row.protection)) {
			modes[row.protection as ProtectionId] = row.mode
		}
	}
	return modes
}

/**
 * Whether a call stands on a grant that a use case install wrote after the migration (12.6). Such a
 * grant gets every new protection on from its first call, whatever the workspace switches say. Read
 * from the grant rows on every call: source starting, a use-case cause, set-at not before the
 * migration start (when this workspace's protections began counting). No new column.
 */
export async function standsOnUseCaseGrant(
	db: Database,
	p: { workspaceId: string; agentId: string; capabilities: string[] },
): Promise<boolean> {
	if (p.capabilities.length === 0) return false
	const grants = await db
		.select({
			source: capabilityGrants.source,
			cause: capabilityGrants.cause,
			setAt: capabilityGrants.setAt,
		})
		.from(capabilityGrants)
		.where(
			and(
				eq(capabilityGrants.workspaceId, p.workspaceId),
				eq(capabilityGrants.agentId, p.agentId),
				inArray(capabilityGrants.capability, p.capabilities),
				eq(capabilityGrants.source, 'starting'),
				like(capabilityGrants.cause, 'use\\_case:%'),
			),
		)
	if (grants.length === 0) return false
	const [first] = await db
		.select({ at: accessProtections.shadowStartedAt })
		.from(accessProtections)
		.where(eq(accessProtections.workspaceId, p.workspaceId))
		.orderBy(asc(accessProtections.shadowStartedAt))
		.limit(1)
	return grants.some((g) => isUseCaseGrantFromFirstCall(g, first?.at ?? null))
}

/**
 * Which stop holds this agent right now: its own Pause ('agent'), the Stop of the whole workspace
 * ('workspace'), or none. Its own Pause wins when both are on. A stop of the whole workspace stops
 * its agents only: a person's own calls are not stopped.
 */
export async function agentStopKind(
	db: Database,
	workspaceId: string,
	agentId: string,
): Promise<'agent' | 'workspace' | null> {
	const [own] = await db
		.select({ id: accessStops.id })
		.from(accessStops)
		.where(
			and(
				eq(accessStops.workspaceId, workspaceId),
				isNull(accessStops.resumedAt),
				eq(accessStops.agentId, agentId),
			),
		)
		.limit(1)
	if (own) return 'agent'
	const [all] = await db
		.select({ id: accessStops.id })
		.from(accessStops)
		.where(
			and(
				eq(accessStops.workspaceId, workspaceId),
				isNull(accessStops.resumedAt),
				isNull(accessStops.agentId),
			),
		)
		.limit(1)
	if (!all) return null
	const [actor] = await db
		.select({ type: actors.type })
		.from(actors)
		.where(eq(actors.id, agentId))
		.limit(1)
	return actor?.type === 'agent' ? 'workspace' : null
}

/** Whether this agent, or the whole workspace, is stopped right now. Read on every call. */
export async function isAgentStopped(
	db: Database,
	workspaceId: string,
	agentId: string,
): Promise<boolean> {
	return (await agentStopKind(db, workspaceId, agentId)) !== null
}

/**
 * The new row of a stop, or the live one when the agent is already stopped. A person's Pause and an
 * automatic pause are this one state: a person's press has stoppedBy and no reason, an automatic
 * pause (the caps task) has a reason and no person.
 */
export async function stopAgent(
	db: Database,
	params: {
		workspaceId: string
		agentId: string | null
		stoppedBy: string | null
		/** Why it paused, in words a person reads. Left out for a person's own press. */
		reason?: string | null
	},
): Promise<{ stopId: string; alreadyStopped: boolean }> {
	return db.transaction(async (tx) => {
		const [live] = await tx
			.select({ id: accessStops.id })
			.from(accessStops)
			.where(
				and(
					eq(accessStops.workspaceId, params.workspaceId),
					isNull(accessStops.resumedAt),
					params.agentId ? eq(accessStops.agentId, params.agentId) : isNull(accessStops.agentId),
				),
			)
			.limit(1)
		if (live) return { stopId: live.id, alreadyStopped: true }
		const [row] = await tx
			.insert(accessStops)
			.values({
				workspaceId: params.workspaceId,
				agentId: params.agentId,
				stoppedBy: params.stoppedBy,
				reason: params.reason ?? null,
			})
			.returning({ id: accessStops.id })
		if (!row) throw new Error('stop insert returned no row')
		const eventActor = params.stoppedBy ?? params.agentId
		if (!eventActor) throw new Error('a pause of the whole workspace needs a person')
		// The record of who paused and why. An automatic pause has no person: the agent it paused
		// stands as the actor, so the line still has an owner.
		await recordEventReturning(tx, {
			workspaceId: params.workspaceId,
			actorId: eventActor,
			action: ACCESS_STOP_ACTION,
			entityType: params.agentId ? 'actor' : 'workspace',
			entityId: params.agentId ?? params.workspaceId,
			data: {
				stop_id: row.id,
				scope: params.agentId ? 'agent' : 'workspace',
				...(params.reason ? { reason: params.reason } : {}),
			},
		})
		return { stopId: row.id, alreadyStopped: false }
	})
}

/** Closes the live stop. Every grant is as it was, so the earlier rungs stand again. */
export async function resumeAgent(
	db: Database,
	params: { workspaceId: string; agentId: string | null; resumedBy: string },
): Promise<{ resumed: boolean }> {
	return db.transaction(async (tx) => {
		const closed = await tx
			.update(accessStops)
			// The database clock, the same one that stamps the counter rows the burst check compares with.
			.set({ resumedBy: params.resumedBy, resumedAt: sql`now()` })
			.where(
				and(
					eq(accessStops.workspaceId, params.workspaceId),
					isNull(accessStops.resumedAt),
					params.agentId ? eq(accessStops.agentId, params.agentId) : isNull(accessStops.agentId),
				),
			)
			.returning({ id: accessStops.id })
		for (const stop of closed) {
			await recordEventReturning(tx, {
				workspaceId: params.workspaceId,
				actorId: params.resumedBy,
				action: ACCESS_RESUME_ACTION,
				entityType: params.agentId ? 'actor' : 'workspace',
				entityId: params.agentId ?? params.workspaceId,
				data: { stop_id: stop.id, scope: params.agentId ? 'agent' : 'workspace' },
			})
		}
		return { resumed: closed.length > 0 }
	})
}

/**
 * Makes sure every protection that has a shadow period has a row, so its decide-by date exists
 * before a person touches a switch. The migration seeds the workspaces that existed at deploy; this
 * seeds one made later, counting from its creation. A row that is there is never changed.
 */
export async function seedShadowProtections(
	db: Database,
	params: { workspaceId: string; startedAt: Date },
): Promise<void> {
	const rows = PROTECTION_IDS.filter((id) => id !== 'stopped').map((protection) => ({
		workspaceId: params.workspaceId,
		protection,
		mode: 'shadow' as const,
		shadowStartedAt: params.startedAt,
		decideBy: decideByDate(params.startedAt),
	}))
	await db.insert(accessProtections).values(rows).onConflictDoNothing()
}

/**
 * A person turns one protection on, or back to counting only. The decide-by date stays as it was,
 * and the row notes who and when. Returns the mode before, null when the row was new.
 */
export async function setProtectionMode(
	db: Database,
	params: {
		workspaceId: string
		protection: ProtectionId
		mode: ProtectionMode
		setBy: string | null
	},
): Promise<ProtectionMode | null> {
	const started = new Date()
	const [before] = await db
		.select({ mode: accessProtections.mode })
		.from(accessProtections)
		.where(
			and(
				eq(accessProtections.workspaceId, params.workspaceId),
				eq(accessProtections.protection, params.protection),
			),
		)
		.limit(1)
	await db
		.insert(accessProtections)
		.values({
			workspaceId: params.workspaceId,
			protection: params.protection,
			mode: params.mode,
			shadowStartedAt: started,
			decideBy: decideByDate(started),
			setBy: params.setBy,
		})
		.onConflictDoUpdate({
			target: [accessProtections.workspaceId, accessProtections.protection],
			set: { mode: params.mode, setBy: params.setBy, setAt: new Date() },
		})
	return before?.mode ?? null
}

/**
 * The protections that start on, because they cannot change what runs today (spec 12.6): the
 * person-only rule on grant changes. It is switched on here when nothing was counted against it in
 * the last 30 days and no person has touched it. A row a person set is never changed, and a row that
 * is on from this rule has no switch back.
 */
export const DAY_ONE_PROTECTIONS: readonly ProtectionId[] = ['person_only_changes']

export async function applyDayOneProtections(
	db: Database,
	params: { workspaceId: string; counts: Record<string, number> },
): Promise<void> {
	for (const protection of DAY_ONE_PROTECTIONS) {
		if ((params.counts[protection] ?? 0) > 0) continue
		await db
			.update(accessProtections)
			.set({ mode: 'on', setAt: new Date() })
			.where(
				and(
					eq(accessProtections.workspaceId, params.workspaceId),
					eq(accessProtections.protection, protection),
					eq(accessProtections.mode, 'shadow'),
					isNull(accessProtections.setBy),
				),
			)
	}
}

/** Whether a protection is on from the day-one rule, so a person cannot switch it back. */
export function isDayOneLocked(row: {
	protection: string
	mode: ProtectionMode
	setBy: string | null
}): boolean {
	return (
		(DAY_ONE_PROTECTIONS as readonly string[]).includes(row.protection) &&
		row.mode === 'on' &&
		row.setBy === null
	)
}

// ── Counters kept in the events table ────────────────────────────────────────

/**
 * Adds to one counter: one event row per key, found and raised under a lock, so a looping agent
 * and many calls at once land on one row. The row holds counts and ids, never text. The count is
 * the only part that changes after the row is written.
 */
/**
 * Counts by appending. History (events) is append-only since migration 0207, so a count is never
 * edited: each bump is its own row holding only its own amount, and a reader adds the rows of a key
 * up (sumCounter). The key carries the day, so a day's rows are all a reader ever adds.
 */
async function bumpCounter(
	db: Database,
	p: {
		workspaceId: string
		actorId: string
		action: string
		entityType: string
		entityId: string
		key: string
		by: number
		data: Record<string, unknown>
	},
): Promise<void> {
	await recordEventReturning(db, {
		workspaceId: p.workspaceId,
		actorId: p.actorId,
		action: p.action,
		entityType: p.entityType,
		entityId: p.entityId,
		data: { ...p.data, key: p.key, count: p.by },
	})
}

/** The total of every bump written under one key. */
async function sumCounter(
	db: Database,
	p: { workspaceId: string; action: string; key: string },
): Promise<number> {
	const [row] = await db
		.select({ total: sql<string>`coalesce(sum((${events.data}->>'count')::int), 0)` })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, p.workspaceId),
				eq(events.action, p.action),
				sql`${events.data}->>'key' = ${p.key}`,
			),
		)
	return Number(row?.total ?? 0)
}

/**
 * The caps a person set for one agent. No row: the defaults apply, so the result leaves each field
 * out. A person's "no spend cap" is a null spend. Read on every call, with no cache, so a change
 * applies on the next try.
 */
export async function loadAgentCaps(
	db: Database,
	p: { workspaceId: string; agentId: string },
): Promise<AgentCaps> {
	const [row] = await db
		.select({
			sendCap: agentCaps.sendCap,
			spendCap: agentCaps.spendCap,
			spendCapNone: agentCaps.spendCapNone,
		})
		.from(agentCaps)
		.where(and(eq(agentCaps.workspaceId, p.workspaceId), eq(agentCaps.agentId, p.agentId)))
		.limit(1)
	if (!row) return {}
	const caps: AgentCaps = {}
	if (row.sendCap != null) caps.send = row.sendCap
	if (row.spendCapNone) caps.spend = null
	else if (row.spendCap != null) caps.spend = row.spendCap
	return caps
}

const spendDayKey = (agentId: string): string => `${agentId}:spend_kr:${dayKey()}`

/** kr this agent spent today, counted from the amounts of the calls it made, in whole kr rounded up. */
export async function countSpendToday(
	db: Database,
	p: { workspaceId: string; agentId: string },
): Promise<number> {
	return sumCounter(db, {
		workspaceId: p.workspaceId,
		action: ACCESS_DAILY_COUNT_ACTION,
		key: spendDayKey(p.agentId),
	})
}

/** A spend went out: its amount counts against the daily spend cap. Never throws. */
export async function countSpendAction(
	db: Database,
	p: { workspaceId: string; agentId: string; tag?: CapabilityTag; amount?: number | null },
): Promise<void> {
	if (p.tag !== 'spend' || p.amount == null || !(p.amount > 0)) return
	try {
		await bumpCounter(db, {
			workspaceId: p.workspaceId,
			actorId: p.agentId,
			action: ACCESS_DAILY_COUNT_ACTION,
			entityType: 'actor',
			entityId: p.agentId,
			key: spendDayKey(p.agentId),
			by: Math.ceil(p.amount),
			data: { kind: 'spend_kr', day: dayKey() },
		})
		await pauseOnBurst(db, p)
	} catch (err) {
		logger.warn('Could not count an amount spent', {
			workspaceId: p.workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
	}
}

const dayKey = (): string => new Date().toISOString().slice(0, 10)

/**
 * Where this agent's burst window starts: ten minutes back, or the moment a person last resumed it,
 * whichever is later. Without that, a resumed agent would see the same actions that paused it and
 * be paused again at once.
 */
async function burstWindowStart(
	db: Database,
	p: { workspaceId: string; agentId: string },
): Promise<Date> {
	const windowStart = new Date(Date.now() - BURST_WINDOW_MINUTES * 60 * 1000)
	const [row] = await db
		.select({ resumedAt: sql<Date | null>`max(${accessStops.resumedAt})` })
		.from(accessStops)
		.where(and(eq(accessStops.workspaceId, p.workspaceId), eq(accessStops.agentId, p.agentId)))
	const resumedAt = row?.resumedAt ? new Date(row.resumedAt) : null
	return resumedAt && resumedAt > windowStart ? resumedAt : windowStart
}

/** The actions and kr this agent counted in the last burst window, read from the same daily counter. */
export async function countRecent(
	db: Database,
	p: { workspaceId: string; agentId: string },
): Promise<{ actions: number; spendKr: number }> {
	const since = await burstWindowStart(db, p)
	const sumOf = async (keyPrefix: string): Promise<number> => {
		const [row] = await db
			.select({ total: sql<string>`coalesce(sum((${events.data}->>'count')::int), 0)` })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, p.workspaceId),
					eq(events.actorId, p.agentId),
					eq(events.action, ACCESS_DAILY_COUNT_ACTION),
					gt(events.createdAt, since),
					like(sql<string>`${events.data}->>'key'`, `${keyPrefix}%`),
				),
			)
		return Number(row?.total ?? 0)
	}
	return {
		actions: await sumOf(`${p.agentId}:kind:`),
		spendKr: await sumOf(`${p.agentId}:spend_kr:`),
	}
}

/**
 * A burst of actions or of spend pauses the agent itself, with the reason, in the same stop state a
 * person's Pause uses (no second one). It only ever tightens: reads and saved drafts go on, and
 * only a person resumes. Like the daily cap it acts only once a person has turned daily_cap on;
 * until then it says what it would have done in the log and nothing else changes. Only an agent is
 * paused, never a person. Never throws: a failed check must not fail the call that was counted.
 */
export async function pauseOnBurst(
	db: Database,
	p: { workspaceId: string; agentId: string },
): Promise<{ paused: boolean; reason?: string }> {
	try {
		const reason = burstReason(await countRecent(db, p))
		if (!reason) return { paused: false }
		return await pauseForReason(db, p, reason)
	} catch (err) {
		logger.warn('Could not check an agent for a burst', {
			workspaceId: p.workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return { paused: false }
	}
}

/**
 * The shared end of every automatic pause: only an agent, only once daily_cap is on (in shadow it
 * says what it would have done), into the one stop state, then a card, a push and an alert. A pause
 * that already stands changes nothing and tells nobody twice.
 */
async function pauseForReason(
	db: Database,
	p: { workspaceId: string; agentId: string },
	reason: string,
): Promise<{ paused: boolean; reason?: string }> {
	const [actor] = await db
		.select({ type: actors.type })
		.from(actors)
		.where(eq(actors.id, p.agentId))
		.limit(1)
	if (actor?.type !== 'agent') return { paused: false }
	const modes = await loadProtectionModes(db, p.workspaceId)
	if (modes.daily_cap !== 'on') {
		logger.info('An agent would have paused itself (daily cap is in shadow)', {
			workspaceId: p.workspaceId,
			agentId: p.agentId,
		})
		return { paused: false }
	}
	const stop = await stopAgent(db, {
		workspaceId: p.workspaceId,
		agentId: p.agentId,
		stoppedBy: null,
		reason,
	})
	if (stop.alreadyStopped) return { paused: false }
	await notifyAutoPause(db, { workspaceId: p.workspaceId, agentId: p.agentId, reason })
	return { paused: true, reason }
}

/** One line per recipient domain an agent wrote to for the first time. Written by the resolver only. */
export const ACCESS_NEW_DOMAIN_ACTION = 'access_new_domain'

const domainOf = (address: string): string | null => {
	const clean = address.trim().toLowerCase()
	const domain = clean.slice(clean.lastIndexOf('@') + 1).replace(/[>\s]+$/, '')
	return clean.includes('@') && domain.includes('.') && domain.length <= 253 ? domain : null
}

/**
 * Writing to someone new: a recipient domain this agent has never written to before is counted, and
 * many new ones inside the burst window pause the agent. One new domain is normal. A domain of a
 * member of this workspace is never new. Like the burst check it acts only once daily_cap is on, and
 * it never throws: a failed check must not fail the send that was counted.
 */
export async function countNewDomains(
	db: Database,
	p: { workspaceId: string; agentId: string; recipients: readonly string[] },
): Promise<{ paused: boolean; reason?: string }> {
	try {
		const wanted = [...new Set(p.recipients.map(domainOf).filter((d): d is string => d !== null))]
		if (wanted.length === 0) return { paused: false }
		const internal = await db
			.select({ email: actors.email })
			.from(workspaceMembers)
			.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
			.where(eq(workspaceMembers.workspaceId, p.workspaceId))
		const own = new Set(internal.map((r) => (r.email ? domainOf(r.email) : null)))
		const candidates = wanted.filter((d) => !own.has(d))
		if (candidates.length === 0) return { paused: false }
		const seen = await db
			.select({ domain: sql<string>`${events.data}->>'domain'` })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, p.workspaceId),
					eq(events.actorId, p.agentId),
					eq(events.action, ACCESS_NEW_DOMAIN_ACTION),
					inArray(sql<string>`${events.data}->>'domain'`, candidates),
				),
			)
		const known = new Set(seen.map((r) => r.domain))
		for (const domain of candidates.filter((d) => !known.has(d))) {
			await recordEventReturning(db, {
				workspaceId: p.workspaceId,
				actorId: p.agentId,
				action: ACCESS_NEW_DOMAIN_ACTION,
				entityType: 'actor',
				entityId: p.agentId,
				data: { domain },
			})
		}
		const since = await burstWindowStart(db, p)
		const [row] = await db
			.select({ total: sql<string>`count(*)` })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, p.workspaceId),
					eq(events.actorId, p.agentId),
					eq(events.action, ACCESS_NEW_DOMAIN_ACTION),
					gt(events.createdAt, since),
				),
			)
		const reason = newDomainReason(Number(row?.total ?? 0))
		if (!reason) return { paused: false }
		return await pauseForReason(db, p, reason)
	} catch (err) {
		logger.warn('Could not check an agent for new recipient domains', {
			workspaceId: p.workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return { paused: false }
	}
}

/** How many items this agent did today under this capability and tag. */
export async function countToday(
	db: Database,
	p: { workspaceId: string; agentId: string; capability: string; tag: CapabilityTag },
): Promise<number> {
	const key = `${p.agentId}:${p.capability}:${p.tag}:${dayKey()}`
	return sumCounter(db, { workspaceId: p.workspaceId, action: ACCESS_DAILY_COUNT_ACTION, key })
}

/**
 * How many actions of one kind (a row's kind: email, tool:gmail, ...) this agent did today without
 * a person's yes. This is the number a row's per-day limit is compared with. It is counted in the
 * same daily counter as the daily cap, under its own key, so the two cannot disagree about "today".
 */
export async function countKindToday(
	db: Database,
	p: { workspaceId: string; agentId: string; kind: string },
): Promise<number> {
	const key = kindDayKey(p.agentId, p.kind)
	return sumCounter(db, { workspaceId: p.workspaceId, action: ACCESS_DAILY_COUNT_ACTION, key })
}

const kindDayKey = (agentId: string, kind: string): string => `${agentId}:kind:${kind}:${dayKey()}`

/** An action of this kind went out with no person's yes: it counts against a per-day limit. Never throws. */
export async function countKindAction(
	db: Database,
	p: { workspaceId: string; agentId: string; kind: string; tag?: CapabilityTag; items?: number },
): Promise<void> {
	if (p.tag === 'read') return
	try {
		await bumpCounter(db, {
			workspaceId: p.workspaceId,
			actorId: p.agentId,
			action: ACCESS_DAILY_COUNT_ACTION,
			entityType: 'actor',
			entityId: p.agentId,
			key: kindDayKey(p.agentId, p.kind),
			by: p.items ?? 1,
			data: { kind: p.kind, day: dayKey() },
		})
		await pauseOnBurst(db, p)
	} catch (err) {
		logger.warn('Could not count an action of a kind', {
			workspaceId: p.workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
	}
}

async function bumpDailyCount(
	db: Database,
	p: {
		workspaceId: string
		agentId: string
		capability: string
		tag: CapabilityTag
		items: number
	},
): Promise<void> {
	await bumpCounter(db, {
		workspaceId: p.workspaceId,
		actorId: p.agentId,
		action: ACCESS_DAILY_COUNT_ACTION,
		entityType: 'actor',
		entityId: p.agentId,
		key: `${p.agentId}:${p.capability}:${p.tag}:${dayKey()}`,
		by: p.items,
		data: { capability: p.capability, tag: p.tag, day: dayKey() },
	})
}

/** A shadow protection that would have stopped this call: counted once per agent, protection and day. */
async function noteWouldHaveStopped(
	db: Database,
	p: {
		workspaceId: string
		agentId: string
		protection: ProtectionId
		tag: CapabilityTag
		capability: string
		door: AccessDoor
	},
): Promise<void> {
	await bumpCounter(db, {
		workspaceId: p.workspaceId,
		actorId: p.agentId,
		action: ACCESS_WOULD_HAVE_STOPPED_ACTION,
		entityType: 'actor',
		entityId: p.agentId,
		key: `${p.agentId}:${p.protection}:${p.capability}:${p.tag}:${dayKey()}`,
		by: 1,
		data: {
			protection: p.protection,
			tag: p.tag,
			capability: p.capability,
			door: p.door,
			day: dayKey(),
		},
	})
}

/**
 * How many times each protection would have stopped something in the last `days` days, for the
 * page. Counts calls (the count field), not rows.
 */
export async function wouldHaveStoppedCounts(
	db: Database,
	workspaceId: string,
	days = 30,
): Promise<Record<string, number>> {
	const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
	const rows = await db
		.select({
			protection: sql<string>`${events.data}->>'protection'`,
			total: sql<string>`sum((${events.data}->>'count')::int)`,
		})
		.from(events)
		.where(
			and(
				eq(events.workspaceId, workspaceId),
				eq(events.action, ACCESS_WOULD_HAVE_STOPPED_ACTION),
				gt(events.createdAt, since),
			),
		)
		.groupBy(sql`${events.data}->>'protection'`)
	return Object.fromEntries(rows.map((r) => [r.protection, Number(r.total ?? 0)]))
}

// ── Starter rung ─────────────────────────────────────────────────────────────

/** How far up the chain of starting sessions the cap is read. */
const MAX_STARTER_HOPS = 5

export interface StarterLookup {
	workspaceId: string
	/** The session that started the calling session (spawned_by_session_id). */
	starterSessionId: string | null
	/** The integration and tool being called, so the starter's level for the same thing is read. */
	integrationId: string | null
	tool: string | null
	tag: CapabilityTag
	modes: Partial<Record<ProtectionId, ProtectionMode>>
	hops?: number
}

/**
 * The effective rung of the agent that started the calling session, for the same capability and
 * after its own ceilings, not its stored grant (CTO, 23 Dec 17:06). Null when no agent started the
 * session. A starter that cannot be read counts as Off: a cap that cannot be checked fails closed.
 */
export async function starterEffectiveRung(
	db: Database,
	p: StarterLookup,
): Promise<CapabilityGrantRung | null> {
	if (!p.starterSessionId) return null
	if ((p.hops ?? 0) >= MAX_STARTER_HOPS) return 'off'
	try {
		const [starter] = await db
			.select({ actorId: sessions.actorId, spawnedBySessionId: sessions.spawnedBySessionId })
			.from(sessions)
			.where(and(eq(sessions.id, p.starterSessionId), eq(sessions.workspaceId, p.workspaceId)))
			.limit(1)
		if (!starter) return 'off'
		let rung: CapabilityGrantRung = 'do'
		if (p.integrationId) {
			const levels = await loadAgentLevels(db, p.workspaceId, p.integrationId, starter.actorId)
			rung = levels ? rungOfAccess(levels.forTool(p.tool)) : 'off'
		}
		const origin = await resolveSessionOrigin(db, p.starterSessionId)
		const stopped = await isAgentStopped(db, p.workspaceId, starter.actorId)
		const above = await starterEffectiveRung(db, {
			...p,
			starterSessionId: starter.spawnedBySessionId,
			hops: (p.hops ?? 0) + 1,
		})
		const result = applyProtections(
			{
				tag: p.tag,
				rung,
				stopped,
				outsideContent: origin.outsideContent,
				starterRung: above,
				countToday: 0,
				items: 1,
			},
			p.modes,
		)
		return result.rung
	} catch (err) {
		logger.error('Could not read the rung of the agent that started a session, failing closed', {
			workspaceId: p.workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return 'off'
	}
}

// ── The protections, applied to one call ─────────────────────────────────────

export interface CallProtections {
	result: ProtectionResult
	origin: SessionOriginChain
}

/**
 * Reads the facts the new protections need and applies them to a rung. A call with no session has
 * no origin and no starter: only Stop can limit it. Shadow protections that would have stopped the
 * call are noted (once per agent and day), and the call goes on.
 */
export async function protectionsFor(
	db: Database,
	p: {
		workspaceId: string
		agentId: string
		sessionId?: string | null
		integrationId?: string | null
		tool?: string | null
		capability: string
		/** The grant capabilities this call stands on, when they differ from `capability`. */
		grantCapabilities?: string[]
		tag: CapabilityTag
		rung: CapabilityGrantRung
		items?: number
		/** The call only saves a draft. An agent's own Pause lets it through, the workspace Stop does not. */
		draft?: boolean
		/** kr the call moves, read from its own arguments (call-amount.ts). */
		amount?: number | null
		/** The call only saves a draft. An agent's own Pause lets it through, the workspace Stop does not. */
		draft?: boolean
		door: AccessDoor
	},
): Promise<CallProtections> {
	const switches = await loadProtectionModes(db, p.workspaceId)
	// A grant a use case installed is enforced from its first call, whatever the switches say.
	const fromFirstCall = await standsOnUseCaseGrant(db, {
		workspaceId: p.workspaceId,
		agentId: p.agentId,
		capabilities: p.grantCapabilities ?? [p.capability],
	})
	const modes = fromFirstCall ? allProtectionsOn() : switches
	const stopKind = await agentStopKind(db, p.workspaceId, p.agentId)
	const stopped = stopKind !== null
	const origin = p.sessionId
		? await resolveSessionOrigin(db, p.sessionId)
		: { outsideContent: false, starterSessionId: null, kind: 'person' as const }
	const starterRung = await starterEffectiveRung(db, {
		workspaceId: p.workspaceId,
		starterSessionId: origin.starterSessionId,
		integrationId: p.integrationId ?? null,
		tool: p.tool ?? null,
		tag: p.tag,
		modes: switches,
	})
	const items = p.items ?? 1
	const today =
		p.tag === 'read'
			? 0
			: await countToday(db, {
					workspaceId: p.workspaceId,
					agentId: p.agentId,
					capability: p.capability,
					tag: p.tag,
				})
	const caps = p.tag === 'read' ? {} : await loadAgentCaps(db, p)
	const spendToday =
		p.tag === 'spend'
			? await countSpendToday(db, { workspaceId: p.workspaceId, agentId: p.agentId })
			: 0
	const result = applyProtections(
		{
			tag: p.tag,
			rung: p.rung,
			stopped,
			// Only an agent's own Pause lets a draft through. The Stop of the whole workspace holds all.
			draft: p.draft && stopKind === 'agent',
			outsideContent: origin.outsideContent,
			starterRung,
			countToday: today,
			items,
			caps,
			spendToday,
			amount: p.amount ?? null,
		},
		modes,
	)
	for (const protection of result.shadowed) {
		try {
			await noteWouldHaveStopped(db, {
				workspaceId: p.workspaceId,
				agentId: p.agentId,
				protection,
				tag: p.tag,
				capability: p.capability,
				door: p.door,
			})
		} catch (err) {
			logger.warn('Could not note a protection that would have stopped a call', {
				workspaceId: p.workspaceId,
				protection,
				error: err instanceof Error ? err.name : 'unknown',
			})
		}
	}
	return { result, origin }
}

/** A call went through: it counts against the daily cap. Never throws; a count is not worth a call. */
export async function countAllowedCall(
	db: Database,
	p: {
		workspaceId: string
		agentId: string
		capability: string
		tag: CapabilityTag
		items?: number
	},
): Promise<void> {
	if (p.tag === 'read') return
	try {
		await bumpDailyCount(db, { ...p, items: p.items ?? 1 })
	} catch (err) {
		logger.warn('Could not count an allowed call', {
			workspaceId: p.workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
	}
}

// ── Tightening today's decision ──────────────────────────────────────────────

/** Why a protection lowered a call, as the cause a record and the words carry. */
export function protectionCause(
	id: ProtectionId,
): Extract<DecisionCause, { source: 'protection' }> {
	return { source: 'protection', protection: id }
}

/**
 * Applies the enforced protections to today's decision for a direct call (no draft, no check). The
 * answer is never looser than the decision: a ceiling at Ask holds, a ceiling at Off or Read
 * refuses, and Check then do cannot be honoured with no check, so it holds as Ask.
 */
export function tightenDecision(decision: GateDecision, result: ProtectionResult): GateDecision {
	if (result.enforced.length === 0) return decision
	const rank: Record<GateOutcome, number> = { allow: 0, check: 1, ask: 2, refuse: 3 }
	const ceiling = directCallOutcome(result.rung)
	const fromCeiling: GateOutcome = ceiling === 'allow' ? 'allow' : ceiling
	if (rank[fromCeiling] <= rank[decision.outcome]) return decision
	// The first enforced protection that lowered the rung is the cause.
	const cause = result.effects.find((e) => e.enforced)
	return {
		outcome: fromCeiling,
		cause: protectionCause(cause?.id ?? 'stopped'),
		inputs: decision.inputs,
	}
}

/** The rung a direct call's decision stands for before ceilings. A check counts as Check then do. */
export const rungOfDecision = (decision: GateDecision): CapabilityGrantRung =>
	rungOfOutcome(decision.outcome)

export { lowerRung }

/**
 * The one decision record for a call a protection held or refused where the door has no richer
 * description to give (a send, an object write). Repeats from one agent count on one record.
 * Returns the record's id, or null. Never throws: the refusal matters more than its record.
 */
export async function recordProtectionStop(
	db: Database,
	p: {
		workspaceId: string
		agentId: string
		sessionId?: string | null
		kind: string
		kindLabel: string
		outcome: 'ask' | 'refuse'
		protection: ProtectionId
		door: AccessDoor
		objectId?: string | null
	},
): Promise<number | null> {
	try {
		const decision: GateDecision = {
			outcome: p.outcome,
			cause: protectionCause(p.protection),
			inputs: { rowId: null, level: null, floorId: null, ownWork: false, initiator: 'unknown' },
		}
		const recorded = await recordGateDecision(db, {
			workspaceId: p.workspaceId,
			agentId: p.agentId,
			sessionId: p.sessionId ?? null,
			description: {
				agentId: p.agentId,
				kind: p.kind,
				write: true,
				audience: 'internal',
				initiator: 'unknown',
				ownWork: false,
				floor: null,
				viaDraft: false,
				approvalPath: p.outcome === 'ask',
			},
			decision,
			kindLabel: p.kindLabel,
			objectId: p.objectId ?? null,
			dedupeKey: `${p.agentId}:${p.door}:${p.kind}:${p.outcome}:${p.protection}`,
		})
		return recorded.eventId
	} catch (err) {
		logger.warn('Could not record a stop', {
			workspaceId: p.workspaceId,
			door: p.door,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return null
	}
}
