/**
 * work-budget.ts — a spending limit per piece of work (bet "Judge and budget per attempt", task
 * "Stop spending when the budget is hit").
 *
 * One piece of work is one claim key (`<agent>:<object>`, see claimKeysFor in work-service.ts).
 * Attempts and tokens are counted across every session linked to a work item with that claim key,
 * from the token columns the sessions already carry (the same sum the daily agent budget uses), so
 * there is no second counter.
 *
 *   soft line: one `work_budget_hit` event (severity soft), once per window.
 *   hard line: with `work_judge` at enforce, the next self-started run is refused by the start gate
 *   with refusal `budget`, a blocked work item (blocked_reason budget) holds the claim, and one
 *   comment with a decision goes on the object. With `work_judge` off or shadow the hit is counted
 *   and logged and nothing is blocked. Nothing running is ever killed.
 *
 * A window opens again (counters start from zero) when a person answers "Allow one more window" on
 * the card, or comments on the object and mentions the assignee after the block, or when
 * BUDGET_RESET_AFTER_MS has passed. A reply that picks "Leave it stopped" and an agent comment
 * never open it. The window start is the closed_at of the newest budget item for the claim, so
 * there is no extra state to keep.
 *
 * The lines are tokens only (the CTO confirmed 1.4 and 2 million, 23 Dec 2026): keep them as
 * constants. Sessions store no turn count and attempts have no line of their own, so attempts are
 * counted and logged on the event but never trip a line.
 *
 * Only enforce refuses or holds anything. Turning work_judge to off or shadow releases a block that
 * is already there, so a switch back never leaves an agent stopped.
 */
import type { Database } from '@maskin/db'
import { events, actors, sessions, workItemClaims, workItems, workspaces } from '@maskin/db/schema'
import { and, desc, eq, gte, isNotNull, or, sql } from 'drizzle-orm'
import { capturePosthogEvent } from '../lib/analytics/posthog'
import { postComment } from '../lib/comments'
import { recordEvent } from '../lib/events/record-event'
import { logger } from '../lib/logger'
import { type WorkJudgeMode, readWorkJudgeMode } from './work-judge'

export const WORK_BUDGET_HIT_EVENT = 'work_budget_hit'
export const BUDGET_BLOCK_REASON = 'budget'

// The budget card and its two answers. A person's tap posts a reply whose text is the option label,
// under the card (parent_event_id), with no mention. The unblock rule reads that back by label.
export const BUDGET_CARD_TITLE = 'Let this work keep spending?'
export const BUDGET_KEEP_LABEL = 'Leave it stopped'
export const BUDGET_ALLOW_LABEL = 'Allow one more window'

export const BUDGET_SOFT_TOKENS = 1_400_000
export const BUDGET_HARD_TOKENS = 2_000_000
/** A blocked item opens its next window by itself after this long. */
export const BUDGET_RESET_AFTER_MS = 24 * 60 * 60_000

// ── Pure decisions ─────────────────────────────────────────────────────────

export type BudgetSeverity = 'none' | 'soft' | 'hard'

export interface BudgetUsage {
	attempts: number
	tokens: number
}

export function budgetSeverity(usage: BudgetUsage): BudgetSeverity {
	if (usage.tokens >= BUDGET_HARD_TOKENS) return 'hard'
	if (usage.tokens >= BUDGET_SOFT_TOKENS) return 'soft'
	return 'none'
}

/** The key of one piece of work, or null when the start has no object (no budget then). */
export function budgetClaimKey(actorId: string, objectId: string | null): string | null {
	return objectId ? `${actorId}:${objectId}` : null
}

export type BudgetAnswer = 'keep' | 'allow' | null

/**
 * Which answer of the budget card a reply gives: its text must be exactly one of the two option
 * labels and the comment it answers must be a budget card. Anything else is not an answer.
 */
export function readBudgetAnswer(content: unknown, card: unknown): BudgetAnswer {
	const title = (card as { decision?: { title?: unknown } } | null | undefined)?.decision?.title
	if (title !== BUDGET_CARD_TITLE || typeof content !== 'string') return null
	const text = content.trim()
	if (text === BUDGET_KEEP_LABEL) return 'keep'
	if (text === BUDGET_ALLOW_LABEL) return 'allow'
	return null
}

// ── Reads ──────────────────────────────────────────────────────────────────

/** Attempts (sessions) and tokens of every run on this claim key since the window opened. */
export async function readBudgetUsage(
	db: Database,
	params: { workspaceId: string; claimKey: string; objectId: string; windowStart: Date },
): Promise<BudgetUsage> {
	const [row] = await db
		.select({
			attempts: sql<string>`count(*)`,
			tokens: sql<string>`coalesce(sum(coalesce(${sessions.inputTokens}, 0) + coalesce(${sessions.outputTokens}, 0) + coalesce(${sessions.cacheCreationInputTokens}, 0)), 0)`,
		})
		.from(sessions)
		.innerJoin(workItems, eq(workItems.id, sessions.workItemId))
		.where(
			and(
				eq(workItems.objectId, params.objectId),
				eq(workItems.workspaceId, params.workspaceId),
				eq(workItems.claimKey, params.claimKey),
				gte(sessions.createdAt, params.windowStart),
			),
		)
	return { attempts: Number(row?.attempts ?? 0), tokens: Number(row?.tokens ?? 0) }
}

interface BudgetItem {
	id: string
	state: string
	createdAt: Date
	closedAt: Date | null
	deferredUntil: Date | null
}

async function readNewestBudgetItem(
	db: Database,
	workspaceId: string,
	objectId: string,
	claimKey: string,
): Promise<BudgetItem | null> {
	const [row] = await db
		.select({
			id: workItems.id,
			state: workItems.state,
			createdAt: workItems.createdAt,
			closedAt: workItems.closedAt,
			deferredUntil: workItems.deferredUntil,
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.objectId, objectId),
				eq(workItems.workspaceId, workspaceId),
				eq(workItems.claimKey, claimKey),
				eq(workItems.blockedReason, BUDGET_BLOCK_REASON),
			),
		)
		.orderBy(desc(workItems.createdAt))
		.limit(1)
	return row ?? null
}

/**
 * The time of the first comment by a person that lifts the block, after the block. Three rules:
 * a reply that picks "Leave it stopped" on the budget card never lifts it, even when it mentions
 * the assignee; a reply that picks "Allow one more window" lifts it (a tap carries no mention);
 * any other comment by a person that mentions the assignee lifts it. An agent comment never does:
 * the author must be a human actor.
 */
async function readHumanUnblockAt(
	db: Database,
	params: { workspaceId: string; objectId: string; assigneeId: string; since: Date },
): Promise<Date | null> {
	const rows = await db
		.select({ createdAt: events.createdAt, data: events.data })
		.from(events)
		.innerJoin(actors, eq(actors.id, events.actorId))
		.where(
			and(
				eq(events.workspaceId, params.workspaceId),
				eq(events.entityType, 'object'),
				eq(events.entityId, params.objectId),
				eq(events.action, 'commented'),
				eq(actors.type, 'human'),
				gte(events.createdAt, params.since),
				or(
					sql`${events.data}->'mentions' @> ${JSON.stringify([params.assigneeId])}::jsonb`,
					sql`${events.data}->>'content' = ${BUDGET_ALLOW_LABEL}`,
				),
			),
		)
		.orderBy(events.createdAt)
		.limit(50)

	for (const row of rows) {
		const data = (row.data ?? {}) as {
			content?: unknown
			mentions?: unknown
			parentEventId?: unknown
		}
		const answer = await readAnswerToBudgetCard(db, params, data)
		if (answer?.answer === 'keep') continue
		if (answer?.answer === 'allow') {
			// An answer to a card from an earlier window does not open this one.
			if (answer.cardCreatedAt >= params.since) return row.createdAt
			continue
		}
		const mentioned =
			Array.isArray(data.mentions) && (data.mentions as unknown[]).includes(params.assigneeId)
		if (mentioned) return row.createdAt
	}
	return null
}

/** The budget-card answer a comment gives, read from the card it replies to; null if none. */
async function readAnswerToBudgetCard(
	db: Database,
	params: { workspaceId: string; objectId: string },
	data: { content?: unknown; parentEventId?: unknown },
): Promise<{ answer: 'keep' | 'allow'; cardCreatedAt: Date } | null> {
	const parentId = Number(data.parentEventId)
	if (!Number.isFinite(parentId)) return null
	const [card] = await db
		.select({ data: events.data, createdAt: events.createdAt })
		.from(events)
		.where(
			and(
				eq(events.id, parentId),
				eq(events.workspaceId, params.workspaceId),
				eq(events.entityId, params.objectId),
				eq(events.action, 'commented'),
			),
		)
		.limit(1)
	const answer = card ? readBudgetAnswer(data.content, card.data) : null
	return card && answer ? { answer, cardCreatedAt: card.createdAt ?? new Date(0) } : null
}

async function readWindowStart(
	db: Database,
	workspaceId: string,
	objectId: string,
	claimKey: string,
): Promise<Date> {
	const [row] = await db
		.select({ closedAt: workItems.closedAt })
		.from(workItems)
		.where(
			and(
				eq(workItems.objectId, objectId),
				eq(workItems.workspaceId, workspaceId),
				eq(workItems.claimKey, claimKey),
				eq(workItems.blockedReason, BUDGET_BLOCK_REASON),
				isNotNull(workItems.closedAt),
			),
		)
		.orderBy(desc(workItems.closedAt))
		.limit(1)
	return row?.closedAt ?? new Date(0)
}

// ── The check ──────────────────────────────────────────────────────────────

export interface BudgetCheckInput {
	workspaceId: string
	actorId: string
	objectId: string | null
}

export interface BudgetRefusal {
	claimKey: string
	severity: 'hard'
	usage: BudgetUsage
}

/**
 * Called by the start gate for a self-started run. Returns a refusal when the next start must be
 * refused (enforce only); returns null otherwise, after counting and logging. Never throws: a bug
 * here must not stop work.
 */
export async function checkWorkBudget(
	db: Database,
	input: BudgetCheckInput,
	now: Date = new Date(),
): Promise<BudgetRefusal | null> {
	try {
		const claimKey = budgetClaimKey(input.actorId, input.objectId)
		if (!claimKey || !input.objectId) return null
		const [ws] = await db
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, input.workspaceId))
			.limit(1)
		const mode = readWorkJudgeMode(ws?.settings)

		const objectId = input.objectId
		const newest = await readNewestBudgetItem(db, input.workspaceId, objectId, claimKey)
		if (newest && newest.state === 'blocked') {
			if (mode !== 'enforce') {
				// The judge was turned off or put in shadow: a block that is still there is released.
				await closeBlockedItem(db, input, newest, now, {
					openedAt: now,
					reasonCode: 'budget_judge_not_enforcing',
				})
			} else {
				const unblockAt = await openWindowIfDue(db, input, newest, now)
				if (!unblockAt) {
					const usage = await readBudgetUsage(db, {
						workspaceId: input.workspaceId,
						claimKey,
						objectId,
						windowStart: newest.createdAt,
					})
					return { claimKey, severity: 'hard', usage }
				}
			}
		}

		const windowStart = await readWindowStart(db, input.workspaceId, objectId, claimKey)
		const usage = await readBudgetUsage(db, {
			workspaceId: input.workspaceId,
			claimKey,
			objectId,
			windowStart,
		})
		const severity = budgetSeverity(usage)
		if (severity === 'none') return null

		await recordBudgetHit(db, input, { claimKey, severity, usage, mode, windowStart })
		if (severity === 'soft' || mode !== 'enforce') return null

		// The block follows from there being no blocked item in this window, not from the event being
		// new: a hit written in shadow, or a block write that failed once, is picked up here.
		await blockForBudget(db, input, { claimKey, usage, now, windowStart })
		return { claimKey, severity: 'hard', usage }
	} catch (err) {
		logger.error('work.budget_check_failed', {
			workspaceId: input.workspaceId,
			actorId: input.actorId,
			objectId: input.objectId,
			error: String(err),
		})
		return null
	}
}

/**
 * A blocked budget item is lifted by a person's answer or comment (see readHumanUnblockAt), or by time.
 * Lifting closes the item (state cancelled, claim released) and stamps closed_at, which is where
 * the next window starts. Returns the time the window opened, or null when it is still blocked.
 */
async function openWindowIfDue(
	db: Database,
	input: BudgetCheckInput,
	item: BudgetItem,
	now: Date,
): Promise<Date | null> {
	if (!input.objectId) return null
	const humanAt = await readHumanUnblockAt(db, {
		workspaceId: input.workspaceId,
		objectId: input.objectId,
		assigneeId: input.actorId,
		since: item.createdAt,
	})
	const resetAt = item.deferredUntil
	const timeUp = resetAt !== null && resetAt <= now
	if (!humanAt && !timeUp) return null
	const openedAt = humanAt ?? (resetAt as Date)
	await closeBlockedItem(db, input, item, now, {
		openedAt,
		reasonCode: humanAt ? 'budget_unblocked_by_person' : 'budget_window_reset',
	})
	return openedAt
}

/** Cancels a blocked budget item and frees its claim. closed_at is where the next window starts. */
async function closeBlockedItem(
	db: Database,
	input: BudgetCheckInput,
	item: BudgetItem,
	now: Date,
	how: { openedAt: Date; reasonCode: string },
): Promise<void> {
	await db.transaction(async (tx) => {
		await tx
			.update(workItems)
			.set({
				state: 'cancelled',
				closedAt: how.openedAt,
				updatedAt: now,
				lastOutcome: {
					status: 'user_stopped',
					reason_code: how.reasonCode,
					human_message: null,
					summary: 'The budget window opened again',
					reported_by: 'platform',
				},
			})
			.where(and(eq(workItems.id, item.id), eq(workItems.state, 'blocked')))
		await tx.delete(workItemClaims).where(eq(workItemClaims.workItemId, item.id))
	})
	logger.info('work.budget_window_opened', {
		workspaceId: input.workspaceId,
		workItemId: item.id,
		reason: how.reasonCode,
	})
}

/** Writes the event once per window and severity. */
async function recordBudgetHit(
	db: Database,
	input: BudgetCheckInput,
	hit: {
		claimKey: string
		severity: 'soft' | 'hard'
		usage: BudgetUsage
		mode: WorkJudgeMode
		windowStart: Date
	},
): Promise<void> {
	if (!input.objectId) return
	const dedupeKey = `${hit.claimKey}:${hit.windowStart.toISOString()}:${hit.severity}`
	const [already] = await db
		.select({ id: events.id })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, input.workspaceId),
				eq(events.entityId, input.objectId),
				eq(events.action, WORK_BUDGET_HIT_EVENT),
				sql`${events.data}->>'dedupe_key' = ${dedupeKey}`,
			),
		)
		.limit(1)
	logger.info('work.budget_hit', {
		workspaceId: input.workspaceId,
		claimKey: hit.claimKey,
		severity: hit.severity,
		attempts: hit.usage.attempts,
		tokens: hit.usage.tokens,
		mode: hit.mode,
		repeated: Boolean(already),
	})
	if (already) return
	await recordEvent(db, {
		workspaceId: input.workspaceId,
		actorId: input.actorId,
		action: WORK_BUDGET_HIT_EVENT,
		entityType: 'object',
		entityId: input.objectId,
		data: {
			dedupe_key: dedupeKey,
			claim_key: hit.claimKey,
			severity: hit.severity,
			attempts: hit.usage.attempts,
			tokens: hit.usage.tokens,
			mode: hit.mode,
		},
	})
	void capturePosthogEvent(WORK_BUDGET_HIT_EVENT, input.actorId, {
		workspace_id: input.workspaceId,
		claim_key: hit.claimKey,
		severity: hit.severity,
		attempts: hit.usage.attempts,
		tokens: hit.usage.tokens,
		mode: hit.mode,
	}).catch(() => undefined)
}

/**
 * The hard line, enforce only, once per window: a blocked work item holds the claim (so the next
 * start sees it) and one comment with a decision goes on the object from the assignee, mentioning
 * the item's driver or, failing that, the first human owner.
 */
async function blockForBudget(
	db: Database,
	input: BudgetCheckInput,
	params: { claimKey: string; usage: BudgetUsage; now: Date; windowStart: Date },
): Promise<void> {
	if (!input.objectId) return
	const resetAt = new Date(params.now.getTime() + BUDGET_RESET_AFTER_MS)
	let created = false as boolean
	await db.transaction(async (tx) => {
		const [item] = await tx
			.insert(workItems)
			.values({
				workspaceId: input.workspaceId,
				objectId: input.objectId,
				assigneeActorId: input.actorId,
				cause: 'manual',
				// One block per window: a second start racing this one finds the key taken.
				dedupKey: `budget:${params.claimKey}:${params.windowStart.toISOString()}`,
				claimKey: params.claimKey,
				mode: 'enforce',
				state: 'blocked',
				blockedReason: BUDGET_BLOCK_REASON,
				blockedQuestion: 'Allow one more window of spending on this work?',
				deferredUntil: resetAt,
			})
			.onConflictDoNothing()
			.returning({ id: workItems.id })
		if (!item) return
		created = true
		// A live item may already hold the claim; the unique index then keeps the holder.
		await tx
			.insert(workItemClaims)
			.values({
				workItemId: item.id,
				workspaceId: input.workspaceId,
				claimKey: params.claimKey,
			})
			.onConflictDoNothing()
	})
	if (!created) return
	const mention = await readWhoToAsk(db, input)
	await postComment(db, {
		workspaceId: input.workspaceId,
		actorId: input.actorId,
		entityId: input.objectId,
		content: `This work reached its spending limit: ${params.usage.attempts} runs and ${params.usage.tokens.toLocaleString('en-US')} tokens. No new run starts until a person allows one more window. Runs already going are not stopped.`,
		mentions: mention ? [mention] : undefined,
		attention: 4,
		decision: {
			title: BUDGET_CARD_TITLE,
			summary:
				'It hit its hard spending limit, so no new run starts. Reply to the agent here to allow one more window, or leave it stopped.',
			options: [
				{
					label: BUDGET_KEEP_LABEL,
					recommended: true,
					consequences: [
						'No new run starts on this item',
						'It opens again by itself after a day',
						'The work stays unfinished until then',
					],
				},
				{
					label: BUDGET_ALLOW_LABEL,
					consequences: [
						'A fresh budget window opens at once',
						'Runs start again on this item',
						'It can spend up to the limit a second time',
					],
				},
			],
		},
	}).catch((err) => logger.warn('work.budget_comment_failed', { error: String(err) }))
}

/** The driver of the object when it is a person, else the first human owner of the workspace. */
export async function readWhoToAsk(db: Database, input: BudgetCheckInput): Promise<string | null> {
	const rows = (await db.execute(sql`
		SELECT a.id
		FROM objects o
		JOIN actors a ON a.id = o.driver
		WHERE o.id = ${input.objectId} AND a.type = 'human'
		UNION ALL
		SELECT a.id
		FROM workspace_members m
		JOIN actors a ON a.id = m.actor_id
		WHERE m.workspace_id = ${input.workspaceId} AND m.role = 'owner' AND a.type = 'human'
		LIMIT 1`)) as unknown as Array<{ id: string }>
	return rows[0]?.id ?? null
}
