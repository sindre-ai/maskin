import { z } from 'zod'

const phone = z.string().regex(/^\+[1-9]\d{6,14}$/, 'Use plus and digits, for example +4512345678')

/** The start-call step: one call task, the numbers and the assistant that runs the call. */
export const startCallSchema = z.object({
	/** The call task this call belongs to. It must be a task in this workspace. */
	task_id: z.string().uuid(),
	/** The day the call is planned for, `YYYY-MM-DD`. Left out, only today is checked. */
	scheduled_for: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/)
		.optional(),
	from: phone,
	to: phone,
	/** Telnyx TeXML application (connection) id. */
	connection_id: z.string().min(1).max(100),
	assistant_id: z.string().min(1).max(100),
})

export type StartCallInput = z.infer<typeof startCallSchema>

export const startCallResultSchema = z.object({
	call_sid: z.string().nullable(),
	status: z.string().nullable(),
})
