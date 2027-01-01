/**
 * ask-escalation.ts — what happens when an ask to a person runs out with no answer (bet "Agents
 * drive goals between messages", task "Give every ask to a person an expiry"). No model call.
 *
 * routes/events.ts gives every agent card a deadline, and a default on silence when the card could
 * not send, spend, delete or move a status. A card with a default is carried out by
 * DecisionDefaultWake. This service handles the rest: a card that ran out with no default.
 * It escalates once, and wakes the agent that asked.
 *
 * Every 5 minutes, on every server instance, for each workspace with the `ask-expiry` flag, a card:
 *   - posted by an agent, whose deadline passed within the last 7 days;
 *   - with no default on silence that DecisionDefaultWake would carry out;
 *   - that no person has commented after, and that was not withdrawn or replaced;
 *   - on an object that is still open, from an agent a person has not paused.
 *
 * Once only. Inserting the card's row in for_you_withdrawals is the claim (the key is the card), the
 * same claim DecisionDefaultWake and DriverWaker use, so one instance wins and a later tick finds it
 * taken. DriverWaker leaves these cards to this service when the flag is on, so the driver is woken
 * once. The escalation is a comment on the object that mentions the Chief of Staff (or, when the
 * asker is the Chief of Staff, the workspace's oldest person who was not asked) and the object's
 * driver, which wakes an agent through the normal mention path. The asking agent is woken through
 * startSession(), so the cap, the back-off and the daily budget in self-start-limits.ts apply.
 */
import type { Database } from '@maskin/db'
import { events, actors, forYouWithdrawals, objects, workspaceMembers } from '@maskin/db/schema'
import {
	type CommentDecision,
	TERMINAL_STATUSES_BY_TYPE,
	findDefaultOnSilenceOption,
	parseCommentDecision,
} from '@maskin/shared'
import { and, asc, desc, eq, gt, gte, inArray, sql } from 'drizzle-orm'
import { isActorHumanPaused } from '../lib/agent-pause'
import { trackAskEscalated } from '../lib/analytics/card-events'
import { findChiefOfStaffId } from '../lib/chief-of-staff'
import { postComment } from '../lib/comments'
import { FLAGS, getFeatureFlagConfig, isFlagEnabledForWorkspace } from '../lib/feature-flags'
import { logger } from '../lib/logger'
import { SessionNotAdmittedError } from './self-start-limits'
import { startSession } from './session-lifecycle'

export const ESCALATION_SCAN_INTERVAL_MS = 5 * 60_000
/** A card whose deadline passed longer ago than this is not escalated. */
export const ESCALATION_MAX_LATE_MS = 7 * 24 * 60 * 60_000
/** A card older than this is not looked at. */
const CARD_MAX_AGE_MS = 21 * 24 * 60 * 60_000
const CARDS_PER_TICK = 200
const CLAIM_REASON = 'Deadline passed with no answer, escalated once and the asking agent woken'

/** What the asking agent is told. */
export function buildEscalationPrompt(input: {
	object: { id: string; type: string; title: string | null; status: string }
	decision: Pick<CommentDecision, 'title' | 'expires_at'>
	escalatedToName: string | null
}): string {
	return [
		'A decision card you posted ran out with no answer and no default. No person asked for this run.',
		'',
		`Object: ${input.object.title ?? '(untitled)'} (${input.object.type}, ${input.object.status})`,
		`Object ID: ${input.object.id}`,
		`Card: ${input.decision.title}`,
		`Deadline: ${input.decision.expires_at}`,
		input.escalatedToName
			? `It was escalated once to ${input.escalatedToName}. Do not ask again yourself.`
			: 'There was nobody to escalate it to.',
		'',
		'Carry on without the answer where you safely can, with a step you can undo, and comment on the object in a line or two saying what you did. If the work cannot move without a person, say what is blocked and who holds it now, and set the next step so the job is not left waiting.',
	].join('\n')
}

export interface AskEscalationOptions {
	intervalMs?: number
	maxLateMs?: number
	now?: () => Date
}

export class AskEscalation {
	private timer: NodeJS.Timeout | null = null
	private running = false
	private now: () => Date
	private intervalMs: number
	private maxLateMs: number

	constructor(
		private db: Database,
		opts: AskEscalationOptions = {},
	) {
		this.intervalMs = opts.intervalMs ?? ESCALATION_SCAN_INTERVAL_MS
		this.maxLateMs = opts.maxLateMs ?? ESCALATION_MAX_LATE_MS
		this.now = opts.now ?? (() => new Date())
	}

	start(): void {
		if (this.timer) return
		this.timer = setInterval(() => {
			this.tick().catch((err) => logger.error('Ask escalation failed', { error: String(err) }))
		}, this.intervalMs)
		this.timer.unref?.()
		logger.info('Ask escalation started')
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer)
		this.timer = null
	}

	/** Workspaces whose flag list names ask-expiry. The list comes from the environment. */
	private flaggedWorkspaceIds(): string[] {
		const suffix = `:${FLAGS.ASK_EXPIRY}`
		const ids: string[] = []
		for (const entry of getFeatureFlagConfig().workspaceFeatures) {
			if (entry.endsWith(suffix)) ids.push(entry.slice(0, -suffix.length))
		}
		return ids
	}

	/** One pass. A pass that is still running is not started twice. */
	async tick(): Promise<void> {
		if (this.running) return
		this.running = true
		try {
			const workspaceIds = this.flaggedWorkspaceIds()
			if (workspaceIds.length === 0) return
			const now = this.now()
			const rows = await this.db
				.select({
					id: events.id,
					workspaceId: events.workspaceId,
					actorId: events.actorId,
					entityId: events.entityId,
					createdAt: events.createdAt,
					data: events.data,
				})
				.from(events)
				.where(
					and(
						inArray(events.workspaceId, workspaceIds),
						eq(events.action, 'commented'),
						eq(events.entityType, 'object'),
						gte(events.createdAt, new Date(now.getTime() - CARD_MAX_AGE_MS)),
						sql`${events.data}->'decision'->>'expires_at' IS NOT NULL`,
						// Only a value that is a date is cast, so one bad row cannot fail the whole pass.
						sql`CASE WHEN ${events.data}->'decision'->>'expires_at' ~ '^\\d{4}-\\d{2}-\\d{2}T' THEN (${events.data}->'decision'->>'expires_at')::timestamptz END < ${now.toISOString()}::timestamptz`,
					),
				)
				.orderBy(desc(events.id))
				.limit(CARDS_PER_TICK)
			for (const row of rows) {
				await this.handle({ ...row, id: Number(row.id) }, now).catch((err) =>
					logger.error('Ask escalation failed for a card', {
						card_id: Number(row.id),
						error: String(err),
					}),
				)
			}
		} finally {
			this.running = false
		}
	}

	private async handle(
		card: {
			id: number
			workspaceId: string
			actorId: string
			entityId: string
			createdAt: Date | null
			data: unknown
		},
		now: Date,
	): Promise<void> {
		if (!isFlagEnabledForWorkspace(card.workspaceId, FLAGS.ASK_EXPIRY)) return
		const data = card.data as { decision?: unknown; parentEventId?: unknown } | null
		const decision = parseCommentDecision(data?.decision)
		if (!decision?.expires_at) return
		const deadline = new Date(decision.expires_at).getTime()
		if (deadline > now.getTime() || deadline <= now.getTime() - this.maxLateMs) return
		// A card with a default is carried out by DecisionDefaultWake, which names the default.
		if (findDefaultOnSilenceOption(decision)) return

		const [asker] = await this.db
			.select({ id: actors.id })
			.from(actors)
			.where(and(eq(actors.id, card.actorId), eq(actors.type, 'agent')))
			.limit(1)
		if (!asker) return
		const [object] = await this.db
			.select({
				id: objects.id,
				type: objects.type,
				title: objects.title,
				status: objects.status,
				driver: objects.driver,
			})
			.from(objects)
			.where(and(eq(objects.id, card.entityId), eq(objects.workspaceId, card.workspaceId)))
			.limit(1)
		if (!object || (TERMINAL_STATUSES_BY_TYPE[object.type] ?? []).includes(object.status)) return
		if (await this.isAnswered(card)) return
		if (await isActorHumanPaused(this.db, card.actorId)) return

		const [claim] = await this.db
			.insert(forYouWithdrawals)
			.values({
				sourceCommentId: card.id,
				workspaceId: card.workspaceId,
				withdrawnBy: card.actorId,
				reason: CLAIM_REASON,
			})
			.onConflictDoNothing()
			.returning({ id: forYouWithdrawals.sourceCommentId })
		// Handled or withdrawn already (by the agent, a newer card, or an earlier tick or instance).
		if (!claim) return

		const mentioned = new Set(
			Array.isArray((card.data as { mentions?: unknown } | null)?.mentions)
				? ((card.data as { mentions: unknown[] }).mentions.filter(
						(id) => typeof id === 'string',
					) as string[])
				: [],
		)
		let target: { id: string; name: string; kind: 'agent' | 'human' } | null
		let driverId: string | null
		try {
			target = await this.findTarget(card.workspaceId, card.actorId, mentioned)
			driverId = await this.agentDriver(object.driver, card.actorId, target?.id)
			const parent = Number(data?.parentEventId)
			const root = Number.isFinite(parent) && parent > 0 ? parent : card.id
			await postComment(this.db, {
				workspaceId: card.workspaceId,
				actorId: card.actorId,
				entityId: object.id,
				parentEventId: root,
				content: target
					? `Nobody answered "${decision.title}" by its deadline. Escalated once to ${target.name}. The agent that asked has been woken to carry on.`
					: `Nobody answered "${decision.title}" by its deadline, and there is nobody to escalate to. The agent that asked has been woken to carry on.`,
				mentions: [...(target ? [target.id] : []), ...(driverId ? [driverId] : [])],
				attention: 4,
			})
		} catch (err) {
			// Nothing was posted: release the claim so the next tick tries this card again.
			await this.db.delete(forYouWithdrawals).where(eq(forYouWithdrawals.sourceCommentId, card.id))
			throw err
		}
		// The escalation is out, so the claim stays whatever happens next: nobody is told twice.
		const woke = await this.wakeAsker({
			card,
			object,
			decision,
			targetName: target?.name ?? null,
		})
		await trackAskEscalated({
			workspaceId: card.workspaceId,
			agentId: card.actorId,
			cardId: card.id,
			escalatedToKind: target?.kind ?? 'none',
			waitedMinutes: Math.max(
				0,
				Math.round((deadline - (card.createdAt ?? new Date(deadline)).getTime()) / 60_000),
			),
			driverWoken: woke || !!driverId,
		})
	}

	/** Wakes the asking agent. A refused wake (cap, back-off, daily budget) is logged, not retried. */
	private async wakeAsker(input: {
		card: { id: number; workspaceId: string; actorId: string }
		object: { id: string; type: string; title: string | null; status: string }
		decision: CommentDecision
		targetName: string | null
	}): Promise<boolean> {
		try {
			await startSession({
				workspaceId: input.card.workspaceId,
				actorId: input.card.actorId,
				callerKind: 'internal',
				actionPrompt: buildEscalationPrompt({
					object: input.object,
					decision: input.decision,
					escalatedToName: input.targetName,
				}),
				config: { start_reason: 'driver_wake', ask_escalation: { card_id: input.card.id } },
				createdBy: input.card.actorId,
				initiatedFromObjectId: input.object.id,
			})
			return true
		} catch (err) {
			if (err instanceof SessionNotAdmittedError) {
				logger.warn('Ask escalation: the asking agent was not admitted', {
					card_id: input.card.id,
					agent_id: input.card.actorId,
				})
				return false
			}
			logger.error('Ask escalation: the asking agent could not be woken', {
				card_id: input.card.id,
				error: String(err),
			})
			return false
		}
	}

	/** The Chief of Staff, or when it asked itself (or is missing) the oldest person not asked. */
	private async findTarget(
		workspaceId: string,
		askerId: string,
		alreadyAsked: Set<string>,
	): Promise<{ id: string; name: string; kind: 'agent' | 'human' } | null> {
		const chiefId = await findChiefOfStaffId(this.db, workspaceId)
		if (chiefId && chiefId !== askerId) {
			const [chief] = await this.db
				.select({ id: actors.id, name: actors.name })
				.from(actors)
				.where(eq(actors.id, chiefId))
				.limit(1)
			if (chief) return { id: chief.id, name: chief.name, kind: 'agent' }
		}
		const people = await this.db
			.select({ id: actors.id, name: actors.name })
			.from(workspaceMembers)
			.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
			.where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(actors.type, 'human')))
			.orderBy(asc(workspaceMembers.joinedAt))
		const second = people.find((person) => !alreadyAsked.has(person.id))
		return second ? { ...second, kind: 'human' } : null
	}

	/** The object's driver when it is an agent other than the asker and the escalation target. */
	private async agentDriver(
		driver: string | null,
		askerId: string,
		targetId: string | undefined,
	): Promise<string | null> {
		if (!driver || driver === askerId || driver === targetId) return null
		const [row] = await this.db
			.select({ id: actors.id })
			.from(actors)
			.where(and(eq(actors.id, driver), eq(actors.type, 'agent')))
			.limit(1)
		return row?.id ?? null
	}

	/** Any person commented on the object after the card. An option tap is such a comment. */
	private async isAnswered(card: {
		id: number
		workspaceId: string
		entityId: string
	}): Promise<boolean> {
		const [reply] = await this.db
			.select({ id: events.id })
			.from(events)
			.innerJoin(actors, eq(actors.id, events.actorId))
			.where(
				and(
					eq(events.workspaceId, card.workspaceId),
					eq(events.entityId, card.entityId),
					eq(events.action, 'commented'),
					gt(events.id, card.id),
					eq(actors.type, 'human'),
				),
			)
			.limit(1)
		return !!reply
	}
}
