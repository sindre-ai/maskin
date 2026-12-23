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
