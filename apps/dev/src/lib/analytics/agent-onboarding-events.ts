import type { Database, Transaction } from '@maskin/db'
import { messages, objects, relationships } from '@maskin/db/schema'
import { and, asc, eq, sql } from 'drizzle-orm'
import { logger } from '../logger'
import { openLinks } from '../relationship-links'
import { capturePosthogEvent } from './posthog'

export const AGENT_ONBOARDING_DONE_EVENT = 'agent_onboarding_done'

/**
 * True when a first message is only a question: one sentence that ends in a question mark.
 * A message that proposes a task and then asks something is not a bare question.
 */
export function isBareQuestion(text: string): boolean {
	const t = text.trim()
	if (!t.endsWith('?')) return false
	return !/[.!?]\s|\n/.test(`${t.slice(0, -1)} `)
}

/**
 * `agent_onboarding_done` when the parent task of a new agent's startup checklist moves into
 * done: children total, children done, and whether the agent's first message was only a question.
 * Counts and a boolean only, never titles or text. A task that is not such a parent, already
 * done, or not moving to done sends nothing. Best-effort: never throws.
 */
export async function trackAgentOnboardingDone(
	db: Database | Transaction,
	p: {
		workspaceId: string
		actorId: string
		task: { id: string; metadata: unknown }
		fromStatus: string | null
		toStatus: string
	},
): Promise<void> {
	if (p.toStatus !== 'done' || p.fromStatus === 'done') return
	const meta = (p.task.metadata ?? {}) as {
		agent_onboarding_role?: string
		agent_onboarding_agent_id?: string
		agent_onboarding_conversation_id?: string
	}
	if (meta.agent_onboarding_role !== 'parent' || !meta.agent_onboarding_agent_id) return
	try {
		const children = await db
			.select({ status: objects.status })
			.from(relationships)
			.innerJoin(objects, eq(objects.id, relationships.targetId))
			.where(
				and(
					openLinks,
					eq(relationships.sourceId, p.task.id),
					eq(relationships.type, 'breaks_into'),
				),
			)

		let firstMessageIsQuestion = false
		if (meta.agent_onboarding_conversation_id) {
			const [first] = await db
				.select({ content: messages.content })
				.from(messages)
				.where(
					and(
						eq(messages.conversationId, meta.agent_onboarding_conversation_id),
						eq(messages.actorId, meta.agent_onboarding_agent_id),
						eq(messages.kind, 'message'),
						sql`${messages.metadata}->'delivery'->>'kind' IS DISTINCT FROM 'agent_intro'`,
					),
				)
				.orderBy(asc(messages.id))
				.limit(1)
			firstMessageIsQuestion = first ? isBareQuestion(first.content ?? '') : false
		}

		void capturePosthogEvent(AGENT_ONBOARDING_DONE_EVENT, p.actorId, {
			workspace_id: p.workspaceId,
			agent_id: meta.agent_onboarding_agent_id,
			children_total: children.length,
			children_done: children.filter((c) => c.status === 'done').length,
			first_message_is_question: firstMessageIsQuestion,
		})
	} catch (err) {
		logger.warn('Failed to emit agent_onboarding_done', { taskId: p.task.id, error: String(err) })
	}
}
