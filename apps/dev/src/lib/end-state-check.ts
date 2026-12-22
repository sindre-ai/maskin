import { z } from 'zod'

/**
 * The end state a chat was asked for, stored on the chat (conversations.end_state_check) so the
 * end-of-turn check can read the real state instead of judging the closing text.
 *
 * One typed check and nothing free-form: how many threads are in the inbox of one named Gmail
 * account. A new kind is a new member of this union with its own reader, never a string the agent
 * writes.
 */
export const GMAIL_INBOX_COUNT = 'gmail_inbox_count'

/**
 * A check stops counting after this long. It is registered for one request; without an end, a
 * chat that reached zero last week would send an unrelated turn back when new mail arrives.
 */
export const END_STATE_CHECK_MAX_AGE_MS = 24 * 60 * 60 * 1000

export const endStateCheckSchema = z.object({
	kind: z.literal(GMAIL_INBOX_COUNT),
	/** The Gmail address of the connected account whose inbox is counted. */
	account: z.string().trim().min(3).max(320),
	/** The inbox count that means done. Zero for "inbox zero". */
	target: z.number().int().min(0).max(100_000),
	/** ISO time the agent registered it. */
	registered_at: z.string().datetime(),
})

export type EndStateCheck = z.infer<typeof endStateCheckSchema>

/**
 * The stored check, or null when the chat has none, the value is not a valid check, or it is
 * older than END_STATE_CHECK_MAX_AGE_MS. Never throws: a bad row means "no check".
 */
export function parseEndStateCheck(raw: unknown, now: Date = new Date()): EndStateCheck | null {
	const parsed = endStateCheckSchema.safeParse(raw)
	if (!parsed.success) return null
	const age = now.getTime() - new Date(parsed.data.registered_at).getTime()
	return age > END_STATE_CHECK_MAX_AGE_MS ? null : parsed.data
}
