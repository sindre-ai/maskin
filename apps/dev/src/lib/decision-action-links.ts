/**
 * decision-action-links.ts: points an action back to the decision that allowed it (bet "Protokol
 * decision record", task "Link actions back to their decision").
 *
 * What counts as a decision is what decision-record.ts already records: a person answering a
 * decision card (an ask with options). What counts as an action here is what that answer set off
 * on its own, in the same reply:
 *   - the send of a draft, when the answer was the yes to it (the draft's current text is approved);
 *   - the status change a tapped option made.
 * Not every action: an agent's own work after the answer links itself with the existing informs
 * link, and a decision with no record (an exception card, an agent's reply) links nothing.
 *
 * The link is the existing informs link, from the decision record to the action, so it shows on
 * both objects. Writing it twice changes nothing.
 */
import type { Database } from '@maskin/db'
import { events, objects, relationships } from '@maskin/db/schema'
import { DECISION_TYPE } from '@maskin/ext-decisions/shared'
import { parseCommentDecision } from '@maskin/shared'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { capturePosthogEvent } from './analytics/posthog'
import { logger } from './logger'
import { findCurrentApproval } from './object-delivery'
import { buildApprovalPreview } from './object-preview'
import { openLinkConflictTarget } from './relationship-links'
import { draftIdsForReply } from './reply-approvals'

export type ActionLinkKind = 'send' | 'status_change'

/** The drafts a reply said yes to whose current text now holds a person's approval. */
async function approvedDraftIds(
	db: Database,
	params: { workspaceId: string; cardEventId: number; entityId: string; content: string },
): Promise<string[]> {
	const [card] = await db
		.select({ data: events.data })
		.from(events)
		.where(
			and(
				eq(events.id, params.cardEventId),
				eq(events.workspaceId, params.workspaceId),
				eq(events.entityId, params.entityId),
				eq(events.action, 'commented'),
			),
		)
		.limit(1)
	const decision = parseCommentDecision((card?.data as { decision?: unknown } | null)?.decision)
	if (!decision) return []
	const ids = draftIdsForReply(decision, params.content.trim())
	if (ids.length === 0) return []

	const rows = await db
		.select()
		.from(objects)
		.where(and(eq(objects.workspaceId, params.workspaceId), inArray(objects.id, ids)))
	const approved: string[] = []
	for (const row of rows) {
		const preview = await buildApprovalPreview(db, row)
		if (!preview || preview.missing.length > 0) continue
		if (await findCurrentApproval(db, params.workspaceId, row.id, preview.content_hash)) {
			approved.push(row.id)
		}
	}
	return approved
}

/**
 * Called after a person's reply to a card has committed. Links the decision record of that card to
 * the sends and the status change the reply set off. Never throws: the answer already stands.
 * Returns the ids of the actions that got a new link.
 */
export async function linkDecisionToActions(
	db: Database,
	params: {
		workspaceId: string
		actorId: string
		entityId: string
		/** The card the person answered, as the reply named it. */
		cardEventId: number | undefined
		content: string
		/** The object whose status the tapped option changed, when the change was made. */
		statusChangedObjectId?: string
	},
): Promise<string[]> {
	if (params.cardEventId === undefined) return []
	const cardEventId = params.cardEventId
	try {
		const actions: Array<{ id: string; kind: ActionLinkKind }> = []
		for (const id of await approvedDraftIds(db, { ...params, cardEventId })) {
			actions.push({ id, kind: 'send' })
		}
		if (params.statusChangedObjectId) {
			actions.push({ id: params.statusChangedObjectId, kind: 'status_change' })
		}
		if (actions.length === 0) return []

		const [record] = await db
			.select({ id: objects.id })
			.from(objects)
			.where(
				and(
					eq(objects.workspaceId, params.workspaceId),
					eq(objects.type, DECISION_TYPE),
					sql`${objects.metadata}->>'card_id' = ${String(cardEventId)}`,
				),
			)
			.limit(1)
		if (!record) return []

		const linked: string[] = []
		for (const action of actions) {
			if (action.id === record.id) continue
			const [target] = await db
				.select({ type: objects.type })
				.from(objects)
				.where(and(eq(objects.workspaceId, params.workspaceId), eq(objects.id, action.id)))
				.limit(1)
			if (!target) continue
			const [inserted] = await db
				.insert(relationships)
				.values({
					sourceType: 'object',
					sourceId: record.id,
					targetType: 'object',
					targetId: action.id,
					type: 'informs',
					createdBy: params.actorId,
				})
				.onConflictDoNothing(openLinkConflictTarget)
				.returning({ id: relationships.id })
			if (!inserted) continue
			linked.push(action.id)
			await trackDecisionActionLinked({
				workspaceId: params.workspaceId,
				actorId: params.actorId,
				decisionId: record.id,
				actionId: action.id,
				actionType: target.type,
				kind: action.kind,
			})
		}
		return linked
	} catch (err) {
		logger.warn('Decision not linked to its actions', {
			workspaceId: params.workspaceId,
			cardEventId,
			error: String(err),
		})
		return []
	}
}

/**
 * An action was linked to its decision. Ids and categories only: never the decision text, the
 * option, the draft or any title or name.
 */
export async function trackDecisionActionLinked(p: {
	workspaceId: string
	actorId: string
	decisionId: string
	actionId: string
	actionType: string
	kind: ActionLinkKind
}): Promise<void> {
	try {
		await capturePosthogEvent('decision_action_linked', p.actorId, {
			workspace_id: p.workspaceId,
			decision_id: p.decisionId,
			action_id: p.actionId,
			action_type: p.actionType,
			link_kind: p.kind,
		})
	} catch (err) {
		logger.warn('Failed to emit decision_action_linked', { error: String(err) })
	}
}
