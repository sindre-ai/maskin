import { rungOfAccess } from '@mandat/api'
import type { Database, Transaction } from '@maskin/db'
import { type AgentGrantAccess, integrations } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { capturePosthogEvent } from '../analytics/posthog'
import { recordEvent } from '../events/record-event'
import { levelNotAllowed } from '../integrations/access-level'
import { actorsAreWorkspaceAgents } from '../integrations/agent-access'
import { upsertAgentGrant } from '../integrations/agent-grants'
import { hasDraftRow, isGatedRow } from '../integrations/custom-mcp'
import { isWorkspaceHumanAdminOrOwner } from '../workspace-auth'

/**
 * A rung change made from a card (Make it automatic, Add to the agent). It writes the same grant
 * row the grants route writes, in the transaction the card's answer is written in, so the grant
 * and the answer commit together or not at all. Only a person's own tap reaches it.
 *
 * It never raises beyond what the integration allows: a level the integration cannot take is
 * refused, and the whole answer with it.
 */

export type CardGrantRefusal = 'not_found' | 'forbidden' | 'not_editable' | 'level' | 'outside'

export class CardGrantError extends Error {
	constructor(
		readonly reason: CardGrantRefusal,
		message: string,
	) {
		super(message)
		this.name = 'CardGrantError'
	}
}

export const CARD_GRANT_MESSAGES: Record<CardGrantRefusal, string> = {
	not_found: 'That integration is gone, so nothing was changed.',
	forbidden:
		'Only the person who connected this or a workspace admin can change which agents may use it.',
	not_editable: 'Access can only be changed on an active integration.',
	level: 'This integration cannot take that level, so nothing was changed.',
	outside: 'That agent is not in this workspace, so nothing was changed.',
}

export interface CardGrantChange {
	provider: string
	previous: AgentGrantAccess | null
	access: AgentGrantAccess
}

/**
 * Sets one agent's access to one integration, as the person who tapped. Throws a CardGrantError
 * when it cannot, so the caller's transaction rolls back the answer too.
 */
export async function setGrantFromCard(
	db: Database,
	tx: Transaction,
	input: {
		workspaceId: string
		integrationId: string
		agentId: string
		access: AgentGrantAccess
		personId: string
		/** Where the tap came from, for the record: ask_card or access_card. */
		via: 'ask_card' | 'access_card'
	},
): Promise<CardGrantChange> {
	const [row] = await tx
		.select({
			createdBy: integrations.createdBy,
			providerMode: integrations.providerMode,
			status: integrations.status,
			provider: integrations.provider,
			config: integrations.config,
		})
		.from(integrations)
		.where(
			and(
				eq(integrations.id, input.integrationId),
				eq(integrations.workspaceId, input.workspaceId),
			),
		)
		.for('update')
		.limit(1)
	if (!row) throw new CardGrantError('not_found', CARD_GRANT_MESSAGES.not_found)
	if (
		row.createdBy !== input.personId &&
		!(await isWorkspaceHumanAdminOrOwner(db, input.personId, input.workspaceId))
	) {
		throw new CardGrantError('forbidden', CARD_GRANT_MESSAGES.forbidden)
	}
	if (row.status !== 'active') {
		throw new CardGrantError('not_editable', CARD_GRANT_MESSAGES.not_editable)
	}
	if (
		levelNotAllowed(
			{
				provider: row.provider,
				providerMode: row.providerMode,
				gated: isGatedRow(row.config),
				drafts: hasDraftRow(row.config),
			},
			input.access,
		)
	) {
		throw new CardGrantError('level', CARD_GRANT_MESSAGES.level)
	}
	if (!(await actorsAreWorkspaceAgents(tx, input.workspaceId, [input.agentId]))) {
		throw new CardGrantError('outside', CARD_GRANT_MESSAGES.outside)
	}
	const previous = await upsertAgentGrant(tx, {
		workspaceId: input.workspaceId,
		integrationId: input.integrationId,
		actorId: input.agentId,
		access: input.access,
		createdBy: input.personId,
	})
	await recordEvent(tx, {
		workspaceId: input.workspaceId,
		actorId: input.personId,
		action: 'updated',
		entityType: 'integration',
		entityId: input.integrationId,
		data: {
			change: 'agent_grant',
			via: input.via,
			provider: row.provider,
			agent_id: input.agentId,
			access_before: previous,
			access_after: input.access,
		},
	})
	return { provider: row.provider, previous, access: input.access }
}

/**
 * The one analytics event for a rung change. Send it after the transaction committed, so a change
 * that rolled back is never counted. Ids and rungs only. Nothing is sent when nothing moved.
 */
export function captureGrantChanged(input: {
	workspaceId: string
	personId: string
	agentId: string
	change: CardGrantChange
}): void {
	const { change } = input
	if (change.previous === change.access) return
	void capturePosthogEvent('grant_changed', input.personId, {
		workspace_id: input.workspaceId,
		agent_id: input.agentId,
		capability: `tool:${change.provider}`,
		old_rung: change.previous ? rungOfAccess(change.previous) : null,
		new_rung: rungOfAccess(change.access),
	})
}

/** A rule row that moved a rung because of a card tap (Cancel drops it, Put it back raises it). */
export interface RowRungChange {
	/** The row's agent, or null for a row that covers every agent. */
	agentId: string | null
	/** The row's kind, for example email. */
	capability: string
	oldRung: string
	newRung: string
}

/**
 * The same grant_changed event for a rule row a card moved. Send it after the commit. Ids and
 * rungs only. Nothing is sent when the rung did not move.
 */
export function captureRowRungChanged(input: {
	workspaceId: string
	personId: string
	change: RowRungChange
}): void {
	const { change } = input
	if (change.oldRung === change.newRung) return
	void capturePosthogEvent('grant_changed', input.personId, {
		workspace_id: input.workspaceId,
		agent_id: change.agentId,
		capability: change.capability,
		old_rung: change.oldRung,
		new_rung: change.newRung,
	})
}
