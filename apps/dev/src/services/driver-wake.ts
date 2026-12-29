/**
 * driver-wake.ts — wakes the driver of an object when something it drives changes (bet "Agents take
 * the lead", rule 4, task "Wake the driver when its work changes").
 *
 * The driver is woken, with the reason and the changed object in front of it, when:
 *   - every task its object breaks into has closed, or one of them failed or was discarded
 *     (child_tasks_closed);
 *   - the last open object that blocks it has closed (blocker_cleared);
 *   - its own task was moved to a new status by someone else (status_changed). Bets, insights and
 *     other objects are left out: their status moves (insight triage, bet stages) nearly always
 *     ended with the driver changing nothing;
 *   - a task it owns was moved to todo, or created at todo, by someone else (task_ready). The
 *     sweep adds the third way in, a task still in backlog that is due within 24 hours, because an
 *     agent's own change wakes nobody;
 *   - a decision card it posted expired with no answer (decision_expired).
 * An answered card already wakes the driver through the comment dispatcher.
 *
 * Limits, from the guardrails note:
 *   - a change the driver made itself wakes nobody;
 *   - one wake per object, reason and hour;
 *   - wakes for one driver and object that arrive close together, or while a run of that driver is
 *     on the object, are merged into one session;
 *   - status_changed and task_ready wakes for one driver on different objects that arrive close
 *     together are folded into the first one's session, which lists every changed object. An agent
 *     that moves a batch of objects wakes its driver once, not once per object;
 *   - a run another mechanism already started on the object (an event trigger, the comment
 *     dispatcher) is not doubled. The wake is dropped and counted as such;
 *   - the session goes through startSession(), so the cap, back-off and daily budget in
 *     self-start-limits.ts apply (start_reason `driver_wake`).
 *
 * On for every workspace. One `driver_woken` analytics event per wake:
 * sent when the run ends (changed something or nothing) or straight away when the wake is dropped.
 *
 * The held wakes live in memory. A restart loses the ones still waiting to settle; the sweep for
 * overdue next steps is the backstop for those.
 *
 * Every server instance sees the same change and holds the same wake. They queue on an advisory lock
 * per driver and object, and the one that comes second finds the first one's session and reports
 * nothing. The session carries its wake reasons in its config, so it is the record of the wake even
 * if the driver_woken row failed to save.
 */
import type { Database, Transaction } from '@maskin/db'
import {
	events,
	actors,
	forYouWithdrawals,
	objects,
	relationships,
	sessions,
} from '@maskin/db/schema'
import type { PgEvent, PgNotifyBridge } from '@maskin/realtime'
import {
	TERMINAL_STATUSES_BY_TYPE,
	findDefaultOnSilenceOption,
	isDecisionExpired,
	parseCommentDecision,
	readChanges,
} from '@maskin/shared'
import { and, eq, gt, gte, inArray, notInArray, or, sql } from 'drizzle-orm'
import { isActorHumanPaused } from '../lib/agent-pause'
import {
	type DriverWakeDropReason,
	type DriverWakeReason,
	type DriverWakeSource,
	trackDriverWoken,
} from '../lib/analytics/driver-woken-events'
import { recordCardEnd } from '../lib/card-answers'
import { logger } from '../lib/logger'
import { getLiveNextStep } from '../lib/next-steps'
import { openLinks } from '../lib/relationship-links'
import { GATE_BOOKKEEPING_ACTIONS, SessionNotAdmittedError } from './self-start-limits'
import { TERMINAL_STATUSES, startSession } from './session-lifecycle'

/** Wakes that arrive within this long of each other for one driver and object become one session. */
export const SETTLE_MS = 15_000
/** The same reason wakes the same driver on the same object at most once in this long. */
export const WAKE_WINDOW_MS = 60 * 60_000
/** How often expired decision cards are looked for. */
export const DECISION_SCAN_INTERVAL_MS = 5 * 60_000
/** Cards that expired longer ago than this when the server started are left alone. */
const DECISION_SCAN_FIRST_LOOKBACK_MS = 60 * 60_000
/** A card older than this is not looked at. Cards expire within days. */
const DECISION_CARD_MAX_AGE_MS = 14 * 24 * 60 * 60_000
const MAX_CHANGED_OBJECTS_IN_PROMPT = 5

/**
 * Reasons where the changed object is the driven object. Several of these for one driver, held at
 * the same time, become one session. child_tasks_closed and blocker_cleared stay per parent object.
 */
const FOLDED_REASONS: ReadonlySet<DriverWakeReason> = new Set(['status_changed', 'task_ready'])

/** A task in this status is ready for its owner to start. */
export const TASK_READY_STATUS = 'todo'

export const DRIVER_WOKEN_ACTION = 'driver_woken'
/** What a heartbeat run writes when it moves something: a comment, a new or changed object, a next step. */
const HEARTBEAT_WORK_ACTIONS = [
	'commented',
	'created',
	'updated',
	'status_changed',
	'next_step_set',
	'next_step_updated',
	'next_step_closed',
]
const SESSION_END_ACTIONS = new Set([
	'session_completed',
	'session_failed',
	'session_timeout',
	'session_stopped',
])

// ── Pure decisions ─────────────────────────────────────────────────────────

export interface RelatedObject {
	id: string
	type: string
	status: string
}

export function isClosedStatus(type: string, status: string): boolean {
	return (TERMINAL_STATUSES_BY_TYPE[type] ?? []).includes(status)
}

/** A child that ended badly or was dropped. The parent's driver hears about it at once. */
export function isFailedOrDiscarded(status: string): boolean {
	return status === 'failed' || status === 'discarded'
}

/** Only a task is worth a run for a plain status change. On a bet, insight or other object it is routine. */
export function wakesOnPlainStatusChange(type: string): boolean {
	return type === 'task'
}

/** A task moved to todo, or created at todo, is ready for its owner to start. */
export function isTaskReady(type: string, status: string): boolean {
	return type === 'task' && status === TASK_READY_STATUS
}

/**
 * Whether the move of `changed` to `newStatus` should wake the driver of the object that breaks into
 * `children`. True when the child failed or was discarded, or when it closed and every other child
 * is closed too. `changed` is looked at with `newStatus`, not the status the row has now.
 */
export function childrenWakeParent(
	children: RelatedObject[],
	changedId: string,
	newStatus: string,
): boolean {
	const changed = children.find((c) => c.id === changedId)
	if (!changed) return false
	if (isFailedOrDiscarded(newStatus)) return true
	if (!isClosedStatus(changed.type, newStatus)) return false
	return children.every((c) => c.id === changedId || isClosedStatus(c.type, c.status))
}

/** Whether the move of `changed` to `newStatus` leaves nothing open that blocks the object. */
export function blockerCleared(
	blockers: RelatedObject[],
	changedId: string,
	newStatus: string,
): boolean {
	const changed = blockers.find((b) => b.id === changedId)
	if (!changed || !isClosedStatus(changed.type, newStatus)) return false
	return blockers.every((b) => b.id === changedId || isClosedStatus(b.type, b.status))
}

const REASON_TEXT: Record<DriverWakeReason, string> = {
	child_tasks_closed:
		'Every task under this object has closed, or one of them failed or was discarded.',
	blocker_cleared: 'The last open object that was blocking this one has closed.',
	decision_answered: 'A decision card you posted was answered.',
	decision_expired:
		'A decision card you posted ran out and no answer came. Nothing was sent, spent or moved. Do not ask again. Do one safe step you can undo, or park it with a dated check, or hand it to the Chief of Staff with your recommendation.',
	status_changed: 'Someone else moved this object to a new status.',
	task_ready:
		'This task is ready for you: it was moved to todo, or created as todo, by someone else, or it is due within 24 hours. It is yours to start.',
	step_overdue: 'The next step on this object is overdue.',
	no_next_step: 'This object has no next step.',
	behind_pace: 'This object is behind the pace its target needs.',
	new_evidence: 'Someone else commented, or a new insight arrived, since your last run.',
	floor_reached: 'Your last run was 3 days ago or more.',
	nothing_due: 'Nothing is due on what you drive.',
	drives_open_work: 'You drive something that is still open.',
}

export interface WakePromptInput {
	object: { id: string; type: string; title: string | null; status: string }
	reasons: { reason: DriverWakeReason; changed: (RelatedObject & { title: string | null })[] }[]
	nextStep: { action: string; status: string; dueAt: Date } | null
	/** Behind pace: one line per target under the pace line, with the gap named. */
	gaps?: string[]
	/** Replaces the opening line and the "Why you were woken" list, for a run the platform starts for another reason. */
	headline?: string
}

/** Why a run the platform starts on a task is started: the last run ended with work left. */
export const CONTINUE_REASON_TEXT =
	'Your last session ended with work left on this task. No person asked for this run.'

/** The same line for the object's type: a run continued on a bet says bet. */
export function continueReasonText(type: string): string {
	return type === 'task'
		? CONTINUE_REASON_TEXT
		: CONTINUE_REASON_TEXT.replace('this task', `this ${type}`)
}

/** Only the stored next step and the state of what changed. Nothing is invented for the agent to do. */
export function buildWakePrompt(input: WakePromptInput): string {
	const lines = [
		input.headline ??
			'You are being woken because something you drive changed. No person asked for this run.',
		'',
		`Object you drive: ${input.object.title ?? '(untitled)'} (${input.object.type}, ${input.object.status})`,
		`Object ID: ${input.object.id}`,
		...(input.reasons.length > 0 ? ['', 'Why you were woken:'] : []),
	]
	for (const { reason, changed } of input.reasons) {
		lines.push(`- ${REASON_TEXT[reason]}`)
		if (FOLDED_REASONS.has(reason) && changed.length > 1) {
			lines.push(
				`  ${changed.length} objects you drive changed together${changed.length > MAX_CHANGED_OBJECTS_IN_PROMPT ? ` (the first ${MAX_CHANGED_OBJECTS_IN_PROMPT} are listed)` : ''}. Look at each one.`,
			)
		}
		for (const c of changed.slice(0, MAX_CHANGED_OBJECTS_IN_PROMPT)) {
			lines.push(`  Changed: ${c.title ?? '(untitled)'} (${c.type}, now ${c.status}), ID: ${c.id}`)
		}
	}
	if (input.gaps && input.gaps.length > 0) {
		lines.push('', 'Behind the pace line:', ...input.gaps.map((g) => `- ${g}`))
	}
	if (input.nextStep) {
		lines.push(
			'',
			`Stored next step (${input.nextStep.status}, due ${input.nextStep.dueAt.toISOString()}): ${input.nextStep.action}`,
		)
	}
	lines.push(
		'',
		'Read the object and what changed, then do the next safe step for this outcome and keep its next step current. If the change needs nothing from you, change nothing and end the run.',
	)
	if (input.reasons.some((r) => r.reason === 'task_ready')) {
		lines.push('', ...TASK_READY_RULES)
	}
	return lines.join('\n')
}

/**
 * What an agent does with a task that is ready for it, in order. These are the rules the per-agent
 * "Drive the task" triggers carried, so a task assigned to any agent is handled the same way with
 * no trigger of its own. The double-start guard (`run_already_started`) lives in the service, not here.
 */
const TASK_READY_RULES = [
	'For a task that is ready for you (the object above, and any task listed as Changed), follow these steps in order, once per task:',
	'1. Read the task fresh. If it is no longer at todo, or you are no longer its driver, stop silently on that task.',
	'2. Blocker guard: if any task that blocks it (a blocks edge pointing at it) is not validated, done, discarded or archived, stop silently. It waits on purpose.',
	'3. Parent guard: if its parent is an event in proposed or archived, stop silently.',
	'4. Claim first: set the task to in_progress before you read deeply.',
	'5. Audit first: check what is already done and do only the difference.',
	'6. When done, write the result on the task and move it to in_review if a reviewer is named, otherwise to done. If you are blocked, say on the task what blocks it and who can clear it, and leave it in_progress.',
	'7. Say nothing on success beyond that result.',
]

export interface QueueWakePromptInput {
	items: {
		object: { id: string; type: string; title: string | null; status: string }
		nextStep: { action: string; status: string; dueAt: Date } | null
	}[]
	/** How many are due in all. More than `items.length` when the run was capped. */
	total: number
}

/**
 * One run for everything an agent has due: a line per object with its stored next step, oldest due
 * first. Nothing is invented for the agent to do. The ones left out of a capped list come with the
 * next sweep, an hour on.
 */
export function buildQueueWakePrompt(input: QueueWakePromptInput): string {
	const lines = [
		'You are being woken because the next step on these objects you drive is overdue. No person asked for this run.',
		'',
		`Due now (${input.items.length}${input.total > input.items.length ? ` of ${input.total}, the rest come with the next sweep` : ''}):`,
	]
	for (const { object, nextStep } of input.items) {
		lines.push(
			`- ${object.title ?? '(untitled)'} (${object.type}, ${object.status}), ID: ${object.id}`,
		)
		if (nextStep) {
			lines.push(
				`  Stored next step (${nextStep.status}, due ${nextStep.dueAt.toISOString()}): ${nextStep.action}`,
			)
		}
	}
	lines.push(
		'',
		'Work through them one by one. For each, read the object, do the next safe step, and set its next step again (the date of the next touch). If one needs nothing from you, say why in its next step and move on.',
	)
	return lines.join('\n')
}

// ── Service ────────────────────────────────────────────────────────────────

interface WakeRequest {
	workspaceId: string
	driverId: string
	objectId: string
	reason: DriverWakeReason
	changedObjectId: string
	/** When the change happened. A run another mechanism started for it can be no older than this. */
	changedAt: Date
}

/**
 * What the wake transaction came to: another server already woke the driver for this change
 * (nothing to report), dropped with a reason, or a session started for `fresh` reasons.
 */
type WakeAttempt =
	| { peerWoke: true }
	| { dropped: DriverWakeDropReason }
	| { started: Awaited<ReturnType<typeof startSession>>; fresh: DriverWakeReason[] }

interface Held {
	workspaceId: string
	driverId: string
	objectId: string
	since: Date
	reasons: Map<DriverWakeReason, Set<string>>
	timer: NodeJS.Timeout | null
}

/** What the waker hands a run that has just ended to, so the platform can decide whether to start the next one. */
export interface SessionEndListener {
	scheduleDecision(sessionId: string): void
}

export interface DriverWakerOptions {
	settleMs?: number
	decisionScanIntervalMs?: number
	now?: () => Date
	/** Told about every run that ends as completed or timed out (see services/session-continuation.ts). */
	sessionEnd?: SessionEndListener
}

const keyOf = (driverId: string, objectId: string) => `${driverId}:${objectId}`

export class DriverWaker {
	private handler: ((event: PgEvent) => void) | null = null
	private scanTimer: NodeJS.Timeout | null = null
	private held = new Map<string, Held>()
	/** Sessions whose outcome was sent. A stop can report an end twice. */
	private reported = new Set<string>()
	private lastDecisionScan: Date
	private settleMs: number
	private scanIntervalMs: number
	private now: () => Date
	private sessionEnd: SessionEndListener | null

	constructor(
		private db: Database,
		private bridge: PgNotifyBridge,
		opts: DriverWakerOptions = {},
	) {
		this.sessionEnd = opts.sessionEnd ?? null
		this.settleMs = opts.settleMs ?? SETTLE_MS
		this.scanIntervalMs = opts.decisionScanIntervalMs ?? DECISION_SCAN_INTERVAL_MS
		this.now = opts.now ?? (() => new Date())
		this.lastDecisionScan = new Date(this.now().getTime() - DECISION_SCAN_FIRST_LOOKBACK_MS)
	}

	start(): void {
		if (this.handler) return
		this.handler = (event: PgEvent) => {
			const run =
				event.action === 'status_changed'
					? this.onStatusChanged(event)
					: event.action === 'created' && event.entity_type === 'task'
						? this.onTaskCreated(event)
						: event.entity_type === 'session' && SESSION_END_ACTIONS.has(event.action)
							? this.onSessionEnded(event)
							: null
			run?.catch((err) =>
				logger.error('Driver wake handling failed', {
					eventId: event.event_id,
					error: err instanceof Error ? err.message : String(err),
				}),
			)
		}
		this.bridge.on('event', this.handler)
		this.scanTimer = setInterval(() => {
			this.scanExpiredDecisions().catch((err) =>
				logger.error('Driver wake decision scan failed', { error: String(err) }),
			)
		}, this.scanIntervalMs)
		this.scanTimer.unref?.()
		logger.info('Driver waker started')
	}

	stop(): void {
		if (this.handler) {
			this.bridge.off('event', this.handler)
			this.handler = null
		}
		if (this.scanTimer) clearInterval(this.scanTimer)
		this.scanTimer = null
		for (const held of this.held.values()) if (held.timer) clearTimeout(held.timer)
		this.held.clear()
	}

	// ── Finding what to wake ────────────────────────────────────────────────

	async onStatusChanged(event: PgEvent): Promise<void> {
		const [row] = await this.db
			.select({ data: events.data, createdAt: events.createdAt })
			.from(events)
			.where(eq(events.id, Number(event.event_id)))
			.limit(1)
		const change = readChanges(row?.data)?.find((c) => c.field === 'status')
		if (!change || typeof change.new !== 'string') return
		const newStatus = change.new
		const changedAt = row?.createdAt ?? this.now()

		const [obj] = await this.db
			.select({
				id: objects.id,
				type: objects.type,
				workspaceId: objects.workspaceId,
				driver: objects.driver,
			})
			.from(objects)
			.where(eq(objects.id, event.entity_id))
			.limit(1)
		if (!obj || obj.workspaceId !== event.workspace_id) return

		const requests: WakeRequest[] = []
		const add = (target: { id: string; driver: string | null }, reason: DriverWakeReason) => {
			if (!target.driver || target.driver === event.actor_id) return
			requests.push({
				workspaceId: obj.workspaceId,
				driverId: target.driver,
				objectId: target.id,
				reason,
				changedObjectId: obj.id,
				changedAt,
			})
		}

		// A task moved to todo is ready for its owner: that is its own reason, not a plain status change.
		if (isTaskReady(obj.type, newStatus)) add(obj, 'task_ready')
		else if (!isClosedStatus(obj.type, newStatus) && wakesOnPlainStatusChange(obj.type))
			add(obj, 'status_changed')

		if (isClosedStatus(obj.type, newStatus) || isFailedOrDiscarded(newStatus)) {
			for (const parent of await this.related(obj.id, 'parents', 'breaks_into')) {
				if (isClosedStatus(parent.type, parent.status)) continue
				const children = await this.related(parent.id, 'children', 'breaks_into')
				if (childrenWakeParent(children, obj.id, newStatus)) add(parent, 'child_tasks_closed')
			}
		}
		if (isClosedStatus(obj.type, newStatus)) {
			for (const blocked of await this.related(obj.id, 'children', 'blocks')) {
				if (isClosedStatus(blocked.type, blocked.status)) continue
				const blockers = await this.related(blocked.id, 'parents', 'blocks')
				if (blockerCleared(blockers, obj.id, newStatus)) add(blocked, 'blocker_cleared')
			}
		}

		const agents = await this.agentIds(requests.map((r) => r.driverId))
		for (const r of requests) if (agents.has(r.driverId)) this.hold(r)
	}

	/**
	 * A task created at todo by someone other than its owner. A created event is not a status
	 * change, so the status handler never sees it.
	 */
	async onTaskCreated(event: PgEvent): Promise<void> {
		const [row] = await this.db
			.select({ data: events.data, createdAt: events.createdAt })
			.from(events)
			.where(eq(events.id, Number(event.event_id)))
			.limit(1)
		const created = row?.data as { status?: unknown; driver?: unknown } | null | undefined
		if (!created || !isTaskReady('task', String(created.status))) return

		// The row, not the event, says who owns it now: the event carries the row as it was created.
		const [task] = await this.db
			.select({
				id: objects.id,
				workspaceId: objects.workspaceId,
				type: objects.type,
				driver: objects.driver,
			})
			.from(objects)
			.where(eq(objects.id, event.entity_id))
			.limit(1)
		if (!task || task.workspaceId !== event.workspace_id || !task.driver) return
		if (task.driver === event.actor_id) return
		if (!(await this.agentIds([task.driver])).has(task.driver)) return
		this.hold({
			workspaceId: task.workspaceId,
			driverId: task.driver,
			objectId: task.id,
			reason: 'task_ready',
			changedObjectId: task.id,
			changedAt: row?.createdAt ?? this.now(),
		})
	}

	/**
	 * Objects joined to `id` by an edge of `type`. `children`: id is the source. `parents`: id is
	 * the target. Each row carries the driver, for the caller that needs it.
	 */
	private async related(
		id: string,
		direction: 'children' | 'parents',
		type: 'breaks_into' | 'blocks',
	): Promise<(RelatedObject & { driver: string | null })[]> {
		const [from, to] =
			direction === 'children'
				? [relationships.sourceId, relationships.targetId]
				: [relationships.targetId, relationships.sourceId]
		return this.db
			.select({
				id: objects.id,
				type: objects.type,
				status: objects.status,
				driver: objects.driver,
			})
			.from(relationships)
			.innerJoin(objects, eq(objects.id, to))
			.where(
				and(
					openLinks,
					eq(from, id),
					eq(relationships.type, type),
					eq(relationships.sourceType, 'object'),
					eq(relationships.targetType, 'object'),
				),
			)
	}

	private async agentIds(ids: string[]): Promise<Set<string>> {
		if (ids.length === 0) return new Set()
		const rows = await this.db
			.select({ id: actors.id })
			.from(actors)
			.where(and(inArray(actors.id, ids), eq(actors.type, 'agent')))
		return new Set(rows.map((r) => r.id))
	}

	/** Cards the driver posted that ran out with no answer since the last look. */
	async scanExpiredDecisions(): Promise<void> {
		const now = this.now()
		const from = this.lastDecisionScan
		this.lastDecisionScan = now
		const rows = await this.db
			.select({
				id: events.id,
				workspaceId: events.workspaceId,
				actorId: events.actorId,
				entityId: events.entityId,
				data: events.data,
			})
			.from(events)
			.where(
				and(
					eq(events.action, 'commented'),
					eq(events.entityType, 'object'),
					gte(events.createdAt, new Date(now.getTime() - DECISION_CARD_MAX_AGE_MS)),
					sql`${events.data}->'decision'->>'expires_at' IS NOT NULL`,
				),
			)
		for (const row of rows) {
			const decision = parseCommentDecision((row.data as { decision?: unknown } | null)?.decision)
			if (!decision?.expires_at || !isDecisionExpired(decision, now)) continue
			if (new Date(decision.expires_at).getTime() <= from.getTime()) continue
			// A card with a default on silence is carried out by DecisionDefaultWake, which names the
			// default. Waking the driver here too would start two runs for one card.
			if (findDefaultOnSilenceOption(decision)) continue
			await this.requestForExpiredCard({ ...row, id: Number(row.id) })
		}
	}

	private async requestForExpiredCard(card: {
		id: number
		workspaceId: string
		actorId: string
		entityId: string
	}): Promise<void> {
		const [obj] = await this.db
			.select({
				id: objects.id,
				type: objects.type,
				status: objects.status,
			})
			.from(objects)
			.where(eq(objects.id, card.entityId))
			.limit(1)
		// The writer is told, whoever drives the object. An object that is closed needs nothing.
		if (!obj || isClosedStatus(obj.type, obj.status)) return
		if (!(await this.agentIds([card.actorId])).has(card.actorId)) return

		const [withdrawn] = await this.db
			.select({ id: forYouWithdrawals.sourceCommentId })
			.from(forYouWithdrawals)
			.where(eq(forYouWithdrawals.sourceCommentId, card.id))
			.limit(1)
		if (withdrawn) return
		// A person commenting after the card counts as an answer. Another agent's comment does not:
		// on a busy object that would hide almost every lapse.
		const [answer] = await this.db
			.select({ id: events.id })
			.from(events)
			.innerJoin(actors, eq(actors.id, events.actorId))
			.where(
				and(
					eq(events.entityId, card.entityId),
					eq(events.action, 'commented'),
					gt(events.id, card.id),
					eq(actors.type, 'human'),
				),
			)
			.limit(1)
		if (answer) return

		// Claim the card once. Inserting its row in for_you_withdrawals is the claim (the key is the
		// card), so with several server instances, or a second scan, only one wakes the driver for it.
		// The card is already hidden at its deadline, so the row changes nothing a person sees.
		const [claim] = await this.db
			.insert(forYouWithdrawals)
			.values({
				sourceCommentId: card.id,
				workspaceId: card.workspaceId,
				withdrawnBy: card.actorId,
				reason: 'Deadline passed with no answer, the writer was woken once',
			})
			.onConflictDoNothing()
			.returning({ id: forYouWithdrawals.sourceCommentId })
		if (!claim) return

		// The card keeps that it ended with no answer.
		await recordCardEnd(this.db, { cardEventId: card.id, via: 'lapsed' }).catch((err) =>
			logger.warn('Could not mark a lapsed card', { card_id: card.id, error: String(err) }),
		)

		this.hold({
			workspaceId: card.workspaceId,
			driverId: card.actorId,
			objectId: obj.id,
			reason: 'decision_expired',
			changedObjectId: obj.id,
			changedAt: this.now(),
		})
	}

	// ── Holding and merging ─────────────────────────────────────────────────

	/**
	 * The held wake a new one folds into: another object of the same driver already waiting to settle
	 * for the same reason. Null when there is none, or the reason stays per object.
	 */
	private foldTarget(req: WakeRequest): string | null {
		if (!FOLDED_REASONS.has(req.reason)) return null
		for (const [key, held] of this.held) {
			if (
				held.workspaceId === req.workspaceId &&
				held.driverId === req.driverId &&
				held.reasons.has(req.reason)
			)
				return key
		}
		return null
	}

	private hold(req: WakeRequest): void {
		const own = keyOf(req.driverId, req.objectId)
		const key = this.held.has(own) ? own : (this.foldTarget(req) ?? own)
		let held = this.held.get(key)
		if (!held) {
			held = {
				workspaceId: req.workspaceId,
				driverId: req.driverId,
				objectId: req.objectId,
				since: req.changedAt,
				reasons: new Map(),
				timer: null,
			}
			this.held.set(key, held)
		}
		if (req.changedAt < held.since) held.since = req.changedAt
		const changed = held.reasons.get(req.reason) ?? new Set<string>()
		changed.add(req.changedObjectId)
		held.reasons.set(req.reason, changed)
		if (!held.timer) {
			held.timer = setTimeout(() => {
				this.flush(key).catch((err) =>
					logger.error('Driver wake failed', { key, error: String(err) }),
				)
			}, this.settleMs)
			held.timer.unref?.()
		}
	}

	/** Starts the merged wake for one driver and object, unless a run of the driver is on the object. */
	async flush(key: string): Promise<void> {
		const held = this.held.get(key)
		if (!held) return
		held.timer = null
		// Kept until that run ends: onSessionEnded() flushes it then.
		if (await this.liveRunOn(held)) return
		this.held.delete(key)
		await this.wake(held)
	}

	private async liveRunOn(held: Held): Promise<boolean> {
		const [row] = await this.db
			.select({ id: sessions.id })
			.from(sessions)
			.where(
				and(
					eq(sessions.workspaceId, held.workspaceId),
					eq(sessions.actorId, held.driverId),
					eq(sessions.initiatedFromObjectId, held.objectId),
					notInArray(sessions.status, [...TERMINAL_STATUSES]),
					sql`${sessions.completedAt} IS NULL`,
				),
			)
			.limit(1)
		return !!row
	}

	/** The type of the object a wake is about, for the analytics event. Null when it is gone. */
	private async objectTypeOf(objectId: string | null): Promise<string | null> {
		if (!objectId) return null
		const [row] = await this.db
			.select({ type: objects.type })
			.from(objects)
			.where(eq(objects.id, objectId))
			.limit(1)
		return row?.type ?? null
	}

	private async drop(held: Held, reasons: DriverWakeReason[], why: DriverWakeDropReason) {
		logger.info('Driver wake dropped', {
			workspace_id: held.workspaceId,
			agent_id: held.driverId,
			object_id: held.objectId,
			reasons,
			why,
		})
		const objectType = await this.objectTypeOf(held.objectId)
		for (const reason of reasons) {
			await trackDriverWoken({
				workspaceId: held.workspaceId,
				agentId: held.driverId,
				source: 'state_change',
				reason,
				outcome: 'dropped_other_mechanism',
				dropReason: why,
				objectType,
				objectId: held.objectId,
			})
		}
	}

	private async wake(held: Held): Promise<void> {
		const reasons = [...held.reasons.keys()]
		if (await isActorHumanPaused(this.db, held.driverId)) return this.drop(held, reasons, 'paused')

		const [object] = await this.db
			.select({ id: objects.id, type: objects.type, title: objects.title, status: objects.status })
			.from(objects)
			.where(eq(objects.id, held.objectId))
			.limit(1)
		if (!object || isClosedStatus(object.type, object.status)) return
		// The owner (or a trigger) already started the task while the wake settled.
		if (reasons.every((r) => r === 'task_ready') && object.status !== TASK_READY_STATUS) return

		const changedIds = [...new Set([...held.reasons.values()].flatMap((s) => [...s]))]
		const changedRows = await this.db
			.select({ id: objects.id, type: objects.type, status: objects.status, title: objects.title })
			.from(objects)
			.where(inArray(objects.id, changedIds))
		const nextStep = await getLiveNextStep(this.db, held.objectId)

		const handle: WakeAttempt = await this.db
			.transaction(async (tx): Promise<WakeAttempt> => {
				// Every server sees the same change and holds the same wake. They queue on this lock, so
				// whoever comes second finds what the first one did.
				await tx.execute(
					sql`SELECT pg_advisory_xact_lock(hashtext(${`driver-wake:${held.driverId}:${held.objectId}`}))`,
				)

				// Another server woke the driver for this change while we waited. Nothing to report: the
				// wake happened, and a dropped event here would count one wake twice.
				if (await this.wokeSince(tx, held, reasons, held.since)) return { peerWoke: true }

				// A run the driver already has on the object since the change: an event trigger or the
				// comment dispatcher got there first.
				const [existing] = await tx
					.select({ id: sessions.id })
					.from(sessions)
					.where(
						and(
							eq(sessions.workspaceId, held.workspaceId),
							eq(sessions.actorId, held.driverId),
							eq(sessions.initiatedFromObjectId, held.objectId),
							gte(sessions.createdAt, held.since),
						),
					)
					.limit(1)
				if (existing) return { dropped: 'run_already_started' }

				const windowStart = new Date(this.now().getTime() - WAKE_WINDOW_MS)
				const fresh: DriverWakeReason[] = []
				for (const reason of reasons) {
					if (!(await this.wokeSince(tx, held, [reason], windowStart))) fresh.push(reason)
				}
				if (fresh.length === 0) return { dropped: 'rate_limited' }

				const started = await startSession({
					workspaceId: held.workspaceId,
					actorId: held.driverId,
					callerKind: 'internal',
					actionPrompt: buildWakePrompt({
						object,
						reasons: fresh.map((reason) => ({
							reason,
							changed: changedRows.filter((c) => held.reasons.get(reason)?.has(c.id)),
						})),
						nextStep: nextStep
							? { action: nextStep.action, status: nextStep.status, dueAt: nextStep.dueAt }
							: null,
					}),
					config: {
						start_reason: 'driver_wake',
						driver_wake: {
							source: 'state_change',
							reasons: fresh,
							changed_object_ids: changedIds,
						},
					},
					createdBy: held.driverId,
					initiatedFromObjectId: held.objectId,
				})
				for (const reason of fresh) {
					await tx.insert(events).values({
						workspaceId: held.workspaceId,
						actorId: held.driverId,
						action: DRIVER_WOKEN_ACTION,
						entityType: 'session',
						entityId: started.sessionId,
						data: { object_id: held.objectId, reason },
					})
				}
				return { started, fresh }
			})
			.catch((err): WakeAttempt => {
				if (err instanceof SessionNotAdmittedError) return { dropped: 'not_admitted' }
				throw err
			})

		if ('peerWoke' in handle) return
		if ('dropped' in handle) return this.drop(held, reasons, handle.dropped)

		// The session is the object's live one, as the task restarter links it.
		await this.db
			.update(objects)
			.set({ activeSessionId: handle.started.sessionId, updatedAt: this.now() })
			.where(and(eq(objects.id, held.objectId), sql`${objects.activeSessionId} IS NULL`))
		const rateLimited = reasons.filter((r) => !handle.fresh.includes(r))
		if (rateLimited.length > 0) await this.drop(held, rateLimited, 'rate_limited')
	}

	/**
	 * Whether the driver was woken on the object for any of `reasons` since `after`. Two records
	 * say yes: the driver_woken row, and the session itself, which carries the reasons in its config.
	 * The session is written by startSession in one step, so a wake whose row failed to save still
	 * counts, and a start that threw (nothing written) counts for nothing. For the reasons that fold,
	 * a session that lists the object among its changed objects counts as well as one started on it.
	 */
	private async wokeSince(
		db: Database | Transaction,
		held: Held,
		reasons: DriverWakeReason[],
		after: Date,
	): Promise<boolean> {
		const [row] = await db
			.select({ id: events.id })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, held.workspaceId),
					eq(events.actorId, held.driverId),
					eq(events.action, DRIVER_WOKEN_ACTION),
					gte(events.createdAt, after),
					sql`${events.data}->>'object_id' = ${held.objectId}`,
					inArray(sql`${events.data}->>'reason'`, reasons),
				),
			)
			.limit(1)
		if (row) return true
		const config = sql`(${sessions.config})::jsonb->'driver_wake'`
		const onObject = eq(sessions.initiatedFromObjectId, held.objectId)
		// A session that folded this object in lists it among its changed objects.
		const listsObject = sql`${config}->'changed_object_ids' @> ${JSON.stringify([held.objectId])}::jsonb`
		const [session] = await db
			.select({ id: sessions.id })
			.from(sessions)
			.where(
				and(
					eq(sessions.workspaceId, held.workspaceId),
					eq(sessions.actorId, held.driverId),
					gte(sessions.createdAt, after),
					or(
						...reasons.map(
							(r) =>
								sql`${config}->'reasons' @> ${JSON.stringify([r])}::jsonb AND (${FOLDED_REASONS.has(r) ? or(onObject, listsObject) : onObject})`,
						),
					),
				),
			)
			.limit(1)
		return !!session
	}

	// ── When a run ends ─────────────────────────────────────────────────────

	async onSessionEnded(event: PgEvent): Promise<void> {
		// A failed run is the retry scheduler's, a stopped one was stopped on purpose.
		if (event.action === 'session_completed' || event.action === 'session_timeout') {
			this.sessionEnd?.scheduleDecision(event.entity_id)
		}
		const [session] = await this.db
			.select({
				id: sessions.id,
				workspaceId: sessions.workspaceId,
				actorId: sessions.actorId,
				objectId: sessions.initiatedFromObjectId,
				config: sessions.config,
				createdAt: sessions.createdAt,
				startedAt: sessions.startedAt,
			})
			.from(sessions)
			.where(eq(sessions.id, event.entity_id))
			.limit(1)
		if (!session) return

		// Runs the sweep and the heartbeat pre-check started carry the same marker, with their source.
		const wake = (
			session.config as {
				driver_wake?: {
					reasons?: unknown
					source?: unknown
					object?: { type?: unknown; id?: unknown } | null
				}
			} | null
		)?.driver_wake
		if (wake && Array.isArray(wake.reasons) && !this.reported.has(session.id)) {
			this.reported.add(session.id)
			if (this.reported.size > 500)
				this.reported.delete(this.reported.values().next().value as string)
			await this.reportOutcome(
				session,
				wake.reasons as DriverWakeReason[],
				wake.source === 'sweep' || wake.source === 'heartbeat' ? wake.source : 'state_change',
				// A heartbeat has no object of its own; it names the open one it ran for.
				typeof wake.object?.type === 'string' && typeof wake.object?.id === 'string'
					? { type: wake.object.type, id: wake.object.id }
					: null,
			)
		}

		// Wakes that were kept while this run was on the object go out as one session now.
		if (session.objectId) {
			const key = keyOf(session.actorId, session.objectId)
			if (this.held.has(key)) await this.flush(key)
		}
	}

	/**
	 * Did the run act? Any event the agent wrote on the object during the run says yes. A run with
	 * no object (a heartbeat) counts the agent's own writes anywhere in the workspace.
	 */
	private async reportOutcome(
		session: {
			id: string
			workspaceId: string
			actorId: string
			objectId: string | null
			createdAt: Date | null
			startedAt: Date | null
		},
		reasons: DriverWakeReason[],
		source: DriverWakeSource,
		wakeObject: { type: string; id: string } | null,
	): Promise<void> {
		const from = session.startedAt ?? session.createdAt ?? new Date(0)
		const [changed] = await this.db
			.select({ id: events.id })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, session.workspaceId),
					eq(events.actorId, session.actorId),
					gte(events.createdAt, from),
					session.objectId
						? and(
								eq(events.entityId, session.objectId),
								notInArray(events.action, GATE_BOOKKEEPING_ACTIONS),
							)
						: inArray(events.action, HEARTBEAT_WORK_ACTIONS),
				),
			)
			.limit(1)
		const objectType = await this.objectTypeOf(session.objectId)
		for (const reason of reasons) {
			await trackDriverWoken({
				workspaceId: session.workspaceId,
				agentId: session.actorId,
				source,
				reason,
				outcome: changed ? 'changed_something' : 'changed_nothing',
				// A heartbeat has no object of its own; it names the open one it ran for.
				objectType: wakeObject?.type ?? objectType,
				objectId: wakeObject?.id ?? session.objectId,
			})
		}
	}
}
