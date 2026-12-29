/**
 * session-continuation.ts — starts the next run on a task or a bet when a run ended with work left.
 *
 * "Task" below means the object the run is about: a task (todo or in progress) or a bet (active).
 * A bet is how an agent drives a goal over weeks, so it is continued by the same rule and the
 * same caps as a task. One difference: a run on a bet counts as quiet only when nothing changed on
 * the bet or on any task it breaks into.
 *
 * A run that ends while its task still has an open next step that is due is not the end of the
 * work: nothing else would start the next run, so the agent stopped at a promise or at the end of
 * its turn. When a run ends (completed or timed out), this waits CONTINUE_SETTLE_MS so the last
 * status change lands, then decides. It starts one new run only when ALL hold:
 *   - the run was not started by a person and is not a chat turn;
 *   - its agent is not paused by a person;
 *   - there is a target: a task the agent drives, either the one the run was started for or, when
 *     the run has none (a cron run), the driven task it wrote on last;
 *   - the task is todo or in progress and has an open next step owned by the same agent that is
 *     not a wait (blocked, or due far away with a stated reason, or made before the rule went live);
 *   - nothing blocks it: no live decision card by the agent, no open object that blocks the task;
 *   - no run is live on the task and none started after the ended one;
 *   - the caps hold (see the constants below).
 * Every decision, start or stop, is one `session_continuation` event on the ended run. That row is
 * the claim (taken under an advisory lock on the task) and the record the task screen reads.
 * Stops on a cap or on quiet runs also ask the workspace owners once a day.
 *
 * No timer row, no table and no second scheduler: the ended-run event starts it, and the 5-minute
 * sweep tick calls catchUp() for runs that ended while the server was down. The Developer restarter
 * (task-session-restart.ts) waits longer and skips a task that has a newer run, so a task both would
 * pick is started once.
 *
 * Kill switch: FEATURE_SESSION_CONTINUE=0 (default on).
 */
import type { Database, Transaction } from '@maskin/db'
import {
	events,
	actors,
	objects,
	relationships,
	sessions,
	workItems,
	workspaces,
} from '@maskin/db/schema'
import {
	type ContinuationStopReason,
	MAX_CONTINUE_SESSIONS_IN_A_ROW,
	type NextStepContinuation,
	type SessionStartReason,
	sessionStartReasonSchema,
} from '@maskin/shared'
import { and, desc, eq, gt, gte, inArray, isNull, lte, ne, notInArray, or, sql } from 'drizzle-orm'
import { isActorHumanPaused } from '../lib/agent-pause'
import { logger } from '../lib/logger'
import {
	SESSION_CONTINUE_KILLSWITCH_ENV_VAR,
	getLiveNextStep,
	isNextStepWait,
} from '../lib/next-steps'
import { openLinks } from '../lib/relationship-links'
import { localDay, localDayStart, readDailyTarget } from './daily-budget-events'
import {
	type SessionEndListener,
	buildWakePrompt,
	continueReasonText,
	isClosedStatus,
} from './driver-wake'
import { findObjectsWithLiveDecisionCard } from './next-step-sweep'
import {
	SessionNotAdmittedError,
	type StreakSession,
	askOnce,
	continuationStreak,
	noChangeStreak,
	readObjectChangeTimes,
	readRecentSessions,
} from './self-start-limits'
import { TERMINAL_STATUSES, startSession } from './session-lifecycle'
import { readWorkJudgeMode } from './work-judge'

export { SESSION_CONTINUE_KILLSWITCH_ENV_VAR }

export const SESSION_CONTINUATION_ACTION = 'session_continuation'
/** Wait after the end event so the agent's last status change has landed before the task is read. */
export const CONTINUE_SETTLE_MS = 60_000
/** The sweep tick looks at runs that ended this recently and have no decision row. */
export const CONTINUE_CATCHUP_WINDOW_MS = 30 * 60_000
export const CONTINUE_CATCHUP_BATCH = 50
export const MAX_CONTINUE_SESSIONS_PER_DAY = 8
export const MAX_CONTINUE_COST_USD_PER_DAY = 12
/** Quiet runs in a row (nothing changed on the task) after which nothing more starts. */
export const MAX_QUIET_CONTINUE_RUNS = 2
/** The decision row is read for the task screen only when it is newer than this. */
const SUMMARY_LOOKBACK_MS = 14 * 24 * 60 * 60_000

/** The object types a run is continued on, and the statuses in which each still has work. */
export const STATUSES_WITH_WORK: Readonly<Record<string, readonly string[]>> = {
	task: ['todo', 'in_progress'],
	bet: ['active'],
}
const CONTINUE_TYPES = Object.keys(STATUSES_WITH_WORK)

const hasWork = (type: string, status: string) => (STATUSES_WITH_WORK[type] ?? []).includes(status)

// ── Pure decision ──────────────────────────────────────────────────────────

export interface ContinuationStepFacts {
	action: string
	status: 'open' | 'blocked'
	ownerActorId: string | null
	ownerIsHuman: boolean
	ownerName: string | null
	dueAt: Date
	createdAt: Date
	waitsFor: string | null
	/** What a blocked step waits on: a person, or an object or another agent. */
	blockedOn: 'person' | 'object' | null
	blockedOnName: string | null
}

export interface ContinuationFacts {
	now: Date
	session: { actorId: string; startReason: SessionStartReason | null; hasConversation: boolean }
	paused: boolean
	/** The object the run is about: a task or a bet. */
	task: { id: string; type: string; status: string; driverId: string | null } | null
	step: ContinuationStepFacts | null
	hasLiveDecisionCard: boolean
	hasOpenBlocker: boolean
	hasLiveOrNewerSession: boolean
	/**
	 * The work judge, at enforce, already gave the ended run a verdict. It starts the next attempt
	 * itself (a continue verdict) or asks a person, so this decision stands down: a run with no task
	 * link would otherwise get a second next run, which the task-keyed check above cannot see.
	 */
	judgedAtEnforce: boolean
	/** Continue runs in a row on the task, counting the run that just ended. */
	streak: number
	continueToday: number
	costTodayUsd: number
	quietRuns: number
}

export type CardKind = 'cap_in_a_row' | 'cap_per_day' | 'cap_cost' | 'nothing_changed'

export type ContinuationDecision =
	| { start: true }
	| { start: false; stop: ContinuationStopReason; detail: string | null; card: CardKind | null }

const stop = (
	reason: ContinuationStopReason,
	detail: string | null = null,
	card: CardKind | null = null,
): ContinuationDecision => ({ start: false, stop: reason, detail, card })

/** The one decision. Pure: every fact is read before it runs. */
export function decideContinuation(f: ContinuationFacts): ContinuationDecision {
	if (f.session.hasConversation || !f.session.startReason || f.session.startReason === 'person') {
		return stop('not_applicable')
	}
	if (f.judgedAtEnforce) return stop('not_applicable')
	if (f.paused) return stop('paused')
	if (!f.task || f.task.driverId !== f.session.actorId) return stop('not_applicable')
	if (!hasWork(f.task.type, f.task.status)) return stop('done')

	const step = f.step
	if (!step) return stop('done')
	if (step.ownerActorId !== f.session.actorId) {
		return step.ownerIsHuman ? stop('blocked_on_person', step.ownerName) : stop('not_applicable')
	}
	if (step.status === 'blocked') {
		return step.blockedOn === 'person'
			? stop('blocked_on_person', step.blockedOnName)
			: stop('blocked_on_object', step.blockedOnName)
	}
	if (f.hasLiveDecisionCard) return stop('blocked_on_person')
	if (f.hasOpenBlocker) return stop('blocked_on_object')
	if (isNextStepWait(step, f.now)) {
		return stop('waiting_with_reason', step.waitsFor)
	}
	if (f.hasLiveOrNewerSession) return stop('not_applicable')

	if (f.streak >= MAX_CONTINUE_SESSIONS_IN_A_ROW) return stop('cap_in_a_row', null, 'cap_in_a_row')
	if (f.continueToday >= MAX_CONTINUE_SESSIONS_PER_DAY)
		return stop('cap_per_day', null, 'cap_per_day')
	if (f.costTodayUsd >= MAX_CONTINUE_COST_USD_PER_DAY) return stop('cap_cost', null, 'cap_cost')
	if (f.quietRuns >= MAX_QUIET_CONTINUE_RUNS)
		return stop('nothing_changed', null, 'nothing_changed')
	return { start: true }
}

export const CARD_HEADLINES: Record<CardKind, string> = {
	cap_in_a_row: 'Run limit reached on a task. Allow more?',
	cap_per_day: 'Daily run limit reached on a task. Allow more?',
	cap_cost: 'Daily cost limit reached on a task. Allow more?',
	nothing_changed: 'Agent reran twice and changed nothing. Close it?',
}

/** The headline for the object's type: a bet is named as a bet. */
export function cardHeadline(kind: CardKind, type = 'task'): string {
	return type === 'task'
		? CARD_HEADLINES[kind]
		: CARD_HEADLINES[kind].replace('a task', `a ${type}`)
}

export function cardRationale(kind: CardKind, taskTitle: string | null, type = 'task'): string {
	const task = `"${taskTitle ?? `a ${type}`}"`
	const limit: Record<CardKind, string> = {
		cap_in_a_row: `The agent started ${MAX_CONTINUE_SESSIONS_IN_A_ROW} runs in a row on its own on ${task}, which is the limit.`,
		cap_per_day: `The agent started ${MAX_CONTINUE_SESSIONS_PER_DAY} runs on its own today on ${task}, which is the daily limit.`,
		cap_cost: `Runs the agent started on its own on ${task} cost ${MAX_CONTINUE_COST_USD_PER_DAY} dollars today, which is the daily limit.`,
		nothing_changed: `The last ${MAX_QUIET_CONTINUE_RUNS} runs on ${task} changed nothing, so the agent stopped starting more.`,
	}
	const advice =
		kind === 'nothing_changed'
			? `Recommended: close the ${type} or hand it to someone else if it still matters.`
			: `Recommended: leave it stopped unless the work cannot wait, then reply on the ${type} to let it carry on.`
	return `${limit[kind]} ${advice} With no answer nothing more starts until tomorrow or until someone replies.`
}

// ── Facts from the database ────────────────────────────────────────────────

type SessionRow = {
	id: string
	workspaceId: string
	actorId: string
	status: string
	config: unknown
	conversationId: string | null
	initiatedFromObjectId: string | null
	createdAt: Date | null
	startedAt: Date | null
	completedAt: Date | null
}

function readStartReason(config: unknown): SessionStartReason | null {
	const parsed = sessionStartReasonSchema.safeParse(
		(config as { start_reason?: unknown } | null)?.start_reason,
	)
	return parsed.success ? parsed.data : null
}

async function readSession(db: Database, sessionId: string): Promise<SessionRow | null> {
	const [row] = await db
		.select({
			id: sessions.id,
			workspaceId: sessions.workspaceId,
			actorId: sessions.actorId,
			status: sessions.status,
			config: sessions.config,
			conversationId: sessions.conversationId,
			initiatedFromObjectId: sessions.initiatedFromObjectId,
			createdAt: sessions.createdAt,
			startedAt: sessions.startedAt,
			completedAt: sessions.completedAt,
		})
		.from(sessions)
		.where(eq(sessions.id, sessionId))
		.limit(1)
	return row ?? null
}

type TaskRow = {
	id: string
	type: string
	title: string | null
	status: string
	driver: string | null
}

/**
 * The task or bet a run is about: the one it was started for, or else the driven one it wrote on
 * last (a comment carrying its session id, a status change, or a next step change by its agent
 * while it ran). Only a task or bet the run's agent drives counts.
 */
export async function findTargetTask(
	db: Database,
	session: SessionRow,
	now: Date,
): Promise<TaskRow | null> {
	const pick = {
		id: objects.id,
		type: objects.type,
		title: objects.title,
		status: objects.status,
		driver: objects.driver,
	}
	if (session.initiatedFromObjectId) {
		const [started] = await db
			.select(pick)
			.from(objects)
			.where(
				and(
					eq(objects.id, session.initiatedFromObjectId),
					inArray(objects.type, CONTINUE_TYPES),
					eq(objects.driver, session.actorId),
				),
			)
			.limit(1)
		if (started) return started
	}
	const from = session.startedAt ?? session.createdAt
	if (!from) return null
	const until = new Date((session.completedAt ?? now).getTime() + CONTINUE_SETTLE_MS)
	const [wrote] = await db
		.select(pick)
		.from(events)
		.innerJoin(objects, eq(objects.id, events.entityId))
		.where(
			and(
				eq(events.workspaceId, session.workspaceId),
				eq(events.actorId, session.actorId),
				gte(events.createdAt, from),
				lte(events.createdAt, until),
				inArray(objects.type, CONTINUE_TYPES),
				eq(objects.driver, session.actorId),
				or(
					and(
						eq(events.action, 'commented'),
						sql`${events.data}->>'authorSessionId' = ${session.id}`,
					),
					inArray(events.action, [
						'status_changed',
						'next_step_set',
						'next_step_updated',
						'next_step_closed',
					]),
				),
			),
		)
		.orderBy(desc(events.id))
		.limit(1)
	return wrote ?? null
}

async function readStepFacts(db: Database, taskId: string): Promise<ContinuationStepFacts | null> {
	const step = await getLiveNextStep(db, taskId)
	if (!step) return null
	const ids = [step.ownerActorId, step.blockedOnActorId].filter((v): v is string => Boolean(v))
	const people = ids.length
		? await db
				.select({ id: actors.id, type: actors.type, name: actors.name })
				.from(actors)
				.where(inArray(actors.id, ids))
		: []
	const owner = people.find((p) => p.id === step.ownerActorId)
	const blockedActor = people.find((p) => p.id === step.blockedOnActorId)
	let blockedOn: ContinuationStepFacts['blockedOn'] = null
	let blockedOnName: string | null = null
	if (step.status === 'blocked') {
		if (step.blockedOnObjectId) {
			blockedOn = 'object'
		} else if (step.blockedOnActorId) {
			blockedOn = blockedActor?.type === 'human' ? 'person' : 'object'
			blockedOnName = blockedActor?.name ?? null
		} else {
			blockedOn = 'person'
		}
	}
	return {
		action: step.action,
		status: step.status as 'open' | 'blocked',
		ownerActorId: step.ownerActorId,
		ownerIsHuman: owner?.type === 'human',
		ownerName: owner?.name ?? null,
		dueAt: step.dueAt,
		createdAt: step.createdAt,
		waitsFor: step.waitsFor,
		blockedOn,
		blockedOnName,
	}
}

async function hasOpenBlocker(db: Database | Transaction, taskId: string): Promise<boolean> {
	const blockers = await db
		.select({ type: objects.type, status: objects.status })
		.from(relationships)
		.innerJoin(objects, eq(objects.id, relationships.sourceId))
		.where(and(openLinks, eq(relationships.targetId, taskId), eq(relationships.type, 'blocks')))
	return blockers.some((b) => !isClosedStatus(b.type, b.status))
}

/**
 * True when the workspace runs the judge at enforce and the ended run's work item carries a verdict.
 * The judge's own continue starts with the ended run's task link, which a run started by a cron
 * does not have, so the newer-run check keyed on the task cannot see it.
 */
async function judgedAtEnforce(db: Database, session: SessionRow): Promise<boolean> {
	const [row] = await db
		.select({
			label: sql<string | null>`${workItems.lastOutcome} ->> 'judge_label'`,
			settings: workspaces.settings,
		})
		.from(sessions)
		.innerJoin(workItems, eq(workItems.id, sessions.workItemId))
		.innerJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
		.where(eq(sessions.id, session.id))
		.limit(1)
	return Boolean(row?.label) && readWorkJudgeMode(row?.settings) === 'enforce'
}

/** How many of a bet's tasks the quiet check reads. A bet with more is read by its newest links. */
const MAX_WATCHED_CHILDREN = 100

/** The objects a bet breaks into: its tasks. */
async function readChildIds(db: Database, betId: string): Promise<string[]> {
	const rows = await db
		.select({ id: relationships.targetId })
		.from(relationships)
		.where(and(openLinks, eq(relationships.sourceId, betId), eq(relationships.type, 'breaks_into')))
		.orderBy(desc(relationships.createdAt))
		.limit(MAX_WATCHED_CHILDREN)
	return rows.map((r) => r.id)
}

/** A run is live on the task, or one started after the ended one. */
async function hasLiveOrNewerSession(
	db: Database | Transaction,
	taskId: string,
	ended: { id: string; createdAt: Date | null },
): Promise<boolean> {
	const [row] = await db
		.select({ id: sessions.id })
		.from(sessions)
		.where(
			and(
				eq(sessions.initiatedFromObjectId, taskId),
				ne(sessions.id, ended.id),
				or(
					notInArray(sessions.status, [...TERMINAL_STATUSES]),
					ended.createdAt ? gt(sessions.createdAt, ended.createdAt) : undefined,
				),
			),
		)
		.limit(1)
	return Boolean(row)
}

async function workspaceDay(
	db: Database,
	workspaceId: string,
	now: Date,
): Promise<{ day: string; dayStart: Date }> {
	const [ws] = await db
		.select({ settings: workspaces.settings })
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.limit(1)
	const timezone = readDailyTarget(ws?.settings)?.timezone ?? 'UTC'
	const day = localDay(now, timezone)
	return { day, dayStart: localDayStart(day, timezone) }
}

/** Continue runs started on the task since the day began, and what they cost. */
async function readContinueToday(
	db: Database,
	taskId: string,
	dayStart: Date,
): Promise<{ sessions: number; costUsd: number }> {
	const [row] = await db
		.select({
			n: sql<string>`count(*)`,
			cost: sql<string>`coalesce(sum(${sessions.totalCostUsd}), 0)`,
		})
		.from(sessions)
		.where(
			and(
				eq(sessions.initiatedFromObjectId, taskId),
				gte(sessions.createdAt, dayStart),
				sql`${sessions.config}->>'start_reason' = 'continue'`,
			),
		)
	return { sessions: Number(row?.n ?? 0), costUsd: Number(row?.cost ?? 0) }
}

async function readFacts(
	db: Database,
	session: SessionRow,
	now: Date,
): Promise<{ facts: ContinuationFacts; task: TaskRow | null }> {
	const startReason = readStartReason(session.config)
	const base = {
		now,
		session: {
			actorId: session.actorId,
			startReason,
			hasConversation: Boolean(session.conversationId),
		},
	}
	const empty = {
		paused: false,
		task: null,
		step: null,
		hasLiveDecisionCard: false,
		hasOpenBlocker: false,
		hasLiveOrNewerSession: false,
		judgedAtEnforce: false,
		streak: 0,
		continueToday: 0,
		costTodayUsd: 0,
		quietRuns: 0,
	}
	if (session.conversationId || !startReason || startReason === 'person') {
		return { facts: { ...base, ...empty }, task: null }
	}
	if (await judgedAtEnforce(db, session)) {
		return { facts: { ...base, ...empty, judgedAtEnforce: true }, task: null }
	}
	if (await isActorHumanPaused(db, session.actorId)) {
		return { facts: { ...base, ...empty, paused: true }, task: null }
	}
	const task = await findTargetTask(db, session, now)
	if (!task) return { facts: { ...base, ...empty }, task: null }

	const taskFacts = { id: task.id, type: task.type, status: task.status, driverId: task.driver }
	if (!hasWork(task.type, task.status)) {
		return { facts: { ...base, ...empty, task: taskFacts }, task }
	}
	const step = await readStepFacts(db, task.id)
	if (!step) return { facts: { ...base, ...empty, task: taskFacts }, task }

	const [coveredByCard, blocker, newer, today] = await Promise.all([
		findObjectsWithLiveDecisionCard(db, [{ objectId: task.id, driverId: session.actorId }], now),
		hasOpenBlocker(db, task.id),
		hasLiveOrNewerSession(db, task.id, session),
		workspaceDay(db, session.workspaceId, now).then((d) =>
			readContinueToday(db, task.id, d.dayStart),
		),
	])

	// The ended run is part of the chain even when it was not started for this task (a cron run).
	const { sessions: onTask, extendCommentIds } = await readRecentSessions(db, {
		workspaceId: session.workspaceId,
		actorId: session.actorId,
		objectId: task.id,
	})
	const ended: StreakSession = {
		id: session.id,
		reason: startReason,
		live: false,
		createdAt: session.createdAt ?? new Date(0),
		startedAt: session.startedAt,
		completedAt: session.completedAt ?? now,
		plannedCheck: (session.config as { planned_check?: unknown } | null)?.planned_check === true,
	}
	const recent: StreakSession[] = onTask.some((s) => s.id === ended.id)
		? onTask
		: [ended, ...onTask].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
	const oldest = recent.reduce<Date>((min, s) => {
		const at = s.startedAt ?? s.createdAt
		return at < min ? at : min
	}, ended.startedAt ?? ended.createdAt)
	// A run on a bet mostly moves the bet's tasks, so a change on one of them is a change on the bet.
	const watched = task.type === 'bet' ? [task.id, ...(await readChildIds(db, task.id))] : [task.id]
	const changes = (
		await Promise.all(
			watched.map((objectId) =>
				readObjectChangeTimes(db, {
					workspaceId: session.workspaceId,
					objectId,
					since: oldest,
					ignoreEventIds: extendCommentIds,
				}),
			),
		)
	).flat()

	return {
		task,
		facts: {
			...base,
			paused: false,
			task: taskFacts,
			step,
			hasLiveDecisionCard: coveredByCard.has(task.id),
			hasOpenBlocker: blocker,
			hasLiveOrNewerSession: newer,
			judgedAtEnforce: false,
			streak: continuationStreak(recent, 'continue'),
			continueToday: today.sessions,
			costTodayUsd: today.costUsd,
			quietRuns: noChangeStreak(recent, changes).runs,
		},
	}
}

// ── The service ────────────────────────────────────────────────────────────

export function buildContinuePrompt(
	task: { id: string; type?: string; title: string | null; status: string },
	step: { action: string; status: string; dueAt: Date } | null,
): string {
	const type = task.type ?? 'task'
	return buildWakePrompt({
		object: { id: task.id, type, title: task.title, status: task.status },
		reasons: [],
		nextStep: step,
		headline: continueReasonText(type),
	})
}

const ADMISSION_STOPS: Record<string, ContinuationStopReason> = {
	continuation_cap: 'cap_in_a_row',
	agent_daily_budget: 'cap_cost',
}

export interface ContinuationOutcome {
	sessionId: string
	started: boolean
	stopReason: ContinuationStopReason | null
	startedSessionId: string | null
}

export class SessionContinuation implements SessionEndListener {
	private pending = new Set<string>()

	constructor(
		private db: Database,
		private opts: {
			env?: NodeJS.ProcessEnv
			settleMs?: number
			now?: () => Date
		} = {},
	) {}

	private get env() {
		return this.opts.env ?? process.env
	}

	private get settleMs() {
		return this.opts.settleMs ?? CONTINUE_SETTLE_MS
	}

	private now() {
		return this.opts.now ? this.opts.now() : new Date()
	}

	/** Called by the waker when a run completed or timed out. The decision runs after the settle wait. */
	scheduleDecision(sessionId: string): void {
		if (this.env[SESSION_CONTINUE_KILLSWITCH_ENV_VAR] === '0') return
		if (this.pending.has(sessionId)) return
		this.pending.add(sessionId)
		const timer = setTimeout(() => {
			this.pending.delete(sessionId)
			this.run(sessionId).catch((err) =>
				logger.error('Session continuation failed', { sessionId, error: String(err) }),
			)
		}, this.settleMs)
		timer.unref?.()
	}

	/** Runs that ended in the window with no decision row: the server was down between the end and the decision. */
	async catchUp(now: Date = this.now()): Promise<void> {
		if (this.env[SESSION_CONTINUE_KILLSWITCH_ENV_VAR] === '0') return
		const ended = await this.db
			.select({ id: sessions.id })
			.from(sessions)
			.where(
				and(
					inArray(sessions.status, ['completed', 'timeout']),
					isNull(sessions.conversationId),
					gte(sessions.completedAt, new Date(now.getTime() - CONTINUE_CATCHUP_WINDOW_MS)),
					lte(sessions.completedAt, new Date(now.getTime() - this.settleMs)),
					sql`coalesce(${sessions.config}->>'start_reason', '') <> 'person'`,
				),
			)
			.orderBy(sessions.completedAt)
			.limit(CONTINUE_CATCHUP_BATCH * 4)
		if (ended.length === 0) return
		const decided = await this.db
			.select({ id: events.entityId })
			.from(events)
			.where(
				and(
					eq(events.entityType, 'session'),
					eq(events.action, SESSION_CONTINUATION_ACTION),
					inArray(
						events.entityId,
						ended.map((r) => r.id),
					),
				),
			)
		const done = new Set(decided.map((r) => r.id))
		const todo = ended.filter((r) => !done.has(r.id)).slice(0, CONTINUE_CATCHUP_BATCH)
		for (const row of todo) {
			if (this.pending.has(row.id)) continue
			await this.run(row.id, now).catch((err) =>
				logger.error('Session continuation catch-up failed', {
					sessionId: row.id,
					error: String(err),
				}),
			)
		}
	}

	/** Decide for one ended run. Null when it is not one this applies to, or another instance decided. */
	async run(sessionId: string, now: Date = this.now()): Promise<ContinuationOutcome | null> {
		if (this.env[SESSION_CONTINUE_KILLSWITCH_ENV_VAR] === '0') return null
		const session = await readSession(this.db, sessionId)
		if (!session || !['completed', 'timeout'].includes(session.status)) return null
		if (session.conversationId || readStartReason(session.config) === 'person') return null
		if (await this.hasDecision(this.db, session.id)) return null

		const { facts, task } = await readFacts(this.db, session, now)
		let decision = decideContinuation(facts)

		const state: { startedSessionId: string | null; claimed: boolean } = {
			startedSessionId: null,
			claimed: true,
		}
		await this.db.transaction(async (tx) => {
			// One instance decides at a time (blue-green deploys run two). The lock is held to the end of
			// this transaction, and the checks inside it see whatever the winner did.
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtext(${`session-continuation:${task?.id ?? session.id}`}))`,
			)
			if (await this.hasDecision(tx, session.id)) {
				state.claimed = false
				return
			}
			if (decision.start && task) {
				if (await hasLiveOrNewerSession(tx, task.id, session)) {
					decision = stop('not_applicable')
				} else {
					try {
						const handle = await startSession({
							workspaceId: session.workspaceId,
							actorId: session.actorId,
							callerKind: 'internal',
							actionPrompt: buildContinuePrompt(task, facts.step),
							config: {
								start_reason: 'continue',
								continue: { of_session_id: session.id },
							},
							createdBy: session.actorId,
							initiatedFromObjectId: task.id,
							// Restore the ended run's /agent folder (checkout, branch); a missing snapshot starts fresh.
							parentSessionId: session.id,
						})
						state.startedSessionId = handle.sessionId
					} catch (err) {
						if (!(err instanceof SessionNotAdmittedError)) throw err
						// The gate already told the owners (budget) or left its note (cap): no second card.
						decision = stop(ADMISSION_STOPS[err.refusal] ?? 'not_applicable')
					}
				}
			}
			await tx.insert(events).values({
				workspaceId: session.workspaceId,
				actorId: session.actorId,
				action: SESSION_CONTINUATION_ACTION,
				entityType: 'session',
				entityId: session.id,
				data: {
					decision: state.startedSessionId ? 'started' : 'stopped',
					stop_reason: decision.start ? null : decision.stop,
					detail: decision.start ? null : decision.detail,
					task_id: task?.id ?? null,
					object_type: task?.type ?? null,
					started_session_id: state.startedSessionId,
				},
			})
		})
		if (!state.claimed) return null
		const startedSessionId = state.startedSessionId

		if (startedSessionId && task) {
			// The new run is the task's live one, as the restarter and the waker link it.
			await this.db
				.update(objects)
				.set({ activeSessionId: startedSessionId, updatedAt: now })
				.where(and(eq(objects.id, task.id), sql`${objects.activeSessionId} IS NULL`))
		}
		if (!decision.start && decision.card && task) {
			await this.sendCard(session, task, decision.card, now)
		}
		return {
			sessionId: session.id,
			started: Boolean(startedSessionId),
			stopReason: decision.start ? null : decision.stop,
			startedSessionId,
		}
	}

	private async hasDecision(db: Database | Transaction, sessionId: string): Promise<boolean> {
		const [row] = await db
			.select({ id: events.id })
			.from(events)
			.where(
				and(
					eq(events.entityType, 'session'),
					eq(events.entityId, sessionId),
					eq(events.action, SESSION_CONTINUATION_ACTION),
				),
			)
			.limit(1)
		return Boolean(row)
	}

	private async sendCard(
		session: SessionRow,
		task: TaskRow,
		kind: CardKind,
		now: Date,
	): Promise<void> {
		const { day } = await workspaceDay(this.db, session.workspaceId, now)
		await askOnce(
			this.db,
			{
				workspaceId: session.workspaceId,
				actorId: session.actorId,
				initiatedFromObjectId: task.id,
			},
			{
				dedupeKey: `continue_${kind}:${task.id}:${day}`,
				headline: cardHeadline(kind, task.type),
				rationale: cardRationale(kind, task.title, task.type),
			},
		)
	}
}

// ── What the task screen reads ─────────────────────────────────────────────

/**
 * The runs the platform started on its own for a task today and why it last stopped, or null when
 * it never decided anything for this task. `last_stop_reason` is null when the last decision was a start.
 */
export async function readContinuationSummary(
	db: Database,
	task: { id: string; workspaceId: string },
	now: Date = new Date(),
): Promise<NextStepContinuation | null> {
	const { dayStart } = await workspaceDay(db, task.workspaceId, now)
	const [today, [last]] = await Promise.all([
		readContinueToday(db, task.id, dayStart),
		db
			.select({ at: events.createdAt, data: events.data })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, task.workspaceId),
					eq(events.entityType, 'session'),
					eq(events.action, SESSION_CONTINUATION_ACTION),
					gte(events.createdAt, new Date(now.getTime() - SUMMARY_LOOKBACK_MS)),
					sql`${events.data}->>'task_id' = ${task.id}`,
				),
			)
			.orderBy(desc(events.id))
			.limit(1),
	])
	if (!last && today.sessions === 0) return null
	const data = (last?.data ?? {}) as { stop_reason?: unknown; detail?: unknown }
	return {
		sessions_today: today.sessions,
		cost_today_usd: Math.round(today.costUsd * 100) / 100,
		last_stop_reason:
			typeof data.stop_reason === 'string' ? (data.stop_reason as ContinuationStopReason) : null,
		last_stop_detail: typeof data.detail === 'string' ? data.detail : null,
		last_decision_at: last?.at ? last.at.toISOString() : null,
	}
}
