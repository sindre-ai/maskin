/**
 * work-report.ts — report_work: the progress note an agent writes on its own attempt (bet Judge
 * and budget per attempt, task 1).
 *
 * The agent says what is done, what is left, the branch, the files and its own verdict while it
 * works and at the end. The note lands on the work item the session carries
 * (sessions.work_item_id), so the tool needs no id from the agent. A later call changes only the
 * fields it sends. The text is capped and secret-looking strings are cut out before it is stored.
 * The judge reads the note as one fact; the retry will read it to start from where the run stopped.
 *
 * Docs: docs/reference/work.md.
 */
import type { Database } from '@maskin/db'
import { type WorkItemProgress, sessions, workItems } from '@maskin/db/schema'
import {
	REPORT_WORK_BRANCH_MAX_CHARS,
	REPORT_WORK_FILES_MAX,
	REPORT_WORK_FILE_MAX_CHARS,
	REPORT_WORK_TEXT_MAX_CHARS,
	type ReportWorkInput,
} from '@maskin/shared'
import { eq } from 'drizzle-orm'

const SECRET_PATTERNS = [
	/ank_[A-Za-z0-9_-]{8,}/g,
	/sk-[A-Za-z0-9_-]{16,}/g,
	/Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
	/xox[abpr]-[A-Za-z0-9-]{10,}/g,
	/gh[pousr]_[A-Za-z0-9]{20,}/g,
]

/** Cuts anything that looks like a key or token out of a note, and caps its length. */
export function cleanNoteText(text: string, max: number): string {
	const cut = SECRET_PATTERNS.reduce((out, re) => out.replace(re, '[redacted]'), text)
	return cut.length > max ? cut.slice(0, max) : cut
}

/**
 * The note after one report: the old note with the fields the call sent replaced. A field sent
 * as an empty string clears it.
 */
export function mergeProgress(
	current: WorkItemProgress | null,
	input: ReportWorkInput,
	now: Date = new Date(),
): WorkItemProgress {
	const text = (value: string | undefined, previous: string | null, max: number) => {
		if (value === undefined) return previous
		const cleaned = cleanNoteText(value, max)
		return cleaned === '' ? null : cleaned
	}
	return {
		done: text(input.done, current?.done ?? null, REPORT_WORK_TEXT_MAX_CHARS),
		left: text(input.left, current?.left ?? null, REPORT_WORK_TEXT_MAX_CHARS),
		branch: text(input.branch, current?.branch ?? null, REPORT_WORK_BRANCH_MAX_CHARS),
		files:
			input.files === undefined
				? (current?.files ?? [])
				: input.files
						.slice(0, REPORT_WORK_FILES_MAX)
						.map((f) => cleanNoteText(f, REPORT_WORK_FILE_MAX_CHARS)),
		self_report: input.self_report ?? current?.self_report ?? null,
		updated_at: now.toISOString(),
	}
}

export type SaveProgressResult =
	| { recorded: true; workItemId: string }
	| { recorded: false; reason: 'no_session' | 'not_your_session' | 'no_work_item' }

/**
 * Stores the note on the work item of the caller's session. Nothing is stored (and nothing is an
 * error) when the session has no work item: the record switch is off, or it is a chat.
 */
export async function saveWorkProgress(
	db: Database,
	params: { sessionId: string; actorId: string; input: ReportWorkInput },
): Promise<SaveProgressResult> {
	const [session] = await db
		.select({ actorId: sessions.actorId, workItemId: sessions.workItemId })
		.from(sessions)
		.where(eq(sessions.id, params.sessionId))
		.limit(1)
	if (!session) return { recorded: false, reason: 'no_session' }
	// The key of a session is the agent's own, so only that agent writes its attempt's note.
	if (session.actorId !== params.actorId) return { recorded: false, reason: 'not_your_session' }
	if (!session.workItemId) return { recorded: false, reason: 'no_work_item' }

	const workItemId = session.workItemId
	await db.transaction(async (tx) => {
		const [item] = await tx
			.select({ progress: workItems.progress })
			.from(workItems)
			.where(eq(workItems.id, workItemId))
			.for('update')
			.limit(1)
		if (!item) return
		await tx
			.update(workItems)
			.set({ progress: mergeProgress(item.progress ?? null, params.input), updatedAt: new Date() })
			.where(eq(workItems.id, workItemId))
	})
	return { recorded: true, workItemId }
}
