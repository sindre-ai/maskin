import type { Database } from '@maskin/db'
import { events, actors } from '@maskin/db/schema'
import {
	type DoneLevel,
	GATE_DECISION_ACTION,
	GATE_FOLLOW_UP_ACTION,
	type GateOutcome,
	type MandateInitiator,
	NOBODY_WATCHING_INITIATORS,
	type ShadowVerdict,
} from '@maskin/shared'
import { and, asc, desc, eq, inArray, lt, sql } from 'drizzle-orm'
import type { GateDecisionData, GateFollowUpData } from './record'
import type { DecisionInputs } from './types'

/**
 * The Why view: the chain behind one object (or session), read from the gate records. A link the
 * records do not hold comes back as { recorded: false }, which the page shows as "not recorded".
 * Nothing is guessed to fill a gap. Reads only.
 */

export type Linked<T> = { recorded: true; value: T } | { recorded: false }

const recorded = <T>(value: T): Linked<T> => ({ recorded: true, value })
const notRecorded: Linked<never> = { recorded: false }

export interface WhyOutcome {
	eventId: number
	at: string | null
	outcome: string
	done: DoneLevel
	reference: string | null
}

export interface WhyRowDrop {
	eventId: number
	at: string | null
	kind: 'dropped' | 'restored'
	rowId: string
	detail: string
}

export interface WhyDecision {
	eventId: number
	at: string | null
	outcome: GateOutcome
	/** The same words the agent was given. */
	wording: { cause: string; changedBy: string; text: string }
	rehearsed: boolean
	initiator: MandateInitiator
	/** true for a routine, agent or unknown run: nobody was watching. */
	nobodyWatching: boolean
	agent: Linked<{ id: string; name: string | null }>
	/** The step before: what started the run. */
	startedBy: Linked<{ eventId: number; action: string; at: string | null }>
	session: Linked<{ id: string; spawnedBySessionId: string | null; conversationId: string | null }>
	model: Linked<{ provider: string | null; model: string | null }>
	/** The row, level or floor that applied. */
	rule: Linked<{ rule: string; rowId: string | null; tier: string | null; floorId: string | null }>
	check: Linked<{ result: string; sourceTag: string | null }>
	/** Who decided. A person's tap on an Ask is not stored here yet, so an Ask reads not recorded. */
	decidedBy: Linked<'gate'>
	/** The checker's shadow verdict on an Ask, stored next to the answer. Never read by the gate. */
	shadow: Linked<ShadowVerdict>
	outcomes: WhyOutcome[]
	/** The result: the latest outcome, or not recorded. */
	result: Linked<WhyOutcome>
	rowChanges: WhyRowDrop[]
	/** false when the record has no stored inputs, so a Replay shows inputs not recorded. */
	replayable: boolean
	corrects: number | null
}

export interface WhyChain {
	entityId: string
	decisions: WhyDecision[]
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null)

export function isNobodyWatching(initiator: MandateInitiator): boolean {
	return (NOBODY_WATCHING_INITIATORS as readonly string[]).includes(initiator)
}

/** A decision record that holds the inputs the Replay needs. Older shapes do not. */
export function hasStoredInputs(data: Partial<GateDecisionData> | null | undefined): boolean {
	const inputs = data?.inputs as Partial<DecisionInputs> | undefined
	return Boolean(data?.description && inputs && typeof inputs.initiator === 'string')
}

type EventRow = typeof events.$inferSelect

export function buildWhyDecision(
	row: EventRow,
	extras: {
		agentName: string | null
		startedBy: { eventId: number; action: string; at: string | null } | null
		followUps: EventRow[]
	},
): WhyDecision {
	const data = (row.data ?? {}) as Partial<GateDecisionData>
	const initiator: MandateInitiator =
		data.description?.initiator ?? data.inputs?.initiator ?? 'unknown'
	const outcomes: WhyOutcome[] = []
	const rowChanges: WhyRowDrop[] = []
	let shadow: ShadowVerdict | null = null
	for (const f of extras.followUps) {
		const fd = (f.data ?? {}) as Partial<GateFollowUpData>
		const payload = fd.payload
		if (!payload) continue
		if (payload.kind === 'outcome') {
			outcomes.push({
				eventId: f.id,
				at: iso(f.createdAt),
				outcome: payload.outcome,
				done: payload.done,
				reference: payload.reference ?? null,
			})
		} else if (payload.kind === 'shadow') {
			shadow = payload.verdict
		} else if (payload.kind === 'row_dropped') {
			rowChanges.push({
				eventId: f.id,
				at: iso(f.createdAt),
				kind: 'dropped',
				rowId: payload.rowId,
				detail: `${payload.from} to ${payload.to}: ${payload.cause}`,
			})
		} else if (payload.kind === 'row_restored') {
			rowChanges.push({
				eventId: f.id,
				at: iso(f.createdAt),
				kind: 'restored',
				rowId: payload.rowId,
				detail: `back to ${payload.tier}`,
			})
		}
	}
	const latest = outcomes.length > 0 ? outcomes[outcomes.length - 1] : undefined
	const outcome = data.outcome ?? 'refuse'
	const delegation = data.delegation
	return {
		eventId: row.id,
		at: iso(row.createdAt),
		outcome,
		wording: data.wording ?? { cause: '', changedBy: '', text: '' },
		rehearsed: data.rehearsed ?? false,
		initiator,
		nobodyWatching: isNobodyWatching(initiator),
		agent: data.agentId ? recorded({ id: data.agentId, name: extras.agentName }) : notRecorded,
		startedBy: extras.startedBy ? recorded(extras.startedBy) : notRecorded,
		session: delegation?.sessionId
			? recorded({
					id: delegation.sessionId,
					spawnedBySessionId: delegation.spawnedBySessionId,
					conversationId: delegation.conversationId,
				})
			: notRecorded,
		model:
			data.model && (data.model.provider || data.model.model) ? recorded(data.model) : notRecorded,
		rule: data.policy
			? recorded({
					rule: data.policy.rule,
					rowId: data.policy.rowId,
					tier: data.policy.tier,
					floorId: data.inputs?.floorId ?? null,
				})
			: notRecorded,
		check: data.check
			? recorded({ result: data.check.result, sourceTag: data.check.sourceTag ?? null })
			: notRecorded,
		decidedBy: outcome === 'ask' ? notRecorded : recorded('gate' as const),
		shadow: shadow ? recorded(shadow) : notRecorded,
		outcomes,
		result: latest ? recorded(latest) : notRecorded,
		rowChanges,
		replayable: hasStoredInputs(data),
		corrects: data.corrects ?? null,
	}
}

/** The chain behind one object or session id, oldest decision first. */
export async function loadWhy(
	db: Database,
	workspaceId: string,
	entityId: string,
): Promise<WhyChain> {
	const rows = await db
		.select()
		.from(events)
		.where(
			and(
				eq(events.workspaceId, workspaceId),
				eq(events.entityId, entityId),
				inArray(events.action, [GATE_DECISION_ACTION, GATE_FOLLOW_UP_ACTION]),
			),
		)
		.orderBy(asc(events.id))
	const decisions = rows.filter((r) => r.action === GATE_DECISION_ACTION)
	const followUps = rows.filter((r) => r.action === GATE_FOLLOW_UP_ACTION)

	const agentIds = [
		...new Set(
			decisions
				.map((d) => (d.data as Partial<GateDecisionData> | null)?.agentId)
				.filter((id): id is string => typeof id === 'string'),
		),
	]
	const agentRows =
		agentIds.length > 0
			? await db
					.select({ id: actors.id, name: actors.name })
					.from(actors)
					.where(inArray(actors.id, agentIds))
			: []
	const names = new Map(agentRows.map((a) => [a.id, a.name]))

	const causeIds = [
		...new Set(
			decisions
				.map((d) => (d.data as Partial<GateDecisionData> | null)?.causeEventId)
				.filter((id): id is number => typeof id === 'number'),
		),
	]
	const causeRows =
		causeIds.length > 0
			? await db
					.select({ id: events.id, action: events.action, createdAt: events.createdAt })
					.from(events)
					.where(and(eq(events.workspaceId, workspaceId), inArray(events.id, causeIds)))
			: []
	const causes = new Map(causeRows.map((c) => [c.id, c]))

	return {
		entityId,
		decisions: decisions.map((d) => {
			const data = (d.data ?? {}) as Partial<GateDecisionData>
			const cause =
				typeof data.causeEventId === 'number' ? causes.get(data.causeEventId) : undefined
			return buildWhyDecision(d, {
				agentName: data.agentId ? (names.get(data.agentId) ?? null) : null,
				startedBy: cause
					? { eventId: cause.id, action: cause.action, at: iso(cause.createdAt) }
					: null,
				followUps: followUps.filter(
					(f) => (f.data as Partial<GateFollowUpData> | null)?.causeEventId === d.id,
				),
			})
		}),
	}
}

export interface GateDecisionListItem {
	eventId: number
	at: string | null
	entityType: string
	entityId: string
	agentId: string | null
	kind: string | null
	outcome: GateOutcome | null
	initiator: MandateInitiator
	nobodyWatching: boolean
	rehearsed: boolean
}

/**
 * Recent decisions of a workspace, newest first. nobodyWatching keeps only the runs no person
 * started: routine, agent and unknown.
 */
export async function listGateDecisions(
	db: Database,
	workspaceId: string,
	opts: { nobodyWatching?: boolean; limit?: number; beforeEventId?: number },
): Promise<{ items: GateDecisionListItem[]; nextCursor: number | null }> {
	const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200)
	const conditions = [eq(events.workspaceId, workspaceId), eq(events.action, GATE_DECISION_ACTION)]
	if (opts.beforeEventId) conditions.push(lt(events.id, opts.beforeEventId))
	if (opts.nobodyWatching) {
		// An old or odd record with no initiator reads as unknown, so it is in this filter too.
		const list = sql.join(
			NOBODY_WATCHING_INITIATORS.map((i) => sql`${i}`),
			sql`, `,
		)
		conditions.push(
			sql`coalesce(${events.data} -> 'description' ->> 'initiator', 'unknown') in (${list})`,
		)
	}
	const rows = await db
		.select()
		.from(events)
		.where(and(...conditions))
		.orderBy(desc(events.id))
		.limit(limit + 1)
	const page = rows.slice(0, limit)
	const items = page.map((r) => {
		const data = (r.data ?? {}) as Partial<GateDecisionData>
		const initiator: MandateInitiator = data.description?.initiator ?? 'unknown'
		return {
			eventId: r.id,
			at: iso(r.createdAt),
			entityType: r.entityType,
			entityId: r.entityId,
			agentId: data.agentId ?? null,
			kind: data.description?.kind ?? null,
			outcome: data.outcome ?? null,
			initiator,
			nobodyWatching: isNobodyWatching(initiator),
			rehearsed: data.rehearsed ?? false,
		}
	})
	const last = page[page.length - 1]
	return { items, nextCursor: rows.length > limit && last ? last.id : null }
}
