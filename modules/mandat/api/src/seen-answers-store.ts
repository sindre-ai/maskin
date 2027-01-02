import type { Database, Transaction } from '@maskin/db'
import { events, capabilityGrants, checkEvalCases, heldSends, objects } from '@maskin/db/schema'
import {
	type DoneLevel,
	GATE_DECISION_ACTION,
	GATE_FOLLOW_UP_ACTION,
	GRANT_MARKED_WRONG_ACTION,
	type GateOutcome,
} from '@maskin/shared'
import { and, desc, eq, gte, inArray, ne, sql } from 'drizzle-orm'
import {
	type AnswerFacts,
	type CardVerdict,
	type CheckerVerdict,
	type SeenAnswerOptions,
	buildStepUpEvidence,
} from './seen-answers'
import { useCaseCause } from './use-case'
import type { StepUpEvidence } from './use-case'

/** How far back the loader looks, and at most how many decisions it reads. A step needs 100 at most. */
export const SEEN_ANSWERS_WINDOW_DAYS = 90
export const SEEN_ANSWERS_MAX_DECISIONS = 1000

export interface LoadSeenAnswersParams {
	workspaceId: string
	agentId: string
	/** The capability: the row kind the grant is keyed on (email, tool:gmail, ...). */
	capability: string
	/** The type of object the action is about. Null reads every action of the capability. */
	objectType: string | null
	/** Answers seen some other way (digest opened, weekly sample read). Missing counts as zero. */
	seenElsewhere?: SeenAnswerOptions['seenElsewhere']
	/** When a new tool tag last came onto the grant. The count starts again after it. */
	toolTagsAddedAt?: Date | null
	now?: Date
}

const asVerdict = (v: string | null): CardVerdict =>
	v === 'as_is' || v === 'edited' || v === 'rejected' ? v : null

const asChecker = (v: string | null | undefined): CheckerVerdict =>
	v === 'pass' || v === 'fail' || v === 'unknown' ? v : null

/** The shadow follow-up speaks pass, block and unknown. The case row speaks pass, fail and unknown. */
const shadowAsChecker = (v: unknown): CheckerVerdict =>
	v === 'pass' ? 'pass' : v === 'block' ? 'fail' : v === 'unknown' ? 'unknown' : null

/** A real verdict beats unknown, and the case row beats the shadow follow-up. */
function pickChecker(fromCase: CheckerVerdict, fromShadow: CheckerVerdict): CheckerVerdict {
	if (fromCase === 'pass' || fromCase === 'fail') return fromCase
	if (fromShadow === 'pass' || fromShadow === 'fail') return fromShadow
	return fromCase ?? fromShadow
}

/**
 * The evidence the step-up function takes, for one grant (agent, capability, object type): which
 * answers a person saw, and for each whether it was corrected, undone or marked wrong, whether the
 * done-when lines held and whether a checker ran on it. Read from what the decision record already
 * holds: the gate decisions, the answered drafts' case rows, held sends a person cancelled and the
 * follow-ups. Read on every call and never cached. A workspace with no decisions, or no answered
 * card, returns an empty list, and the step-up function then offers nothing.
 *
 * Nothing here copies message text: the case rows are read without their text columns, and the
 * result holds verdicts, levels and times only.
 */
export async function loadStepUpEvidence(
	db: Database | Transaction,
	p: LoadSeenAnswersParams,
): Promise<{ evidence: StepUpEvidence[]; currentEpoch: string }> {
	const since = new Date((p.now ?? new Date()).getTime() - SEEN_ANSWERS_WINDOW_DAYS * 86_400_000)

	const decisions = await db
		.select({
			id: events.id,
			createdAt: events.createdAt,
			data: events.data,
			entityType: events.entityType,
			entityId: events.entityId,
		})
		.from(events)
		.where(
			and(
				eq(events.workspaceId, p.workspaceId),
				eq(events.action, GATE_DECISION_ACTION),
				gte(events.createdAt, since),
				sql`${events.data}->>'agentId' = ${p.agentId}`,
				sql`${events.data}->'description'->>'kind' = ${p.capability}`,
				sql`coalesce(${events.data}->>'rehearsed', 'false') <> 'true'`,
			),
		)
		.orderBy(desc(events.id))
		.limit(SEEN_ANSWERS_MAX_DECISIONS)

	const objectIds = [
		...new Set(
			decisions.flatMap((d) => {
				const id = (d.data as { objectId?: string | null } | null)?.objectId
				return typeof id === 'string' ? [id] : []
			}),
		),
	]
	const typeOf = new Map<string, string>()
	const verdictOf = new Map<string, { verdict: CardVerdict; checker: CheckerVerdict }>()
	const cancelled = new Set<string>()
	if (objectIds.length > 0) {
		const typed = await db
			.select({ id: objects.id, type: objects.type })
			.from(objects)
			.where(and(eq(objects.workspaceId, p.workspaceId), inArray(objects.id, objectIds)))
		for (const o of typed) typeOf.set(o.id, o.type)

		// No text columns: the verdicts are all the count needs.
		const cases = await db
			.select({
				objectId: checkEvalCases.objectId,
				personVerdict: checkEvalCases.personVerdict,
				checkerVerdict: checkEvalCases.checkerVerdict,
			})
			.from(checkEvalCases)
			.where(
				and(
					eq(checkEvalCases.workspaceId, p.workspaceId),
					inArray(checkEvalCases.objectId, objectIds),
					ne(checkEvalCases.personVerdict, 'pending'),
				),
			)
		for (const c of cases) {
			if (c.objectId)
				verdictOf.set(c.objectId, {
					verdict: asVerdict(c.personVerdict),
					checker: asChecker(c.checkerVerdict),
				})
		}

		const held = await db
			.select({ objectId: heldSends.objectId })
			.from(heldSends)
			.where(
				and(
					eq(heldSends.workspaceId, p.workspaceId),
					eq(heldSends.agentId, p.agentId),
					eq(heldSends.status, 'cancelled'),
					inArray(heldSends.objectId, objectIds),
				),
			)
		for (const h of held) cancelled.add(h.objectId)
	}

	// An action on the wrong type of object is not this grant's. An action with no object has no type.
	const mine = decisions.filter((d) => {
		if (p.objectType === null) return true
		const id = (d.data as { objectId?: string | null } | null)?.objectId
		return typeof id === 'string' && typeOf.get(id) === p.objectType
	})

	const followUps = new Map<
		number,
		{ outcomes: { outcome: string; done: DoneLevel }[]; shadow: CheckerVerdict }
	>()
	if (mine.length > 0) {
		const rows = await db
			.select({ id: events.id, data: events.data })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, p.workspaceId),
					eq(events.action, GATE_FOLLOW_UP_ACTION),
					inArray(
						sql<number>`(${events.data}->>'causeEventId')::bigint`,
						mine.map((d) => d.id),
					),
				),
			)
			.orderBy(events.id)
		for (const r of rows) {
			const data = r.data as {
				causeEventId?: number
				payload?: { kind?: string; outcome?: string; done?: DoneLevel; verdict?: string }
			} | null
			if (typeof data?.causeEventId !== 'number' || !data.payload) continue
			const entry = followUps.get(data.causeEventId) ?? { outcomes: [], shadow: null }
			if (data.payload.kind === 'outcome' && data.payload.outcome && data.payload.done)
				entry.outcomes.push({ outcome: data.payload.outcome, done: data.payload.done })
			if (data.payload.kind === 'shadow') entry.shadow = shadowAsChecker(data.payload.verdict)
			followUps.set(data.causeEventId, entry)
		}
	}

	// One draft has one card and one cancel. They belong to its newest decision, so an older
	// decision on the same draft is not counted as seen twice.
	const newestOfObject = new Map<string, number>()
	for (const d of mine) {
		const id = (d.data as { objectId?: string | null } | null)?.objectId
		if (typeof id === 'string' && !newestOfObject.has(id)) newestOfObject.set(id, d.id)
	}

	const answers: AnswerFacts[] = mine.map((d) => {
		const data = d.data as {
			outcome?: GateOutcome
			objectId?: string | null
			model?: { provider?: string | null; model?: string | null }
		} | null
		const objectId = typeof data?.objectId === 'string' ? data.objectId : null
		const owns = objectId !== null && newestOfObject.get(objectId) === d.id
		const card = owns && objectId ? verdictOf.get(objectId) : undefined
		const follow = followUps.get(d.id)
		const model = data?.model?.model ? `${data.model.provider ?? ''}:${data.model.model}` : null
		return {
			decisionEventId: d.id,
			at: (d.createdAt ?? new Date(0)).toISOString(),
			outcome: data?.outcome ?? 'ask',
			model,
			cardVerdict: card?.verdict ?? null,
			cancelled: owns && objectId !== null && cancelled.has(objectId),
			checker: pickChecker(card?.checker ?? null, follow?.shadow ?? null),
			outcomes: follow?.outcomes ?? [],
		}
	})

	// The last Mark wrong on this grant restarts the count at the tap, whatever the answers' own times.
	const [restart] = await db
		.select({ createdAt: events.createdAt })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, p.workspaceId),
				eq(events.action, GRANT_MARKED_WRONG_ACTION),
				sql`${events.data}->>'agent_id' = ${p.agentId}`,
				sql`${events.data}->>'capability' = ${p.capability}`,
				...(p.objectType === null ? [] : [eq(events.entityType, p.objectType)]),
			),
		)
		.orderBy(desc(events.id))
		.limit(1)

	// A grant a use case installed carries its done-when lines. One set by hand has none.
	const [own] = await db
		.select({ cause: capabilityGrants.cause })
		.from(capabilityGrants)
		.where(
			and(
				eq(capabilityGrants.workspaceId, p.workspaceId),
				eq(capabilityGrants.agentId, p.agentId),
				eq(capabilityGrants.capability, p.capability),
				eq(capabilityGrants.narrows, false),
			),
		)
		.limit(1)
	const hasDoneWhen = (own?.cause ?? '').startsWith(useCaseCause(''))

	return buildStepUpEvidence(answers, {
		hasDoneWhen,
		seenElsewhere: p.seenElsewhere,
		toolTagsAddedAt: p.toolTagsAddedAt ?? null,
		countRestartedAt: restart?.createdAt ?? null,
	})
}
