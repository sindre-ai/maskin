import type { Database } from '@maskin/db'
import { actors, messages, relationships, sessions, triggers } from '@maskin/db/schema'
import type { MandateInitiator } from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import { openLinks } from '../relationship-links'

/**
 * What started a run, written by the server from the records of the run and never from anything
 * the agent says. There is no tool parameter, header or argument that sets it.
 *
 *   agent    another agent's handoff or comment mention started the session (spawned_by_session_id)
 *   routine  a scheduled (cron) trigger started it
 *   person   a chat message from a person started it (the conversation's spawned edge points at
 *            that message)
 *   unknown  the records do not say. An event trigger lands here: the session does not keep the
 *            event that fired it, so who caused that event is not known. unknown is its own value
 *            and is never read as a person, so a rule that allows only a person's runs refuses it.
 */

/** What the records of one session say about how it started. */
export interface InitiatorFacts {
	/** sessions.spawned_by_session_id: the session whose call started this one. */
	spawnedBySessionId: string | null
	/** triggers.type of the trigger that started it, null when no trigger did. */
	triggerType: string | null
	/** The type of the actor who wrote the message the conversation's spawned edge points at. */
	spawnMessageActorType: string | null
}

export function classifyInitiator(facts: InitiatorFacts): MandateInitiator {
	if (facts.spawnedBySessionId) return 'agent'
	if (facts.triggerType === 'cron') return 'routine'
	if (facts.spawnMessageActorType === 'human') return 'person'
	if (facts.spawnMessageActorType === 'agent') return 'agent'
	return 'unknown'
}

/** Reads the records of one session. A session that is not found, or has no id, is unknown. */
export async function loadInitiatorFacts(
	db: Database,
	sessionId: string | null | undefined,
): Promise<InitiatorFacts | null> {
	if (!sessionId) return null
	const [session] = await db
		.select({
			id: sessions.id,
			triggerId: sessions.triggerId,
			spawnedBySessionId: sessions.spawnedBySessionId,
			conversationId: sessions.conversationId,
		})
		.from(sessions)
		.where(eq(sessions.id, sessionId))
		.limit(1)
	if (!session) return null

	let triggerType: string | null = null
	if (session.triggerId) {
		const [trigger] = await db
			.select({ type: triggers.type })
			.from(triggers)
			.where(eq(triggers.id, session.triggerId))
			.limit(1)
		triggerType = trigger?.type ?? null
	}

	let spawnMessageActorType: string | null = null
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
				.select({ type: actors.type })
				.from(messages)
				.innerJoin(actors, eq(actors.id, messages.actorId))
				.where(eq(messages.id, messageId))
				.limit(1)
			spawnMessageActorType = author?.type ?? null
		}
	}

	return {
		spawnedBySessionId: session.spawnedBySessionId,
		triggerType,
		spawnMessageActorType,
	}
}

/** The initiator of one session, from the server's own records. No session means unknown. */
export async function resolveInitiator(
	db: Database,
	sessionId: string | null | undefined,
): Promise<MandateInitiator> {
	const facts = await loadInitiatorFacts(db, sessionId)
	return facts ? classifyInitiator(facts) : 'unknown'
}
