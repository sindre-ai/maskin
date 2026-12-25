import { randomUUID } from 'node:crypto'
import { GRANT_RUNGS } from '@mandat/api'
import type { Database, Transaction } from '@maskin/db'
import {
	events,
	agentSkills,
	capabilityGrants,
	objects,
	relationships,
	workspaceSkills,
} from '@maskin/db/schema'
import {
	CORRECTION_WINDOW_DAYS,
	LESSON_APPLIED_ACTION,
	LESSON_DESTINATIONS,
	LESSON_PROPOSAL_ACTION,
	type LessonDestination,
	parseSkillMd,
	serializeSkillMd,
} from '@maskin/shared'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { AgentStorageManager } from '../../services/agent-storage'
import { workspaceSkillKey } from '../../services/agent-storage'
import { recordEvent } from '../events/record-event'
import { isWorkspaceHumanAdminOrOwner, isWorkspaceHumanNonViewer } from '../workspace-auth'
import { LESSON_OPTION_LABELS, type LessonCause } from './corrections'

/**
 * The tap on a lesson proposal card (spec section 7). The card has three buttons, one per home. A
 * person's tap is a reply whose text is exactly one button label, the same way a status button
 * works, and it is written in the same transaction as the reply. Nothing is applied alone: this
 * runs only on a person's own tap, and only once per proposal.
 *
 * Whatever the home, it stores the decision record ids as its cause, so the lesson can be traced
 * back to the corrections it came from. No new relationship type and no new store.
 */

export interface LessonTap {
	proposalEventId: number
	destination: LessonDestination
	cause: LessonCause
}

/** The proposal behind a card, and the home a reply picked. Null when the reply is not a tap. */
export async function resolveLessonTap(
	db: Database,
	p: { workspaceId: string; entityId: string; parentEventId: number | undefined; content: string },
): Promise<LessonTap | null> {
	if (p.parentEventId === undefined) return null
	const reply = p.content.trim()
	const destination = LESSON_DESTINATIONS.find((d) => LESSON_OPTION_LABELS[d] === reply)
	if (!destination) return null
	const [proposal] = await db
		.select({ id: events.id, data: events.data })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, p.workspaceId),
				eq(events.action, LESSON_PROPOSAL_ACTION),
				eq(events.entityId, p.entityId),
				sql`${events.data}->>'cardEventId' = ${String(p.parentEventId)}`,
			),
		)
		.limit(1)
	if (!proposal) return null
	return {
		proposalEventId: Number(proposal.id),
		destination,
		cause: proposal.data as unknown as LessonCause,
	}
}

export type LessonResult =
	| { applied: true; destination: LessonDestination; resultId: string }
	| { applied: false; reason: 'already_applied' | 'not_allowed' | 'nothing_to_change' }

const causeText = (cause: LessonCause) => `lesson from records ${cause.decisionEventIds.join(', ')}`

/** One step down the ladder, never below Ask: Off and Read would stop the work, not teach it. */
function stepDown(rung: (typeof GRANT_RUNGS)[number]): (typeof GRANT_RUNGS)[number] {
	const ask = GRANT_RUNGS.indexOf('ask')
	const at = GRANT_RUNGS.indexOf(rung)
	return at <= ask ? rung : (GRANT_RUNGS[at - 1] as (typeof GRANT_RUNGS)[number])
}

function lessonLine(cause: LessonCause): string {
	const count = cause.decisionEventIds.length
	const how = cause.hows.join(', ')
	return `- When you do ${cause.capability} on ${cause.objectType} items, check first: a person corrected it ${count} times in ${CORRECTION_WINDOW_DAYS} days (${how}). Cause: ${causeText(cause)}.`
}

async function applyGrant(
	tx: Transaction,
	p: { workspaceId: string; personId: string; cause: LessonCause },
): Promise<string | null> {
	const { cause } = p
	const [row] = await tx
		.select()
		.from(capabilityGrants)
		.where(
			and(
				eq(capabilityGrants.workspaceId, p.workspaceId),
				eq(capabilityGrants.agentId, cause.agentId),
				eq(capabilityGrants.capability, cause.capability),
				eq(capabilityGrants.narrows, false),
				isNull(capabilityGrants.audience),
				isNull(capabilityGrants.initiator),
			),
		)
		.limit(1)
	if (row) {
		const rung = stepDown(row.rung)
		if (rung === row.rung) return null
		await tx
			.update(capabilityGrants)
			.set({
				rung,
				source: 'person',
				setBy: p.personId,
				cause: causeText(cause),
				setAt: new Date(),
			})
			.where(eq(capabilityGrants.id, row.id))
		return row.id
	}
	const [created] = await tx
		.insert(capabilityGrants)
		.values({
			workspaceId: p.workspaceId,
			agentId: cause.agentId,
			capability: cause.capability,
			rung: 'ask',
			narrows: false,
			source: 'person',
			setBy: p.personId,
			cause: causeText(cause),
		})
		.returning({ id: capabilityGrants.id })
	return created?.id ?? null
}

async function applyKnowledge(
	tx: Transaction,
	p: { workspaceId: string; personId: string; cause: LessonCause },
): Promise<string> {
	const { cause } = p
	const count = cause.decisionEventIds.length
	const today = new Date().toISOString().slice(0, 10)
	const content = [
		`A person corrected the ${cause.capability} actions of one agent on ${cause.objectType} items ${count} times in ${CORRECTION_WINDOW_DAYS} days.`,
		'',
		`- How: ${cause.hows.join(', ')}`,
		`- Reasons given: ${cause.reasons.length > 0 ? cause.reasons.join(', ') : 'none'}`,
		`- Decision records: ${cause.decisionEventIds.join(', ')}`,
	].join('\n')
	const [created] = await tx
		.insert(objects)
		.values({
			workspaceId: p.workspaceId,
			type: 'knowledge',
			status: 'draft',
			title: `Lesson: ${cause.capability} on ${cause.objectType}`,
			content,
			driver: p.personId,
			createdBy: p.personId,
			metadata: {
				summary: `A person corrected ${cause.capability} on ${cause.objectType} items ${count} times in ${CORRECTION_WINDOW_DAYS} days. This page keeps the cause so a lesson can be filed.`,
				doc_type: 'reference',
				confidence: 'low',
				confidence_reason: 'Counts from decision records, no reading of the corrected text.',
				source: `Decision records ${cause.decisionEventIds.join(', ')}, ${today}`,
				review_cadence: 'quarterly',
				last_validated_at: today,
				cause: { decision_event_ids: cause.decisionEventIds, agent_id: cause.agentId },
			},
		})
		.returning({ id: objects.id })
	if (!created) throw new Error('INSERT returned no row')
	// The page relates to the object the newest correction was made on.
	await tx
		.insert(relationships)
		.values({
			sourceType: 'object',
			sourceId: created.id,
			targetType: 'object',
			targetId: cause.objectId,
			type: 'relates_to',
			createdBy: p.personId,
		})
		.onConflictDoNothing()
	await recordEvent(tx, {
		workspaceId: p.workspaceId,
		actorId: p.personId,
		action: 'created',
		entityType: 'object',
		entityId: created.id,
		data: { type: 'knowledge', title: `Lesson: ${cause.capability} on ${cause.objectType}` },
	})
	return created.id
}

async function applySkill(
	tx: Transaction,
	p: {
		workspaceId: string
		personId: string
		cause: LessonCause
		storage: Pick<AgentStorageManager, 'putWorkspaceSkill'>
	},
): Promise<string> {
	const { cause } = p
	const name = `lessons-${cause.agentId.slice(0, 8).toLowerCase()}`
	const line = lessonLine(cause)
	const [existing] = await tx
		.select()
		.from(workspaceSkills)
		.where(and(eq(workspaceSkills.workspaceId, p.workspaceId), eq(workspaceSkills.name, name)))
		.for('update')
		.limit(1)

	let skillId: string
	if (existing) {
		skillId = existing.id
		const parsed = parseSkillMd(existing.content)
		const body = parsed.content.trimEnd()
		const next = serializeSkillMd({
			name,
			description: parsed.description,
			frontmatter: parsed.frontmatter,
			content: `${body}\n${line}\n`,
		})
		await tx
			.update(workspaceSkills)
			.set({
				content: next,
				sizeBytes: Buffer.byteLength(next, 'utf-8'),
				isValid: true,
				updatedAt: new Date(),
			})
			.where(eq(workspaceSkills.id, existing.id))
		await p.storage.putWorkspaceSkill(p.workspaceId, existing.id, next)
	} else {
		skillId = randomUUID()
		const content = serializeSkillMd({
			name,
			description: 'Lessons from corrections a person made to this agent. Read before you act.',
			content: `# Lessons from corrections\n\n${line}\n`,
		})
		await tx.insert(workspaceSkills).values({
			id: skillId,
			workspaceId: p.workspaceId,
			name,
			description: 'Lessons from corrections a person made to this agent. Read before you act.',
			content,
			storageKey: workspaceSkillKey(p.workspaceId, skillId),
			sizeBytes: Buffer.byteLength(content, 'utf-8'),
			isValid: true,
			createdBy: p.personId,
		})
		await p.storage.putWorkspaceSkill(p.workspaceId, skillId, content)
	}
	await tx
		.insert(agentSkills)
		.values({ actorId: cause.agentId, workspaceSkillId: skillId })
		.onConflictDoNothing()
	await recordEvent(tx, {
		workspaceId: p.workspaceId,
		actorId: p.personId,
		action: existing ? 'updated' : 'created',
		entityType: 'workspace_skill',
		entityId: skillId,
		data: { id: skillId, name },
	})
	return skillId
}

/**
 * Sends a proposal to the home the person picked, once. Run inside the transaction of the reply.
 * Changing a grant is for a human admin or owner, as everywhere else; the other two homes need a
 * human who can write. A second tap on the same proposal changes nothing.
 */
export async function applyLessonTap(
	tx: Transaction,
	p: {
		tap: LessonTap
		workspaceId: string
		personId: string
		storage: Pick<AgentStorageManager, 'putWorkspaceSkill'>
	},
): Promise<LessonResult> {
	const db = tx as unknown as Database
	const allowed =
		p.tap.destination === 'grant'
			? await isWorkspaceHumanAdminOrOwner(db, p.personId, p.workspaceId)
			: await isWorkspaceHumanNonViewer(db, p.personId, p.workspaceId)
	if (!allowed) return { applied: false, reason: 'not_allowed' }

	await tx.execute(
		sql`select pg_advisory_xact_lock(hashtext(${`lesson-apply:${p.tap.proposalEventId}`}))`,
	)
	const [done] = await tx
		.select({ id: events.id })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, p.workspaceId),
				eq(events.action, LESSON_APPLIED_ACTION),
				sql`${events.data}->>'proposalEventId' = ${String(p.tap.proposalEventId)}`,
			),
		)
		.limit(1)
	if (done) return { applied: false, reason: 'already_applied' }

	const base = { workspaceId: p.workspaceId, personId: p.personId, cause: p.tap.cause }
	let resultId: string | null
	if (p.tap.destination === 'grant') resultId = await applyGrant(tx, base)
	else if (p.tap.destination === 'knowledge') resultId = await applyKnowledge(tx, base)
	else resultId = await applySkill(tx, { ...base, storage: p.storage })
	if (!resultId) return { applied: false, reason: 'nothing_to_change' }

	await recordEvent(tx, {
		workspaceId: p.workspaceId,
		actorId: p.personId,
		action: LESSON_APPLIED_ACTION,
		entityType: 'object',
		entityId: p.tap.cause.objectId,
		data: {
			proposalEventId: p.tap.proposalEventId,
			destination: p.tap.destination,
			resultId,
			decisionEventIds: p.tap.cause.decisionEventIds,
		},
	})
	return { applied: true, destination: p.tap.destination, resultId }
}
