/**
 * next-step-sweep.ts — plain-code backstop for lost wake-ups (bet "Agents take the lead", rule 4,
 * task "Sweep for overdue next steps, wake drivers"). No model call.
 *
 * Every 5 minutes, on every server instance, for every workspace:
 *   - overdue: an open next step more than 5 minutes past due;
 *   - no step: a covered object (see NEXT_STEP_COVERED_OBJECTS) driven by an agent with no open or
 *     blocked step, not updated for 2 hours;
 *   - task due: a task owned by an agent that is still in backlog with a due date (metadata.due_at)
 *     within the next 24 hours. An agent's own change wakes nobody, so a task an agent made for
 *     itself would otherwise never start (reason task_ready).
 *   - behind pace: an open target under the pace line to its deadline (lib/behind-pace.ts). The
 *     driver of the active bet it measures is woken on the bet, any other target's driver on the
 *     target, with the gap named, at most once a day per object.
 * Skipped without a trace: a driver a person paused, an object that already has a run on it or had
 * one in the last hour (from any mechanism), and an object where the driver has a live decision
 * card (a person is being waited on, which is not stuck).
 *
 * Stop double action. Inserting the claim row (next_step_sweep_claims) is the claim: one decision
 * per object, reason and hour across all instances. The wake goes through startSession(), so the
 * cap, the back-off (after 2 quiet wakes the wait doubles, after 3 a person is asked) and the daily
 * budget in self-start-limits.ts apply (start_reason `sweep`).
 *
 * First-run flood guard. The day this goes live every driven object in the list has no step. So a
 * workspace is RECORD-ONLY until the sweep has been recording there for 3 days: it writes the
 * claim row and the driver_woken analytics event (outcome recorded_only) and starts nothing. A
 * workspace with no claim row yet is record-only too. A woken tick starts at most 3 runs per agent.
 *
 * Wake per queue, never per contact. A queued object (a contact, or a member of a running flow that
 * is not a bet, loop or event) is not woken alone: everything one agent has due in a tick goes into
 * one run, with at most MAX_OBJECTS_PER_QUEUE_RUN objects in its prompt. It counts as one run
 * against the agent's cap per tick. Each object still gets its own claim row.
 *
 * One `driver_woken` event per decision, source `sweep`. The outcome of a run it started is sent
 * by DriverWaker.onSessionEnded().
 */
import type { Database } from '@maskin/db'
import {
	events,
	actors,
	nextStepSweepClaims,
	nextSteps,
	objects,
	sessions,
	workspaces,
} from '@maskin/db/schema'
import { and, eq, gte, inArray, isNull, min, notInArray, or, sql } from 'drizzle-orm'
import { isActorHumanPaused } from '../lib/agent-pause'
import { type DriverWakeReason, trackDriverWoken } from '../lib/analytics/driver-woken-events'
import { findBehindPaceItems } from '../lib/behind-pace'
import { DECISION_CARD_MAX_AGE_MS, isDecisionCardLive } from '../lib/decision-card-live'
import { PlanCapExceededError } from '../lib/llm-routing'
import { logger } from '../lib/logger'
import {
	type ObjectNeedingNextStep,
	findObjectsNeedingNextStep,
	getLiveNextStep,
} from '../lib/next-steps'
import { DRIVER_WOKEN_ACTION, buildQueueWakePrompt, buildWakePrompt } from './driver-wake'
import { dueAtOf } from './push-policy'
import { SessionNotAdmittedError } from './self-start-limits'
import { TERMINAL_STATUSES, startSession } from './session-lifecycle'

export const SWEEP_INTERVAL_MS = 5 * 60_000
/** An object with no step is only picked up when it has not been touched for this long. */
export const NO_STEP_QUIET_MS = 2 * 60 * 60_000
/** ASSUMED, no source: record only for this long before a workspace may start runs. */
export const RECORD_ONLY_MS = 3 * 24 * 60 * 60_000
/** ASSUMED, no source: objects one queued run is told about. The rest wait for the next sweep. */
export const MAX_OBJECTS_PER_QUEUE_RUN = 25
/** ASSUMED, no source: runs one agent may be woken for in one tick. */
export const MAX_WAKES_PER_AGENT_PER_TICK = 3
const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS
/**
 * How long the sweep leaves a workspace alone after a start was refused because its plan is used
 * up or its trial has not started. Nothing a run could do changes that, so retrying every tick
 * only adds refused starts, error lines and queries. A server restart clears it.
 */
export const PLAN_CAP_BACKOFF_MS = HOUR_MS
/** Objects looked at per workspace per tick. The rest wait for the next tick. */
const CANDIDATES_PER_WORKSPACE = 500

export type SweepMode = 'record' | 'wake'
export type SweepReason = Extract<
	DriverWakeReason,
	'step_overdue' | 'no_next_step' | 'task_ready' | 'behind_pace'
>
/** A backlog task is ready this long before its due date. */
export const TASK_DUE_LEAD_MS = DAY_MS

/** What the sweep looks at: an object needing a next step, or a backlog task that is due soon. */
export type SweepItem = Omit<ObjectNeedingNextStep, 'reason'> & {
	reason: ObjectNeedingNextStep['reason'] | 'task_due' | 'behind_pace'
	/** Behind pace only: one line per target under the pace line, for the wake prompt. */
	gaps?: string[]
}

// ── Pure decisions ─────────────────────────────────────────────────────────

/**
 * What the sweep does in a workspace. `firstRecordedAt` is the oldest claim row there: a workspace
 * the sweep has never recorded in (no row) only records, and starts no run until it has been
 * recording for 3 days, so the first pass over a workspace cannot flood the agents.
 */
export function sweepMode(input: { firstRecordedAt: Date | null; now: Date }): SweepMode {
	if (!input.firstRecordedAt) return 'record'
	return input.now.getTime() - input.firstRecordedAt.getTime() >= RECORD_ONLY_MS ? 'wake' : 'record'
}

export function reasonFor(found: Pick<SweepItem, 'reason'>): SweepReason {
	if (found.reason === 'task_due') return 'task_ready'
	if (found.reason === 'behind_pace') return 'behind_pace'
	return found.reason === 'overdue' ? 'step_overdue' : 'no_next_step'
}

/** A backlog task whose due date falls within the next 24 hours (or has passed) counts as ready. */
export function isTaskDueSoon(dueAt: Date | null, now: Date): boolean {
	return dueAt !== null && dueAt.getTime() - now.getTime() <= TASK_DUE_LEAD_MS
}

/**
 * Start of the time bucket a claim belongs to: the hour when waking, the day when recording. Behind
 * pace is the day either way, so the same object is woken for it once a day.
 */
export function bucketStart(now: Date, mode: 'record' | 'wake', reason?: SweepReason): Date {
	const size = mode === 'wake' && reason !== 'behind_pace' ? HOUR_MS : DAY_MS
	return new Date(Math.floor(now.getTime() / size) * size)
}

// ── Reads ──────────────────────────────────────────────────────────────────

/**
 * Tasks owned by an agent that are still in backlog and due within 24 hours. The due date is free
 * text in metadata.due_at, so the query only narrows by the date part (a day either side, so a
 * time zone offset cannot hide a task) and the exact test is made here on the parsed date.
 */
export async function findBacklogTasksDueSoon(
	db: Database,
	opts: { workspaceId: string; now: Date; limit?: number },
): Promise<SweepItem[]> {
	const horizon = new Date(opts.now.getTime() + TASK_DUE_LEAD_MS + DAY_MS)
		.toISOString()
		.slice(0, 10)
	const rows = await db
		.select({
			objectId: objects.id,
			workspaceId: objects.workspaceId,
			status: objects.status,
			driverId: actors.id,
			metadata: objects.metadata,
		})
		.from(objects)
		.innerJoin(actors, and(eq(actors.id, objects.driver), eq(actors.type, 'agent')))
		.where(
			and(
				eq(objects.workspaceId, opts.workspaceId),
				eq(objects.type, 'task'),
				eq(objects.status, 'backlog'),
				sql`${objects.metadata}->>'due_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'`,
				sql`left(${objects.metadata}->>'due_at', 10) <= ${horizon}`,
			),
		)
		.limit(opts.limit ?? CANDIDATES_PER_WORKSPACE)
	const items: SweepItem[] = []
	for (const row of rows) {
		const dueAt = dueAtOf((row.metadata ?? {}) as Record<string, unknown>)
		if (!isTaskDueSoon(dueAt, opts.now)) continue
		items.push({
			objectId: row.objectId,
			workspaceId: row.workspaceId,
			type: 'task',
			status: row.status,
			driverId: row.driverId,
			reason: 'task_due',
			queued: false,
			nextStepId: null,
			dueAt,
		})
	}
	return items
}

/**
 * Of `objectIds`, those with a run on them now, or one that started in the last hour: by any
 * agent or person, from any mechanism. The sweep leaves these alone. Two readings: sessions
 * started from the object, and the object's own active_session_id (the lease) when it points at a
 * session still running. A lease whose session has ended is stale and does not count.
 */
export async function findBusyObjectIds(
	db: Database,
	objectIds: string[],
	now: Date,
): Promise<Set<string>> {
	if (objectIds.length === 0) return new Set()
	const rows = await db
		.selectDistinct({ id: sessions.initiatedFromObjectId })
		.from(sessions)
		.where(
			and(
				inArray(sessions.initiatedFromObjectId, objectIds),
				or(
					and(isNull(sessions.completedAt), notInArray(sessions.status, [...TERMINAL_STATUSES])),
					gte(sessions.createdAt, new Date(now.getTime() - HOUR_MS)),
				),
			),
		)
	const busy = new Set(rows.flatMap((r) => (r.id ? [r.id] : [])))
	const leased = await db
		.select({ id: objects.id })
		.from(objects)
		.innerJoin(sessions, eq(sessions.id, objects.activeSessionId))
		.where(
			and(
				inArray(objects.id, objectIds),
				isNull(sessions.completedAt),
				notInArray(sessions.status, [...TERMINAL_STATUSES]),
			),
		)
	for (const r of leased) busy.add(r.id)
	return busy
}

/**
 * Of `candidates`, those where the driver's own decision card is live: it has no expiry or has not
 * expired, was not withdrawn, and nobody but the driver has commented since. A person is then being
 * waited on. The same reading as the escalation scan in ask-escalation.ts.
 */
export async function findObjectsWithLiveDecisionCard(
	db: Database,
	candidates: { objectId: string; driverId: string }[],
	now: Date,
): Promise<Set<string>> {
	if (candidates.length === 0) return new Set()
	const driverByObject = new Map(candidates.map((c) => [c.objectId, c.driverId]))
	const cards = await db
		.select({
			id: events.id,
			actorId: events.actorId,
			entityId: events.entityId,
			data: events.data,
			createdAt: events.createdAt,
		})
		.from(events)
		.where(
			and(
				eq(events.action, 'commented'),
				eq(events.entityType, 'object'),
				inArray(events.entityId, [...driverByObject.keys()]),
				gte(events.createdAt, new Date(now.getTime() - DECISION_CARD_MAX_AGE_MS)),
				sql`${events.data}->'decision' IS NOT NULL`,
			),
		)
	const covered = new Set<string>()
	for (const card of cards) {
		if (covered.has(card.entityId) || card.actorId !== driverByObject.get(card.entityId)) continue
		if (await isDecisionCardLive(db, card, now)) covered.add(card.entityId)
	}
	return covered
}

// ── Service ────────────────────────────────────────────────────────────────

export interface NextStepSweepOptions {
	intervalMs?: number
	now?: () => Date
	/** Looked at every tick, flagged workspace or not: runs that ended with the decision to continue still unmade. */
	continuation?: { catchUp(now: Date): Promise<void> }
}

export class NextStepSweep {
	private timer: NodeJS.Timeout | null = null
	private running = false
	private now: () => Date
	private intervalMs: number
	private continuation: NextStepSweepOptions['continuation'] | null
	/** Workspaces whose plan refused a start, and until when the sweep skips them. */
	private planCapUntil = new Map<string, number>()

	constructor(
		private db: Database,
		opts: NextStepSweepOptions = {},
	) {
		this.intervalMs = opts.intervalMs ?? SWEEP_INTERVAL_MS
		this.now = opts.now ?? (() => new Date())
		this.continuation = opts.continuation ?? null
	}

	start(): void {
		if (this.timer) return
		this.timer = setInterval(() => {
			this.tick().catch((err) => logger.error('Next step sweep failed', { error: String(err) }))
		}, this.intervalMs)
		this.timer.unref?.()
		logger.info('Next step sweep started')
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer)
		this.timer = null
	}

	/** One pass over every workspace. A pass that is still running is not started twice. */
	async tick(): Promise<void> {
		if (this.running) return
		this.running = true
		try {
			await this.continuation
				?.catchUp(this.now())
				.catch((err) =>
					logger.error('Session continuation catch-up failed', { error: String(err) }),
				)
			const all = await this.db.select({ id: workspaces.id }).from(workspaces)
			for (const { id: workspaceId } of all) {
				await this.sweepWorkspace(workspaceId).catch((err) =>
					logger.error('Next step sweep failed for a workspace', {
						workspace_id: workspaceId,
						error: String(err),
					}),
				)
			}
		} finally {
			this.running = false
		}
	}

	async sweepWorkspace(workspaceId: string): Promise<void> {
		const now = this.now()
		if (this.isPlanCapped(workspaceId, now)) return
		const [first] = await this.db
			.select({ at: min(nextStepSweepClaims.createdAt) })
			.from(nextStepSweepClaims)
			.where(eq(nextStepSweepClaims.workspaceId, workspaceId))
		const mode = sweepMode({ firstRecordedAt: first?.at ?? null, now })

		const needingStep = await findObjectsNeedingNextStep(this.db, {
			workspaceId,
			now,
			notUpdatedSince: new Date(now.getTime() - NO_STEP_QUIET_MS),
			limit: CANDIDATES_PER_WORKSPACE,
		})
		const dueTasks = await findBacklogTasksDueSoon(this.db, { workspaceId, now })
		const behindPace = (await findBehindPaceItems(this.db, { workspaceId, now })).map(
			(b): SweepItem => ({
				...b,
				reason: 'behind_pace',
				queued: false,
				nextStepId: null,
				dueAt: null,
			}),
		)
		const found: SweepItem[] = [...needingStep, ...dueTasks, ...behindPace]
		if (found.length === 0) return

		const ids = found.map((f) => f.objectId)
		const [busy, covered] = await Promise.all([
			findBusyObjectIds(this.db, ids, now),
			findObjectsWithLiveDecisionCard(this.db, found, now),
		])
		const wokenPerAgent = new Map<string, number>()
		const paused = new Map<string, boolean>()
		const queues = new Map<string, SweepItem[]>()

		for (const item of found) {
			if (busy.has(item.objectId) || covered.has(item.objectId)) continue
			if (!paused.has(item.driverId)) {
				paused.set(item.driverId, await isActorHumanPaused(this.db, item.driverId))
			}
			if (paused.get(item.driverId)) continue
			if (
				mode === 'wake' &&
				(wokenPerAgent.get(item.driverId) ?? 0) >= MAX_WAKES_PER_AGENT_PER_TICK
			)
				continue
			if (mode === 'wake' && item.queued) {
				queues.set(item.driverId, [...(queues.get(item.driverId) ?? []), item])
				continue
			}

			const claimed = await this.claim(item, mode, now)
			if (!claimed) continue
			if (mode === 'record') {
				await trackDriverWoken({
					workspaceId,
					agentId: item.driverId,
					source: 'sweep',
					reason: reasonFor(item),
					outcome: 'recorded_only',
					objectType: item.type,
					objectId: item.objectId,
				})
				continue
			}
			wokenPerAgent.set(item.driverId, (wokenPerAgent.get(item.driverId) ?? 0) + 1)
			await this.wake(item, claimed, now)
			// The plan refused the start, so it would refuse every other object here too.
			if (this.isPlanCapped(workspaceId, now)) return
		}

		for (const [driverId, due] of queues) {
			if ((wokenPerAgent.get(driverId) ?? 0) >= MAX_WAKES_PER_AGENT_PER_TICK) continue
			const claims: { item: SweepItem; claimId: string }[] = []
			// Claim until the run is full, so objects an earlier tick already holds don't use up the cap.
			for (const item of due) {
				if (claims.length >= MAX_OBJECTS_PER_QUEUE_RUN) break
				const claimId = await this.claim(item, 'wake', now)
				if (claimId) claims.push({ item, claimId })
			}
			if (claims.length === 0) continue
			wokenPerAgent.set(driverId, (wokenPerAgent.get(driverId) ?? 0) + 1)
			await this.wakeQueue(workspaceId, driverId, claims, due.length, now)
			if (this.isPlanCapped(workspaceId, now)) return
		}
	}

	private isPlanCapped(workspaceId: string, now: Date): boolean {
		const until = this.planCapUntil.get(workspaceId)
		if (until === undefined) return false
		if (until > now.getTime()) return true
		this.planCapUntil.delete(workspaceId)
		return false
	}

	/** Remembers the refusal and logs it once at info level: it is the plan working as designed. */
	private backOffPlanCap(workspaceId: string, err: PlanCapExceededError, now: Date): void {
		this.planCapUntil.set(workspaceId, now.getTime() + PLAN_CAP_BACKOFF_MS)
		logger.info('Next step sweep skips a workspace whose plan is used up', {
			workspace_id: workspaceId,
			plan: err.plan,
			skip_minutes: PLAN_CAP_BACKOFF_MS / 60_000,
		})
	}

	/** Inserting the row is the claim. Null when another instance, or an earlier tick, has it. */
	private async claim(item: SweepItem, mode: 'record' | 'wake', now: Date): Promise<string | null> {
		const [row] = await this.db
			.insert(nextStepSweepClaims)
			.values({
				workspaceId: item.workspaceId,
				objectId: item.objectId,
				driverActorId: item.driverId,
				reason: reasonFor(item),
				bucketStart: bucketStart(now, mode, reasonFor(item)),
				mode: mode === 'wake' ? 'woken' : 'recorded',
			})
			.onConflictDoNothing()
			.returning({ id: nextStepSweepClaims.id })
		return row?.id ?? null
	}

	private async wake(item: SweepItem, claimId: string, now: Date): Promise<void> {
		const reason = reasonFor(item)
		const free = () =>
			this.db.delete(nextStepSweepClaims).where(eq(nextStepSweepClaims.id, claimId))

		const [object] = await this.db
			.select({ id: objects.id, type: objects.type, title: objects.title, status: objects.status })
			.from(objects)
			.where(eq(objects.id, item.objectId))
			.limit(1)
		if (!object) return void (await free())
		const nextStep = await getLiveNextStep(this.db, item.objectId)

		let sessionId: string
		try {
			const started = await startSession({
				workspaceId: item.workspaceId,
				actorId: item.driverId,
				callerKind: 'internal',
				actionPrompt: buildWakePrompt({
					object,
					reasons: [{ reason, changed: [] }],
					gaps: item.gaps,
					nextStep: nextStep
						? { action: nextStep.action, status: nextStep.status, dueAt: nextStep.dueAt }
						: null,
				}),
				config: {
					start_reason: 'sweep',
					driver_wake: { source: 'sweep', reasons: [reason], changed_object_ids: [] },
				},
				createdBy: item.driverId,
				initiatedFromObjectId: item.objectId,
			})
			sessionId = started.sessionId
		} catch (err) {
			if (err instanceof PlanCapExceededError) {
				// Decided, not failed: keep the claim (refused) so this object is not tried again in
				// the same hour, and skip the workspace for a while.
				await this.db
					.update(nextStepSweepClaims)
					.set({ mode: 'refused' })
					.where(eq(nextStepSweepClaims.id, claimId))
				this.backOffPlanCap(item.workspaceId, err, now)
				return trackDriverWoken({
					workspaceId: item.workspaceId,
					agentId: item.driverId,
					source: 'sweep',
					reason,
					outcome: 'dropped_other_mechanism',
					dropReason: 'plan_cap',
					objectType: item.type,
					objectId: item.objectId,
				})
			}
			if (err instanceof SessionNotAdmittedError) {
				await this.db
					.update(nextStepSweepClaims)
					.set({ mode: 'refused' })
					.where(eq(nextStepSweepClaims.id, claimId))
				return trackDriverWoken({
					workspaceId: item.workspaceId,
					agentId: item.driverId,
					source: 'sweep',
					reason,
					outcome: 'dropped_other_mechanism',
					dropReason: 'not_admitted',
					objectType: item.type,
					objectId: item.objectId,
				})
			}
			// Not decided: free the claim so the next tick tries this object again.
			await free()
			logger.error('Next step sweep could not start a run', {
				workspace_id: item.workspaceId,
				object_id: item.objectId,
				error: String(err),
			})
			return
		}

		await this.db.insert(events).values({
			workspaceId: item.workspaceId,
			actorId: item.driverId,
			action: DRIVER_WOKEN_ACTION,
			entityType: 'session',
			entityId: sessionId,
			data: { object_id: item.objectId, reason },
		})
		// The session is the object's live one, as the task restarter links it.
		await this.db
			.update(objects)
			.set({ activeSessionId: sessionId, updatedAt: now })
			.where(and(eq(objects.id, item.objectId), sql`${objects.activeSessionId} IS NULL`))
		if (nextStep) {
			await this.db
				.update(nextSteps)
				.set({ wakeCount: sql`${nextSteps.wakeCount} + 1`, lastWokenAt: now })
				.where(eq(nextSteps.id, nextStep.id))
		}
	}

	/**
	 * One run for everything `driverId` has due. The run has no one object to start from, like the
	 * heartbeat, so the claim rows and each object's active session are what keep another
	 * mechanism off them.
	 */
	private async wakeQueue(
		workspaceId: string,
		driverId: string,
		claims: { item: SweepItem; claimId: string }[],
		total: number,
		now: Date,
	): Promise<void> {
		const reason: SweepReason = 'step_overdue'
		const ids = claims.map((c) => c.item.objectId)
		const claimIds = claims.map((c) => c.claimId)
		const free = () =>
			this.db.delete(nextStepSweepClaims).where(inArray(nextStepSweepClaims.id, claimIds))

		const rows = await this.db
			.select({ id: objects.id, type: objects.type, title: objects.title, status: objects.status })
			.from(objects)
			.where(inArray(objects.id, ids))
		if (rows.length === 0) return void (await free())
		const stepRows = await this.db
			.select()
			.from(nextSteps)
			.where(and(inArray(nextSteps.objectId, ids), inArray(nextSteps.status, ['open', 'blocked'])))
		const stepByObject = new Map(stepRows.map((r) => [r.objectId, r]))
		const byId = new Map(rows.map((r) => [r.id, r]))

		let sessionId: string
		try {
			const started = await startSession({
				workspaceId,
				actorId: driverId,
				callerKind: 'internal',
				actionPrompt: buildQueueWakePrompt({
					items: ids.flatMap((id) => {
						const object = byId.get(id)
						const step = stepByObject.get(id)
						return object
							? [
									{
										object,
										nextStep: step
											? { action: step.action, status: step.status, dueAt: step.dueAt }
											: null,
									},
								]
							: []
					}),
					total,
				}),
				config: {
					start_reason: 'sweep',
					driver_wake: {
						source: 'sweep',
						reasons: [reason],
						changed_object_ids: ids,
						queued: true,
					},
				},
				createdBy: driverId,
				initiatedFromObjectId: null,
			})
			sessionId = started.sessionId
		} catch (err) {
			if (err instanceof PlanCapExceededError) {
				await this.db
					.update(nextStepSweepClaims)
					.set({ mode: 'refused' })
					.where(inArray(nextStepSweepClaims.id, claimIds))
				this.backOffPlanCap(workspaceId, err, now)
				return trackDriverWoken({
					workspaceId,
					agentId: driverId,
					source: 'sweep',
					reason,
					outcome: 'dropped_other_mechanism',
					dropReason: 'plan_cap',
				})
			}
			if (err instanceof SessionNotAdmittedError) {
				await this.db
					.update(nextStepSweepClaims)
					.set({ mode: 'refused' })
					.where(inArray(nextStepSweepClaims.id, claimIds))
				return trackDriverWoken({
					workspaceId,
					agentId: driverId,
					source: 'sweep',
					reason,
					outcome: 'dropped_other_mechanism',
					dropReason: 'not_admitted',
				})
			}
			// Not decided: free the claims so the next tick tries these objects again.
			await free()
			logger.error('Next step sweep could not start a queued run', {
				workspace_id: workspaceId,
				agent_id: driverId,
				objects: ids.length,
				error: String(err),
			})
			return
		}

		await this.db.insert(events).values(
			ids.map((objectId) => ({
				workspaceId,
				actorId: driverId,
				action: DRIVER_WOKEN_ACTION,
				entityType: 'session',
				entityId: sessionId,
				data: { object_id: objectId, reason },
			})),
		)
		await this.db
			.update(objects)
			.set({ activeSessionId: sessionId, updatedAt: now })
			.where(and(inArray(objects.id, ids), sql`${objects.activeSessionId} IS NULL`))
		const stepIds = stepRows.map((r) => r.id)
		if (stepIds.length > 0) {
			await this.db
				.update(nextSteps)
				.set({ wakeCount: sql`${nextSteps.wakeCount} + 1`, lastWokenAt: now })
				.where(inArray(nextSteps.id, stepIds))
		}
	}
}
