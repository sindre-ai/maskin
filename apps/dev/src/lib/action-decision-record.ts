/**
 * action-decision-record.ts — one decision record for an action, written by the action itself in
 * the same step (bet "Protokol decision record", task "Write a record with each action").
 *
 * The decision is caught by what was done, not by spotting a phrase, and no model is involved
 * anywhere in this file: it reads rows and writes one row.
 *
 * What counts (the server sees the action and the session that made it):
 *   - status_move: a bet changes status, or a task moves to done or discarded (ASSUMED narrowing,
 *     the noisiest moves are left out; see TASK_RECORDED_STATUSES);
 *   - merge: a pull request is merged through the GitHub proxy;
 *   - trigger_toggle: a trigger is switched on or off.
 *
 * Who it is written for:
 *   - An agent acting in a session that a person's chat message or comment started: a record with
 *     source action, the person as decider, and the message linked in allowed_by_kind and
 *     allowed_by_id. Only the id of the message is stored, never its text.
 *   - A person making the move themselves: source action, decider the person, no allowed-by.
 *   - An agent merge, or a bet flipped to live, in a session no person's words started: source
 *     agent_reported (self-reported), the agent as decider.
 *   - Any other agent action (a schedule, another agent, an event trigger that keeps no event):
 *     nothing. The session does not say who is behind it, and unknown is never read as a person.
 *   - A status move made by tapping a decision card: nothing. The card answer holds that record.
 *
 * Stored: ids, labels, statuses and the message id. No titles, drafts or comment text.
 *
 * Never throws and never poisons the caller's transaction: the write runs in its own savepoint,
 * and a failure is logged and swallowed. The action itself stands.
 */
import type { Database, Transaction } from '@maskin/db'
import { events, actors, messages, objects, relationships, sessions } from '@maskin/db/schema'
import { DECISION_TYPE, type DecisionSource } from '@maskin/ext-decisions/shared'
import { and, eq, sql } from 'drizzle-orm'
import { trackDecisionCreated } from './decision-record'
import { recordEvent } from './events/record-event'
import { logger } from './logger'
import { openLinks } from './relationship-links'

export type ActionKind = 'status_move' | 'merge' | 'trigger_toggle'
export type AllowedByKind = 'chat_message' | 'comment'

/** A bet moves to any status; a task only to one of these. ASSUMED, narrow further past ~30 a day. */
export const TASK_RECORDED_STATUSES: readonly string[] = ['done', 'discarded']

/** The status a bet flips to when it goes live, which an agent's own flip marks self-reported. */
const LIVE_STATUS = 'live'

type Writer = Database | Transaction

/** The person's message that started a session, by what the server's own records say. */
export interface StartedBy {
	personId: string
	kind: AllowedByKind
	id: number
}

/**
 * The person whose message started this session, or null. Read from the records of the session
 * and never from anything the agent says. The session id arrives in a request header the caller
 * sets, so it only counts when the session is this agent's own, in this workspace:
 *   - a chat message: the conversation's spawned edge points at it (metadata.messageId);
 *   - a comment that mentioned the agent: sessions.config.source_comment_event_id.
 * A session another agent started, a schedule, or an event trigger has no such message: null.
 */
export async function findStartedByPerson(
	db: Writer,
	sessionId: string | null | undefined,
	caller: { workspaceId: string; actorId: string },
): Promise<StartedBy | null> {
	if (!sessionId) return null
	const [session] = await db
		.select({
			id: sessions.id,
			workspaceId: sessions.workspaceId,
			actorId: sessions.actorId,
			config: sessions.config,
			conversationId: sessions.conversationId,
			spawnedBySessionId: sessions.spawnedBySessionId,
		})
		.from(sessions)
		.where(eq(sessions.id, sessionId))
		.limit(1)
	if (!session || session.spawnedBySessionId) return null
	if (session.workspaceId !== caller.workspaceId || session.actorId !== caller.actorId) return null

	if (session.conversationId) {
		const [edge] = await db
			.select({ metadata: relationships.metadata })
			.from(relationships)
			.where(
				and(
					openLinks,
					eq(relationships.sourceType, 'conversation'),
					eq(relationships.sourceId, session.conversationId),
					eq(relationships.targetType, 'session'),
					eq(relationships.targetId, session.id),
					eq(relationships.type, 'spawned'),
				),
			)
			.limit(1)
		const messageId = (edge?.metadata as { messageId?: unknown } | null | undefined)?.messageId
		if (typeof messageId === 'number') {
			const [author] = await db
				.select({ id: actors.id, type: actors.type })
				.from(messages)
				.innerJoin(actors, eq(actors.id, messages.actorId))
				.where(eq(messages.id, messageId))
				.limit(1)
			if (author?.type === 'human')
				return { personId: author.id, kind: 'chat_message', id: messageId }
		}
	}

	const commentId = (session.config as { source_comment_event_id?: unknown } | null)
		?.source_comment_event_id
	if (typeof commentId === 'number') {
		const [author] = await db
			.select({ id: actors.id, type: actors.type })
			.from(events)
			.innerJoin(actors, eq(actors.id, events.actorId))
			.where(and(eq(events.id, commentId), eq(events.action, 'commented')))
			.limit(1)
		if (author?.type === 'human') return { personId: author.id, kind: 'comment', id: commentId }
	}
	return null
}

/** Whether a status move is one this record covers. */
export function isRecordedStatusMove(p: {
	targetType: string
	toStatus: string
}): boolean {
	if (p.targetType === 'bet') return true
	if (p.targetType === 'task') return TASK_RECORDED_STATUSES.includes(p.toStatus)
	return false
}

export interface ActionFacts {
	workspaceId: string
	/** Who did it. */
	actorId: string
	/** Left unset by callers that do not know it; looked up from the actor. */
	actorType?: string
	/** The calling session (X-Maskin-Session-Id). Unset for a person's own client. */
	sessionId?: string | null
	kind: ActionKind
	/** What the action touched: bet, task, trigger, pull_request. */
	targetType: string
	/** An id or a label such as owner/repo#12. Never a title. */
	targetId: string
	fromStatus?: string | null
	toStatus?: string | null
	/** Tells one action from the next on the same target, so a retry writes nothing twice. */
	actionKey: string
}

const KIND_LABEL: Record<ActionKind, (f: ActionFacts) => string> = {
	status_move: (f) => `Moved a ${f.targetType} to ${f.toStatus ?? 'a new status'}`,
	merge: () => 'Merged a pull request',
	trigger_toggle: (f) => `Switched a trigger ${f.toStatus === 'on' ? 'on' : 'off'}`,
}

async function actorTypeOf(db: Writer, facts: ActionFacts): Promise<string | null> {
	if (facts.actorType) return facts.actorType
	const [actor] = await db
		.select({ type: actors.type })
		.from(actors)
		.where(eq(actors.id, facts.actorId))
		.limit(1)
	return actor?.type ?? null
}

/**
 * What record, if any, one action leaves. Pure on its inputs so each case can be tested alone.
 * Null means nothing is written.
 */
export function planRecord(p: {
	facts: Pick<ActionFacts, 'kind' | 'targetType' | 'toStatus' | 'actorId'>
	actorType: string | null
	startedBy: StartedBy | null
}): {
	source: DecisionSource
	deciderId: string
	deciderType: 'human' | 'agent'
	allowedBy: StartedBy | null
} | null {
	const { facts, actorType, startedBy } = p
	if (actorType === 'human') {
		return { source: 'action', deciderId: facts.actorId, deciderType: 'human', allowedBy: null }
	}
	if (actorType !== 'agent') return null
	if (startedBy) {
		return {
			source: 'action',
			deciderId: startedBy.personId,
			deciderType: 'human',
			allowedBy: startedBy,
		}
	}
	const selfReported =
		facts.kind === 'merge' ||
		(facts.kind === 'status_move' && facts.targetType === 'bet' && facts.toStatus === LIVE_STATUS)
	if (!selfReported) return null
	return {
		source: 'agent_reported',
		deciderId: facts.actorId,
		deciderType: 'agent',
		allowedBy: null,
	}
}

/**
 * Writes the record for one action, once. Returns the new record's id, or null when nothing is
 * written (not covered, no person behind it, already written, or the write failed).
 */
export async function recordActionDecision(db: Writer, facts: ActionFacts): Promise<string | null> {
	try {
		// The whole write, lookups included, runs in its own transaction (a savepoint when the
		// caller is already in one), so a failure here cannot abort the caller's transaction.
		const result = await (db as Database).transaction(async (tx) => {
			// One writer per action at a time, so a retry or a second instance cannot insert twice.
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtext(${`decision-action:${facts.workspaceId}:${facts.actionKey}`}))`,
			)
			const actorType = await actorTypeOf(tx, facts)
			const startedBy =
				actorType === 'agent'
					? await findStartedByPerson(tx, facts.sessionId, {
							workspaceId: facts.workspaceId,
							actorId: facts.actorId,
						})
					: null
			const plan = planRecord({ facts, actorType, startedBy })
			if (!plan) return null
			const [existing] = await tx
				.select({ id: objects.id })
				.from(objects)
				.where(
					and(
						eq(objects.workspaceId, facts.workspaceId),
						eq(objects.type, DECISION_TYPE),
						sql`${objects.metadata}->>'action_key' = ${facts.actionKey}`,
					),
				)
				.limit(1)
			if (existing) return null
			const [record] = await tx
				.insert(objects)
				.values({
					workspaceId: facts.workspaceId,
					type: DECISION_TYPE,
					title: KIND_LABEL[facts.kind](facts),
					status: 'decided',
					metadata: {
						source: plan.source,
						action_kind: facts.kind,
						action_key: facts.actionKey,
						target_type: facts.targetType,
						target_id: facts.targetId,
						...(facts.fromStatus ? { from_status: facts.fromStatus } : {}),
						...(facts.toStatus ? { to_status: facts.toStatus } : {}),
						decider: plan.deciderId,
						...(plan.allowedBy
							? {
									allowed_by: 'A person asked for it in a message',
									allowed_by_kind: plan.allowedBy.kind,
									allowed_by_id: String(plan.allowedBy.id),
									acted_by: facts.actorId,
								}
							: {}),
					},
					driver: plan.deciderId,
					createdBy: facts.actorId,
				})
				.returning({ id: objects.id })
			if (!record) throw new Error('Action decision record insert returned no row')
			await recordEvent(tx, {
				workspaceId: facts.workspaceId,
				actorId: facts.actorId,
				action: 'created',
				entityType: DECISION_TYPE,
				entityId: record.id,
				data: { source: plan.source, action_kind: facts.kind, action_key: facts.actionKey },
			})
			return { id: record.id, plan }
		})
		if (!result) return null
		await trackDecisionCreated({
			workspaceId: facts.workspaceId,
			actorId: facts.actorId,
			source: result.plan.source,
			deciderType: result.plan.deciderType,
		})
		return result.id
	} catch (err) {
		logger.warn('Decision record not written for an action', {
			workspaceId: facts.workspaceId,
			kind: facts.kind,
			targetId: facts.targetId,
			error: String(err),
		})
		return null
	}
}

/** The key of one status move: the same move seen twice writes once. */
export function statusMoveKey(p: {
	objectId: string
	fromStatus: string
	toStatus: string
	at: Date
}): string {
	return `status:${p.objectId}:${p.fromStatus}>${p.toStatus}:${p.at.getTime()}`
}

/**
 * Called after an object's status changed, by the one write every status change goes through.
 * Covers a bet's moves and a task's move to done or discarded. A change made by tapping a decision
 * card (viaCard) writes nothing here: the card answer already holds the record.
 */
export async function recordStatusMove(
	db: Writer,
	p: {
		workspaceId: string
		actorId: string
		actorType?: string
		sessionId?: string | null
		viaCard?: boolean
		objectId: string
		objectType: string
		fromStatus: string
		toStatus: string
		at: Date
	},
): Promise<string | null> {
	if (p.viaCard) return null
	if (!isRecordedStatusMove({ targetType: p.objectType, toStatus: p.toStatus })) return null
	return await recordActionDecision(db, {
		workspaceId: p.workspaceId,
		actorId: p.actorId,
		actorType: p.actorType,
		sessionId: p.sessionId,
		kind: 'status_move',
		targetType: p.objectType,
		targetId: p.objectId,
		fromStatus: p.fromStatus,
		toStatus: p.toStatus,
		actionKey: statusMoveKey({
			objectId: p.objectId,
			fromStatus: p.fromStatus,
			toStatus: p.toStatus,
			at: p.at,
		}),
	})
}

/** A trigger was switched on or off. Called after the switch is stamped. */
export async function recordTriggerToggle(
	db: Writer,
	p: {
		workspaceId: string
		actorId: string
		actorType?: string
		sessionId?: string | null
		triggerId: string
		to: boolean
		at: Date
	},
): Promise<string | null> {
	return await recordActionDecision(db, {
		workspaceId: p.workspaceId,
		actorId: p.actorId,
		actorType: p.actorType,
		sessionId: p.sessionId,
		kind: 'trigger_toggle',
		targetType: 'trigger',
		targetId: p.triggerId,
		fromStatus: p.to ? 'off' : 'on',
		toStatus: p.to ? 'on' : 'off',
		actionKey: `trigger:${p.triggerId}:${p.to ? 'on' : 'off'}:${p.at.getTime()}`,
	})
}

/** A pull request was merged through the GitHub proxy. Called after GitHub said yes. */
export async function recordMerge(
	db: Writer,
	p: {
		workspaceId: string
		actorId: string
		sessionId?: string | null
		/** owner/repo#number, from the path. */
		pullRequest: string
	},
): Promise<string | null> {
	return await recordActionDecision(db, {
		workspaceId: p.workspaceId,
		actorId: p.actorId,
		actorType: 'agent',
		sessionId: p.sessionId,
		kind: 'merge',
		targetType: 'pull_request',
		targetId: p.pullRequest,
		actionKey: `merge:${p.pullRequest}`,
	})
}

/** owner/repo#number from the upstream path of a merge call, or null when it is not one. */
export function pullRequestFromMergePath(upstreamPath: string): string | null {
	const m = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/merge$/.exec(upstreamPath)
	return m ? `${m[1]}/${m[2]}#${m[3]}` : null
}

/**
 * A proposed record is one written from what was seen, waiting for a person. Confirm makes it
 * decided. Drop makes it discarded and keeps everything that was shown. Either is a no-op on a
 * record that is not proposed, so a second tap changes nothing.
 */
export async function confirmProposedDecision(
	db: Writer,
	p: { workspaceId: string; recordId: string; personId: string },
): Promise<boolean> {
	return await settleProposed(db, { ...p, to: 'decided' })
}

export async function dropProposedDecision(
	db: Writer,
	p: { workspaceId: string; recordId: string; personId: string },
): Promise<boolean> {
	return await settleProposed(db, { ...p, to: 'discarded' })
}

async function settleProposed(
	db: Writer,
	p: { workspaceId: string; recordId: string; personId: string; to: 'decided' | 'discarded' },
): Promise<boolean> {
	const [row] = await db
		.update(objects)
		.set({ status: p.to, updatedAt: new Date() })
		.where(
			and(
				eq(objects.workspaceId, p.workspaceId),
				eq(objects.id, p.recordId),
				eq(objects.type, DECISION_TYPE),
				eq(objects.status, 'proposed'),
			),
		)
		.returning({ id: objects.id })
	if (!row) return false
	await recordEvent(db, {
		workspaceId: p.workspaceId,
		actorId: p.personId,
		action: 'status_changed',
		entityType: DECISION_TYPE,
		entityId: p.recordId,
		data: { changes: { status: { old: 'proposed', new: p.to } } },
	})
	return true
}
