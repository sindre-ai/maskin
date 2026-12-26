import { z } from 'zod'

/** Caps on what report_work stores, so a note stays a note and never a transcript. */
export const REPORT_WORK_TEXT_MAX_CHARS = 1000
export const REPORT_WORK_BRANCH_MAX_CHARS = 200
export const REPORT_WORK_FILES_MAX = 20
export const REPORT_WORK_FILE_MAX_CHARS = 200

export const SELF_REPORT_VALUES = ['done', 'continue', 'blocked'] as const

/**
 * What an agent says about its own attempt while it works and at the end (report_work). Every
 * field is optional: a later call changes only the fields it sends. No secrets, no long text.
 */
export const reportWorkSchema = z.object({
	done: z
		.string()
		.trim()
		.max(REPORT_WORK_TEXT_MAX_CHARS)
		.optional()
		.describe('What is done so far, a few plain sentences.'),
	left: z
		.string()
		.trim()
		.max(REPORT_WORK_TEXT_MAX_CHARS)
		.optional()
		.describe('What is left to do. Empty when nothing is.'),
	branch: z.string().trim().max(REPORT_WORK_BRANCH_MAX_CHARS).optional().describe('Git branch.'),
	files: z
		.array(z.string().trim().min(1).max(REPORT_WORK_FILE_MAX_CHARS))
		.max(REPORT_WORK_FILES_MAX)
		.optional()
		.describe('Paths of the files you changed.'),
	self_report: z
		.enum(SELF_REPORT_VALUES)
		.optional()
		.describe('Your own verdict on this attempt: done, continue (work is left) or blocked.'),
})
export type ReportWorkInput = z.infer<typeof reportWorkSchema>

export const reportWorkResponseSchema = z.object({
	recorded: z.boolean(),
	/** Why nothing was stored, when recorded is false. */
	reason: z.string().optional(),
	work_item_id: z.string().uuid().optional(),
})

/**
 * The read surface of work items: one short row per attempt, and one detail that answers four
 * questions about a piece of work (is it done, who has it, what is it waiting for, what did the
 * last run do). Rows carry ids, states and times only: no prompt text, so a page of them stays
 * small. See docs/reference/work.md.
 */

export const WORK_STATES = [
	'queued',
	'running',
	'deferred',
	'blocked',
	'done',
	'failed',
	'cancelled',
	'coalesced',
] as const
export type WorkState = (typeof WORK_STATES)[number]

/** A row is compact on purpose: a field that is empty is left out, not sent as null. */
export const workRowSchema = z.object({
	id: z.string().uuid(),
	object_id: z.string().uuid().optional(),
	assignee_id: z.string().uuid(),
	cause: z.string(),
	state: z.enum(WORK_STATES),
	attempt: z.number().int(),
	/** The newest session of this attempt. Left out when it has none (a dropped start). */
	session_id: z.string().uuid().optional(),
	/** The attempt this one was queued behind. */
	coalesced_into: z.string().uuid().optional(),
	/** How the last run ended: completed, failed, timeout or user_stopped. */
	outcome: z.string().optional(),
	started_at: z.string(),
	closed_at: z.string().optional(),
})
export type WorkRow = z.infer<typeof workRowSchema>

export const listWorkQuerySchema = z.object({
	object_id: z.string().uuid().optional(),
	assignee_id: z.string().uuid().optional(),
	state: z.enum([...WORK_STATES, 'live']).optional(),
	cursor: z.string().max(100).optional(),
	limit: z.coerce.number().int().min(1).max(100).optional(),
})

export const listWorkResponseSchema = z.object({
	work: z.array(workRowSchema),
	next_cursor: z.string().optional(),
})

const lastOutcomeSchema = z.object({
	status: z.string(),
	reason_code: z.string().nullable(),
	human_message: z.string().nullable(),
	summary: z.string().nullable(),
	produced_object_ids: z.array(z.string().uuid()).optional(),
	reported_by: z.string(),
})

const workNextStepSchema = z.object({
	action: z.string(),
	owner_id: z.string().uuid().nullable(),
	due_at: z.string(),
	status: z.string(),
	blocked_on_object_id: z.string().uuid().nullable(),
	blocked_on_actor_id: z.string().uuid().nullable(),
	blocked_reason: z.string().nullable(),
})

/**
 * The four answers. `current` is the live attempt (queued, running, deferred or blocked) and
 * `last` the newest one that ended; `history_count` counts every other attempt recorded.
 */
export const workDetailResponseSchema = z.object({
	object_id: z.string().uuid().nullable(),
	/** The attempt the answers are built around: the one asked for, else current, else last. */
	work_item_id: z.string().uuid().nullable(),
	done: z.object({
		done: z.boolean(),
		object_status: z.string().nullable(),
		/** The statuses that count as closed for this object, from its flow or the built-in list. */
		closed_statuses: z.array(z.string()),
		attempt_state: z.enum(WORK_STATES).nullable(),
	}),
	who_has_it: z.object({
		/** The agent or person the attempt is assigned to. */
		assignee_id: z.string().uuid().nullable(),
		/** The object's owner (its driver). Attempts never change it. */
		owner_id: z.string().uuid().nullable(),
		session_id: z.string().uuid().nullable(),
	}),
	waiting_for: z.object({
		deferred_until: z.string().nullable(),
		deferred_reason: z.string().nullable(),
		blocked_on_actor_id: z.string().uuid().nullable(),
		blocked_on_object_id: z.string().uuid().nullable(),
		blocked_on_work_item_id: z.string().uuid().nullable(),
		blocked_reason: z.string().nullable(),
		blocked_question: z.string().nullable(),
		/** How many starts are kept to run after this attempt ends. */
		pending_starts: z.number().int(),
		/** The object's live next step: its wait or its plan. */
		next_step: workNextStepSchema.nullable(),
	}),
	last_run: z
		.object({
			work_item_id: z.string().uuid(),
			state: z.enum(WORK_STATES),
			cause: z.string(),
			session_id: z.string().uuid().nullable(),
			closed_at: z.string().nullable(),
			outcome: lastOutcomeSchema.nullable(),
		})
		.nullable(),
	current: workRowSchema.nullable(),
	last: workRowSchema.nullable(),
	history_count: z.number().int(),
})
export type WorkDetailResponse = z.infer<typeof workDetailResponseSchema>

/** What a start call returns about the attempt it wrote (or was queued behind). */
export const startedWorkSchema = z.object({
	work_item_id: z.string().uuid().nullable(),
	status: z.enum(WORK_STATES).nullable(),
	/** The session this start is running in. Null when it started none of its own. */
	session_id: z.string().uuid().nullable(),
	/** The attempt it was queued behind, when there is one. */
	coalesced_into: z.string().uuid().nullable(),
})
export type StartedWork = z.infer<typeof startedWorkSchema>

/** The work summary on an object: the live attempt, the last one that ended, and how many earlier. */
export const objectWorkSchema = z.object({
	current: workRowSchema.nullable(),
	last: workRowSchema.nullable(),
	history_count: z.number().int(),
})
export type ObjectWork = z.infer<typeof objectWorkSchema>
