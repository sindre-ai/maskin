/**
 * retry-prompt.ts — the single entry point the three restart paths use to plan a run that starts
 * again: the 30 second retry scheduler, the Developer restart sweep and the Restart button
 * (POST /sessions/:id/restart). The block itself is built in lib/retry-context.ts.
 *
 * Acts only in a workspace with work_judge at enforce. Anywhere else the run starts again with
 * its prompt unchanged and on a new work item, exactly as before.
 *
 * Only coding sessions, and sessions that already wrote a progress note, get the block and the
 * same-claim retry. Every other session starts again as before.
 */

import { and, eq } from 'drizzle-orm'

import type { Database } from '@maskin/db'
import { actors, sessions, workItems, workspaces } from '@maskin/db/schema'

import { type ProgressNote, type RetryContext, withRetryContext } from '../lib/retry-context'
import { readWorkJudgeMode } from './work-judge'

/** The coding agent, found by name like the restart sweep does. */
export const CODING_ACTOR_NAME = 'Developer'

interface RetryItem {
	id: string
	state: string
	lastOutcome: { status?: string; judge_label?: string } | null
	progress: ProgressNote | null
}

/** The work item the ended session carried, with the progress note its agent wrote (report_work). */
async function loadRetryItem(db: Database, sessionId: string): Promise<RetryItem | null> {
	const [row] = await db
		.select({
			id: workItems.id,
			state: workItems.state,
			lastOutcome: workItems.lastOutcome,
			progress: workItems.progress,
		})
		.from(sessions)
		.innerJoin(workItems, eq(workItems.id, sessions.workItemId))
		.where(eq(sessions.id, sessionId))
		.limit(1)
	return row ?? null
}

/** True when the item's note holds anything worth putting in front of a retry. */
function hasNote(note: ProgressNote | null): boolean {
	return (
		!!note &&
		!!(note.done?.trim() || note.left?.trim() || note.branch?.trim() || note.files?.length)
	)
}

async function isCodingActor(db: Database, actorId: string): Promise<boolean> {
	const [row] = await db
		.select({ id: actors.id })
		.from(actors)
		.where(
			and(eq(actors.id, actorId), eq(actors.name, CODING_ACTOR_NAME), eq(actors.type, 'agent')),
		)
		.limit(1)
	return !!row
}

async function judgeEnforced(db: Database, workspaceId: string): Promise<boolean> {
	const [ws] = await db
		.select({ settings: workspaces.settings })
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.limit(1)
	return readWorkJudgeMode(ws?.settings) === 'enforce'
}

export interface RetryPromptInput {
	/** The session that ended. */
	sessionId: string
	workspaceId: string
	actorId: string
	actionPrompt: string
	failure: Pick<RetryContext, 'reasonCode' | 'reasonLine'>
	/** The caller already knows the agent is the coding agent (the restart sweep only sees it). */
	coding?: boolean
}

export interface RetryPlan {
	/** The prompt for the next run: the original with the failure and note in front, or unchanged. */
	actionPrompt: string
	/** Set when the next run should go on the failed item's claim instead of a new item. */
	retryOfWorkItemId?: string
}

/** What the next run is told, and whether it runs on the failed item. */
export async function planRetry(db: Database, input: RetryPromptInput): Promise<RetryPlan> {
	const unchanged: RetryPlan = { actionPrompt: input.actionPrompt }
	if (!(await judgeEnforced(db, input.workspaceId))) return unchanged
	const item = await loadRetryItem(db, input.sessionId)
	const note = hasNote(item?.progress ?? null) ? (item?.progress ?? null) : null
	const coding = input.coding ?? (await isCodingActor(db, input.actorId))
	if (!note && !coding) return unchanged
	const actionPrompt = withRetryContext(input.actionPrompt, { ...input.failure, note })
	// An attempt that failed or timed out, with its verdict not done, goes again on the same claim.
	const open =
		item?.state === 'failed' &&
		(item.lastOutcome?.status === 'failed' || item.lastOutcome?.status === 'timeout') &&
		item.lastOutcome?.judge_label !== 'done'
	return { actionPrompt, retryOfWorkItemId: item && open ? item.id : undefined }
}
