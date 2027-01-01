import type { Database } from '@maskin/db'
import { actors, workspaceMembers } from '@maskin/db/schema'
import { FOR_YOU_KIND } from '@maskin/shared'
import { and, asc, eq, ne } from 'drizzle-orm'
import { resolveSourceActor } from '../../services/push-schedule-shared'
import { logger } from '../logger'
import { insertNotificationsWithEvents } from '../notifications'

export const AUTO_PAUSE_SOURCE = 'auto_pause'
/** Lower sorts first. A paused agent blocks work, so it sits above the reports. */
export const AUTO_PAUSE_CARD_RANK = 5

/** The words of the card a person reads when an agent paused itself. Pure, so it is tested alone. */
export function autoPauseCard(p: { agentName: string; reason: string }): {
	headline: string
	rationale: string
	chiefOfStaffTitle: string
	chiefOfStaffText: string
} {
	const headline = `Resume ${p.agentName} after it paused itself?`
	const rationale = `${p.agentName} paused itself. ${p.reason} Anything that leaves the company or changes something is held; it can still read and save drafts. Open the agent to see what it sent, then resume it or leave it paused.`
	return {
		headline,
		rationale,
		chiefOfStaffTitle: `${p.agentName} paused itself`,
		chiefOfStaffText: `${p.agentName} paused itself. ${p.reason} A person has the card in For You and decides whether it resumes. Do not resume it yourself.`,
	}
}

/**
 * Tells the people and the Chief of Staff that an agent paused itself: one For You card per human
 * owner (it also pushes to their phone, as every For You card does), and one alert to the Chief of
 * Staff. The paused agent stands as the source of the alert so the row has an owner. Never throws:
 * a failed notice must not undo the pause, which is the safe state.
 */
export async function notifyAutoPause(
	db: Database,
	p: { workspaceId: string; agentId: string; reason: string },
): Promise<void> {
	try {
		const [agent] = await db
			.select({ name: actors.name })
			.from(actors)
			.where(eq(actors.id, p.agentId))
			.limit(1)
		const card = autoPauseCard({ agentName: agent?.name ?? 'An agent', reason: p.reason })

		const owners = await db
			.select({ id: actors.id })
			.from(workspaceMembers)
			.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
			.where(
				and(
					eq(workspaceMembers.workspaceId, p.workspaceId),
					eq(workspaceMembers.role, 'owner'),
					eq(actors.type, 'human'),
				),
			)
			.orderBy(asc(actors.id))

		const [chief] = await db
			.select({ id: actors.id })
			.from(workspaceMembers)
			.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
			.where(
				and(
					eq(workspaceMembers.workspaceId, p.workspaceId),
					eq(actors.name, 'Chief of Staff'),
					ne(actors.id, p.agentId),
				),
			)
			.limit(1)

		await db.transaction(async (tx) => {
			for (const owner of owners) {
				const sourceActorId = await resolveSourceActor(db, p.workspaceId, owner.id)
				if (!sourceActorId) continue
				await insertNotificationsWithEvents(tx, {
					workspaceId: p.workspaceId,
					actorId: sourceActorId,
					rows: [
						{
							workspaceId: p.workspaceId,
							type: 'needs_input',
							title: card.headline,
							content: card.rationale,
							sourceActorId,
							targetActorId: owner.id,
							status: 'pending',
							metadata: {
								kind: FOR_YOU_KIND,
								rank: AUTO_PAUSE_CARD_RANK,
								headline: card.headline,
								rationale: card.rationale,
								source: AUTO_PAUSE_SOURCE,
								agent_id: p.agentId,
								push_category: 'needs_you',
							},
						},
					],
				})
			}
			if (chief) {
				await insertNotificationsWithEvents(tx, {
					workspaceId: p.workspaceId,
					actorId: p.agentId,
					rows: [
						{
							workspaceId: p.workspaceId,
							type: 'alert',
							title: card.chiefOfStaffTitle,
							content: card.chiefOfStaffText,
							sourceActorId: p.agentId,
							targetActorId: chief.id,
							status: 'pending',
							metadata: { source: AUTO_PAUSE_SOURCE, agent_id: p.agentId },
						},
					],
				})
			}
		})
	} catch (err) {
		logger.warn('Could not tell anyone that an agent paused itself', {
			workspaceId: p.workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
	}
}
