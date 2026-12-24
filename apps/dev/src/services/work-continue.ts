/**
 * work-continue.ts — act on the judge's verdict: start the next attempt by itself, or ask a person
 * once (bet Judge and budget per attempt, task "Start the next attempt by itself").
 *
 * Runs after the verdict is written and the work_settled event has fired (finishJudge calls it), so
 * nothing here is in the settle transaction. Acts only with `settings.work_judge` at `enforce`; in
 * shadow it logs what it would have done and does nothing else.
 *
 *   continue  the next attempt starts on the same item (same claim, cause continue), through
 *             startSession like any self-started run. The start gate applies the budget, so the chain
 *             stops at the hard line, and the item's attempt cap stops it too. Two continues in a row
 *             with the same facts block the item instead of starting a third run.
 *   blocked   the item goes to blocked(human) with the question, and exactly one comment with a
 *             decision goes on the object, mentioning the person to ask. The item keeps its claim.
 *             A person's reply wakes it (work-service.ts, wakeHumanBlock): one session, not a queued
 *             cause. A run a person stopped is not asked about.
 *
 * Never throws: the attempt is already settled.
 *
 * Docs: docs/reference/work.md.
 */
import { createHash } from 'node:crypto'
import type { Database } from '@maskin/db'
import {
	type WorkItemProgress,
	sessions,
	workItemClaims,
	workItems,
	workspaces,
} from '@maskin/db/schema'
import { and, eq, inArray } from 'drizzle-orm'
import { trackWorkBlocked } from '../lib/analytics/work-events'
import { postComment } from '../lib/comments'
import { logger } from '../lib/logger'
import { type ProgressNote, withContinueContext } from '../lib/retry-context'
import { SessionNotAdmittedError } from './self-start-limits'
import type { StartSessionInput } from './session-lifecycle'
import { readWhoToAsk } from './work-budget'
import {
	type AttemptFacts,
	type JudgeDecision,
	type PendingJudge,
	readWorkJudgeMode,
} from './work-judge'
import { HUMAN_BLOCK_REASON, readWorkItemsMode } from './work-service'

export const WORK_BLOCKED_CARD_TITLE = 'What should happen with this work?'
export const WORK_BLOCKED_ANSWER_LABEL = 'Reply to answer'
export const WORK_BLOCKED_WAIT_LABEL = 'Leave it waiting'

const QUESTION_MAX_CHARS = 400
const DEFAULT_QUESTION = 'This work is stuck and needs a person. What should happen next?'

/** Why an item was stopped for a person. Codes only, they ride on the work_blocked event. */
export type BlockReason = 'human' | 'no_change' | 'attempts' | 'start_failed'

// ── Pure decisions ─────────────────────────────────────────────────────────

/**
 * A short fingerprint of what an attempt achieved: whether the object reached a done status,
 * how many objects it produced and what its progress note says. Two attempts with the same
 * fingerprint changed nothing the judge can see.
 */
export function factsSignature(
	facts: Pick<AttemptFacts, 'statusReached' | 'producedCount'>,
	progress: Pick<WorkItemProgress, 'done' | 'left' | 'branch' | 'files'> | null | undefined,
): string {
	const body = JSON.stringify({
		status_reached: facts.statusReached,
		produced: facts.producedCount,
		done: progress?.done?.trim() ?? null,
		left: progress?.left?.trim() ?? null,
		branch: progress?.branch?.trim() ?? null,
		files: [...(progress?.files ?? [])].sort(),
	})
	return createHash('sha256').update(body).digest('hex').slice(0, 16)
}

export type ContinueDecision = 'start' | BlockReason

/**
 * What a continue verdict leads to. The no-change guard comes first: a second identical continue
 * is a loop, whatever is left of the cap.
 */
export function decideContinue(item: {
	attemptCount: number
	maxAttempts: number
	continueSig: string | null
	signature: string
}): ContinueDecision {
	if (item.continueSig !== null && item.continueSig === item.signature) return 'no_change'
	if (item.attemptCount >= item.maxAttempts) return 'attempts'
	return 'start'
}

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, ' ').trim()
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** The one question a person is asked: what the agent said is left, else its last words. */
export function questionFor(
	reason: BlockReason,
	input: { progress: ProgressNote | null; finalText: string | null; maxAttempts: number },
): string {
	if (reason === 'no_change') {
		return 'The last two attempts changed nothing, so no third run starts. What should happen next?'
	}
	if (reason === 'attempts') {
		return `This work used all ${input.maxAttempts} attempts without finishing. Allow more, or change the plan?`
	}
	if (reason === 'start_failed') {
		return 'The next attempt could not start. What should happen next?'
	}
	const left = input.progress?.left?.trim()
	if (left) return clip(left, QUESTION_MAX_CHARS)
	const last = input.finalText?.trim()
	if (last) return clip(last, QUESTION_MAX_CHARS)
	return DEFAULT_QUESTION
}

// ── Entry point ────────────────────────────────────────────────────────────

export interface VerdictContext {
	pending: PendingJudge
	decision: JudgeDecision
}

export interface ContinueDeps {
	/** startSession from session-lifecycle, passed in so the two files do not import each other. */
	start: (input: StartSessionInput) => Promise<unknown>
}

interface ItemRow {
	id: string
	state: string
	objectId: string | null
	assigneeActorId: string
	claimKey: string
	attemptCount: number
	maxAttempts: number
	continueSig: string | null
}

/**
 * Acts on one verdict. Called once per verdict, after it is written. Never throws.
 */
export async function actOnVerdict(
	db: Database,
	ctx: VerdictContext,
	deps: ContinueDeps,
): Promise<void> {
	const { pending, decision } = ctx
	try {
		const wantsContinue = decision.label === 'continue'
		// A person stopped the run: they already acted, nothing asks them again or starts a run.
		const wantsPerson = decision.label === 'blocked' && decision.reason !== 'stopped_by_person'
		if (!wantsContinue && !wantsPerson) return

		const [ws] = await db
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, pending.input.workspaceId))
			.limit(1)
		if (readWorkItemsMode(ws?.settings) === 'off') return
		const mode = readWorkJudgeMode(ws?.settings)
		if (mode !== 'enforce') {
			// Shadow only counts what it would have done.
			logger.info(wantsContinue ? 'work.would_continue' : 'work.would_block_on_person', {
				workspaceId: pending.input.workspaceId,
				workItemId: pending.input.workItemId,
				mode,
				reason: decision.reason,
			})
			return
		}

		const item = await readItem(db, pending.input.workItemId)
		// The item is closed (done) when its verdict is continue or blocked. Anything else means
		// another writer already moved it on, so this verdict is stale.
		if (!item || item.state !== 'done') return

		if (wantsPerson) {
			await blockOnPerson(db, item, 'human', pending)
			return
		}

		const signature = factsSignature(pending.facts, pending.progress)
		const next = decideContinue({
			attemptCount: item.attemptCount,
			maxAttempts: item.maxAttempts,
			continueSig: item.continueSig,
			signature,
		})
		if (next !== 'start') {
			await blockOnPerson(db, item, next, pending)
			return
		}
		await db
			.update(workItems)
			.set({ continueSig: signature, updatedAt: new Date() })
			.where(and(eq(workItems.id, item.id), eq(workItems.state, 'done')))
		await startNextAttempt(db, item, pending, deps)
	} catch (err) {
		logger.error('work.verdict_action_failed', {
			workItemId: pending.input.workItemId,
			label: decision.label,
			error: String(err),
		})
	}
}

async function readItem(db: Database, workItemId: string): Promise<ItemRow | null> {
	const [row] = await db
		.select({
			id: workItems.id,
			state: workItems.state,
			objectId: workItems.objectId,
			assigneeActorId: workItems.assigneeActorId,
			claimKey: workItems.claimKey,
			attemptCount: workItems.attemptCount,
			maxAttempts: workItems.maxAttempts,
			continueSig: workItems.continueSig,
		})
		.from(workItems)
		.where(eq(workItems.id, workItemId))
		.limit(1)
	return row ?? null
}

// ── Continue ───────────────────────────────────────────────────────────────

async function startNextAttempt(
	db: Database,
	item: ItemRow,
	pending: PendingJudge,
	deps: ContinueDeps,
): Promise<void> {
	const [ended] = await db
		.select({
			workspaceId: sessions.workspaceId,
			actorId: sessions.actorId,
			actionPrompt: sessions.actionPrompt,
			config: sessions.config,
			triggerId: sessions.triggerId,
			initiatedFromObjectId: sessions.initiatedFromObjectId,
			spawnedBySessionId: sessions.spawnedBySessionId,
			spawnedByMessageId: sessions.spawnedByMessageId,
		})
		.from(sessions)
		.where(eq(sessions.id, pending.input.sessionId))
		.limit(1)
	if (!ended) {
		logger.warn('work.continue_no_session', { workItemId: item.id })
		return
	}
	// The next run is told what was done and what is left, and starts from the branch the last one
	// left (parentSessionId restores its /agent folder). Its own label, not the old one.
	const {
		held: _held,
		idempotencyKey: _key,
		...config
	} = (ended.config ?? {}) as Record<string, unknown>
	try {
		await deps.start({
			workspaceId: ended.workspaceId,
			actorId: ended.actorId,
			callerKind: 'internal',
			actionPrompt: withContinueContext(ended.actionPrompt, pending.progress),
			config: { ...config, start_reason: 'continue' },
			triggerId: ended.triggerId ?? undefined,
			initiatedFromObjectId: ended.initiatedFromObjectId,
			parentSessionId: pending.input.sessionId,
			continueOfWorkItemId: item.id,
			spawnedBySessionId: ended.spawnedBySessionId ?? undefined,
			spawnedByMessageId: ended.spawnedByMessageId ?? undefined,
		})
		logger.info('work.continue_started', {
			workspaceId: ended.workspaceId,
			workItemId: item.id,
			attempt: item.attemptCount + 1,
		})
	} catch (err) {
		if (err instanceof SessionNotAdmittedError) {
			// The gate said no (the work hit its budget, or the agent its daily limit). It has already
			// logged the refusal and, for a budget, asked a person. Nothing else starts by itself.
			logger.info('work.continue_refused', {
				workspaceId: ended.workspaceId,
				workItemId: item.id,
				refusal: err.refusal,
			})
			return
		}
		logger.error('work.continue_start_failed', { workItemId: item.id, error: String(err) })
		await blockOnPerson(db, item, 'start_failed', pending)
	}
}

// ── Human wait ─────────────────────────────────────────────────────────────

/**
 * Moves a closed item to blocked(human) and puts one comment with a decision on the object. The
 * item takes its claim back, so nothing else starts on that work while the question is open. The
 * state change is a compare-and-set on the closed state, so the question is asked once.
 */
async function blockOnPerson(
	db: Database,
	item: ItemRow,
	reason: BlockReason,
	pending: PendingJudge,
): Promise<void> {
	// A question needs an object to be asked on. Without one nobody could answer it, so the item
	// stays as the judge left it.
	if (!item.objectId) {
		logger.warn('work.block_no_object', { workItemId: item.id, reason })
		return
	}
	const objectId = item.objectId
	const who = await readWhoToAsk(db, {
		workspaceId: pending.input.workspaceId,
		actorId: item.assigneeActorId,
		objectId,
	})
	const question = questionFor(reason, {
		progress: pending.progress,
		finalText: pending.input.finalText,
		maxAttempts: item.maxAttempts,
	})

	let blocked = false as boolean
	await db
		.transaction(async (tx) => {
			const [row] = await tx
				.update(workItems)
				.set({
					state: 'blocked',
					blockedReason: HUMAN_BLOCK_REASON,
					blockedQuestion: question,
					blockedOnActorId: who,
					blockedOnObjectId: objectId,
					closedAt: null,
					updatedAt: new Date(),
				})
				.where(and(eq(workItems.id, item.id), inArray(workItems.state, ['done', 'failed'])))
				.returning({ id: workItems.id })
			if (!row) return
			const claimed = await tx
				.insert(workItemClaims)
				.values({
					workItemId: item.id,
					workspaceId: pending.input.workspaceId,
					claimKey: item.claimKey,
				})
				.onConflictDoNothing()
				.returning({ claimKey: workItemClaims.claimKey })
			// Another live item holds the claim: do not take it, and leave this item as the judge left it.
			if (claimed.length === 0) {
				tx.rollback()
				return
			}
			blocked = true
		})
		.catch((err) => {
			// rollback() throws by design; anything else is a real failure worth a log line.
			if (!String(err).includes('Rollback')) {
				logger.error('work.block_failed', { workItemId: item.id, error: String(err) })
			}
		})
	if (!blocked) return

	await postComment(db, {
		workspaceId: pending.input.workspaceId,
		actorId: item.assigneeActorId,
		entityId: objectId,
		content: `This work is waiting for a person. ${question}`,
		mentions: who ? [who] : undefined,
		attention: 4,
		...(who
			? {
					decision: {
						title: WORK_BLOCKED_CARD_TITLE,
						summary: `${question} Reply on the item and the agent picks the work up from where it stopped.`,
						options: [
							{
								label: WORK_BLOCKED_ANSWER_LABEL,
								recommended: true,
								consequences: [
									'Your reply wakes the agent on this item',
									'It carries on from where it stopped',
								],
							},
							{
								label: WORK_BLOCKED_WAIT_LABEL,
								consequences: [
									'Nothing starts until a person replies',
									'The work stays unfinished',
								],
							},
						],
					},
				}
			: {}),
	}).catch((err) => logger.warn('work.block_comment_failed', { error: String(err) }))

	void trackWorkBlocked({
		workspaceId: pending.input.workspaceId,
		actorId: item.assigneeActorId,
		workItemId: item.id,
		reason,
		actorKind: who ? 'human' : 'none',
	})
}
