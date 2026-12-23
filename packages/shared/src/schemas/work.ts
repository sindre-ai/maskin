import { z } from 'zod'
import { nextStepResponseSchema } from './next-steps'

/**
 * The read surface of work items (bet Every attempt is a record): GET /api/work,
 * GET /api/work/{id} and GET /api/work/object/{object_id}. A row is short on purpose (about 300
 * bytes, no prompt text) so a page of them fits under the tool size cap. Docs: docs/reference/work.md.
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

/** The states in which an item still owns its claim. */
export const LIVE_WORK_STATE_NAMES = ['queued', 'running', 'deferred', 'blocked'] as const

export const WORK_LIST_MAX_LIMIT = 100

export const listWorkQuerySchema = z.object({
	object_id: z.string().uuid().optional().describe('Only attempts on this object.'),
	assignee_id: z.string().uuid().optional().describe('Only attempts by this agent or person.'),
	state: z
		.enum(WORK_STATES)
		.optional()
		.describe(
			'Only this state. With no state and no object_id the list shows live attempts (queued, running, deferred, blocked), not the whole history.',
		),
	before: z
		.string()
		.datetime({ offset: true })
		.optional()
		.describe("Cursor: the last row's updated_at from the previous page."),
	limit: z.coerce.number().int().min(1).max(WORK_LIST_MAX_LIMIT).default(25),
})

/** One attempt, short. Null fields are left out. */
export const workRowSchema = z.object({
	id: z.string().uuid(),
	object_id: z.string().uuid().optional(),
	assignee_id: z.string().uuid(),
	state: z.enum(WORK_STATES),
	cause: z.string(),
	attempt: z.number().int(),
	session_id: z.string().uuid().optional().describe('The newest session of this attempt.'),
	coalesced_into: z
		.string()
		.uuid()
		.optional()
		.describe('The attempt this start was queued behind.'),
	updated_at: z.string(),
})
export type WorkRow = z.infer<typeof workRowSchema>

export const workListResponseSchema = z.object({
	work: z.array(workRowSchema),
	next_cursor: z.string().optional(),
})

const outcomeSchema = z
	.object({
		status: z.string(),
		reason_code: z.string().nullable(),
		human_message: z.string().nullable(),
		summary: z.string().nullable(),
		reported_by: z.string(),
	})
	.passthrough()

/** The four answers about a piece of work, read from data. */
export const workAnswersSchema = z.object({
	done: z.object({
		done: z.boolean(),
		object_status: z.string().nullable(),
		closed_statuses: z.array(z.string()),
		work_state: z.enum(WORK_STATES).nullable(),
	}),
	who_has_it: z.object({
		assignee_id: z.string().uuid().nullable(),
		assignee_name: z.string().nullable(),
		owner_id: z.string().uuid().nullable(),
		owner_name: z.string().nullable(),
	}),
	waiting_for: z.object({
		record: z.record(z.string(), z.unknown()).nullable(),
		next_step: nextStepResponseSchema.nullable(),
	}),
	last_run: z.object({
		work_item_id: z.string().uuid().nullable(),
		state: z.enum(WORK_STATES).nullable(),
		session_id: z.string().uuid().nullable(),
		finished_at: z.string().nullable(),
		outcome: outcomeSchema.nullable(),
	}),
})
export type WorkAnswers = z.infer<typeof workAnswersSchema>

export const workDetailResponseSchema = z.object({
	work_item: workRowSchema
		.extend({
			mode: z.string(),
			trigger_id: z.string().uuid().optional(),
			parent_work_item_id: z.string().uuid().optional(),
			max_attempts: z.number().int(),
			pending_causes: z.number().int().describe('How many repeat starts wait on this attempt.'),
			started_at: z.string(),
			closed_at: z.string().optional(),
		})
		.nullable(),
	sessions: z.array(
		z.object({
			id: z.string().uuid(),
			attempt: z.number().int().nullable(),
			status: z.string(),
			created_at: z.string(),
		}),
	),
	answers: workAnswersSchema,
})
export type WorkDetailResponse = z.infer<typeof workDetailResponseSchema>

/** On an object: its live attempt, its latest finished one and how many came before. */
export const objectWorkSummarySchema = z.object({
	current: workRowSchema.nullable(),
	last: workRowSchema.nullable(),
	history_count: z.number().int(),
})
export type ObjectWorkSummary = z.infer<typeof objectWorkSummarySchema>

/** What a call that starts a run says about the record of that start. */
export const workStartSchema = z.object({
	work_item_id: z.string().uuid(),
	status: z.enum(WORK_STATES),
	session_id: z.string().uuid().nullable(),
	coalesced_into: z.string().uuid().nullable(),
})
export type WorkStart = z.infer<typeof workStartSchema>
