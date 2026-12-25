import { z } from 'zod'

/**
 * The end states a chat was asked for, stored on the chat (conversations.end_state_check) so the
 * end-of-turn check can read the real state instead of judging the closing text.
 *
 * Typed checks and nothing free-form. Three kinds, each with its own reader at the end of a turn:
 *  - gmail_inbox_count: how many threads are in the inbox of one named Gmail account.
 *  - objects_count: how many objects of a type, in a set of statuses, with one driver, exist in
 *    the workspace, compared with a target. Read from the database.
 *  - work_list: items the agent writes down (open, done, or needs a named person). Nothing to
 *    read; the platform sends the turn back while an item is open.
 * A new kind is a new member of the union with its own reader, never a string the agent writes.
 *
 * The column holds a list. A chat written before the list existed holds one bare check, and that
 * still reads as a list of one.
 */
export const GMAIL_INBOX_COUNT = 'gmail_inbox_count'
export const OBJECTS_COUNT = 'objects_count'
export const WORK_LIST = 'work_list'

/** The most checks one chat holds at a time. */
export const MAX_END_STATE_CHECKS = 5

/**
 * A check stops counting after this long. It is registered for one request; without an end, a
 * chat that reached zero last week would send an unrelated turn back when new mail arrives.
 */
export const END_STATE_CHECK_MAX_AGE_MS = 24 * 60 * 60 * 1000

const registeredAt = z.string().datetime()

const gmailInboxCountSchema = z.object({
	kind: z.literal(GMAIL_INBOX_COUNT),
	/** The Gmail address of the connected account whose inbox is counted. */
	account: z.string().trim().min(3).max(320),
	/** The inbox count that means done. Zero for "inbox zero". */
	target: z.number().int().min(0).max(100_000),
	/** ISO time the agent registered it. */
	registered_at: registeredAt,
})

export const COUNT_COMPARISONS = ['at_most', 'at_least'] as const

const objectsCountSchema = z.object({
	kind: z.literal(OBJECTS_COUNT),
	/** The object type counted, for example task or insight. */
	object_type: z.string().trim().min(1).max(60),
	/** An object counts when its status is any of these. */
	statuses: z.array(z.string().trim().min(1).max(60)).min(1).max(10),
	/** Only objects with this driver count. Null counts whatever the driver. */
	driver: z.string().uuid().nullable(),
	/** at_most: done when the count is at or below the target. at_least: at or above. */
	comparison: z.enum(COUNT_COMPARISONS),
	target: z.number().int().min(0).max(100_000),
	registered_at: registeredAt,
})

export const WORK_ITEM_STATES = ['open', 'done', 'needs_person'] as const

export const workItemSchema = z
	.object({
		text: z.string().trim().min(1).max(200),
		state: z.enum(WORK_ITEM_STATES),
		/** Who must act. Required for needs_person, ignored otherwise. */
		person: z.string().trim().min(1).max(100).optional(),
	})
	.refine((item) => item.state !== 'needs_person' || Boolean(item.person), {
		message: 'An item that needs a person must name the person.',
		path: ['person'],
	})

export type WorkItem = z.infer<typeof workItemSchema>

/** Most items one list holds. A job longer than this is split into steps, not itemised. */
export const MAX_WORK_ITEMS = 40

const workListSchema = z.object({
	kind: z.literal(WORK_LIST),
	items: z.array(workItemSchema).min(1).max(MAX_WORK_ITEMS),
	registered_at: registeredAt,
})

export const endStateCheckSchema = z.union([
	gmailInboxCountSchema,
	objectsCountSchema,
	workListSchema,
])

export type GmailInboxCountCheck = z.infer<typeof gmailInboxCountSchema>
export type ObjectsCountCheck = z.infer<typeof objectsCountSchema>
export type WorkListCheck = z.infer<typeof workListSchema>
export type EndStateCheck = z.infer<typeof endStateCheckSchema>

/** What the agent sends to register a check: the check without the time the platform stamps. */
export type EndStateCheckInput =
	| Omit<GmailInboxCountCheck, 'registered_at'>
	| Omit<ObjectsCountCheck, 'registered_at'>
	| Omit<WorkListCheck, 'registered_at'>

/**
 * Every live check stored on the chat, oldest first. A bare check from before the list existed
 * counts as a list of one. An entry that is not a valid check, or is older than
 * END_STATE_CHECK_MAX_AGE_MS, is left out. Never throws: a bad row means "no checks".
 */
export function parseEndStateChecks(raw: unknown, now: Date = new Date()): EndStateCheck[] {
	const entries = Array.isArray(raw) ? raw : raw == null ? [] : [raw]
	const live: EndStateCheck[] = []
	for (const entry of entries) {
		const parsed = endStateCheckSchema.safeParse(entry)
		if (!parsed.success) continue
		const age = now.getTime() - new Date(parsed.data.registered_at).getTime()
		if (age <= END_STATE_CHECK_MAX_AGE_MS) live.push(parsed.data)
	}
	return live.slice(0, MAX_END_STATE_CHECKS)
}

/** The first live check, or null. Kept for callers that only care whether the chat has one. */
export function parseEndStateCheck(raw: unknown, now: Date = new Date()): EndStateCheck | null {
	return parseEndStateChecks(raw, now)[0] ?? null
}

/**
 * What makes two checks "the same one", so registering again updates it instead of adding a
 * copy. A chat has one list of work items and one check per inbox or per object query.
 */
export function endStateCheckKey(check: EndStateCheck | EndStateCheckInput): string {
	switch (check.kind) {
		case GMAIL_INBOX_COUNT:
			return `${check.kind}:${check.account.toLowerCase()}`
		case OBJECTS_COUNT:
			return [
				check.kind,
				check.object_type,
				[...check.statuses].sort().join(','),
				check.driver ?? '',
				check.comparison,
			].join(':')
		case WORK_LIST:
			return check.kind
	}
}

/**
 * The list to store after registering `input`: the live checks, with any earlier check for the
 * same thing replaced and the new one last. Null when the chat already holds
 * MAX_END_STATE_CHECKS other live checks, so the agent is told instead of an old one vanishing.
 */
export function addEndStateCheck(
	stored: unknown,
	input: EndStateCheckInput,
	now: Date = new Date(),
): EndStateCheck[] | null {
	const key = endStateCheckKey(input)
	const kept = parseEndStateChecks(stored, now).filter((check) => endStateCheckKey(check) !== key)
	if (kept.length >= MAX_END_STATE_CHECKS) return null
	return [...kept, { ...input, registered_at: now.toISOString() } as EndStateCheck]
}

/** The state of one work list: what is still open, and what waits on whom. */
export interface WorkListReading {
	open: string[]
	waiting: Array<{ text: string; person: string }>
}

export function readWorkList(check: WorkListCheck): WorkListReading {
	const open: string[] = []
	const waiting: Array<{ text: string; person: string }> = []
	for (const item of check.items) {
		if (item.state === 'open') open.push(item.text)
		else if (item.state === 'needs_person')
			waiting.push({ text: item.text, person: item.person ?? '' })
	}
	return { open, waiting }
}

/** Is a count on the right side of the target? */
export function countReached(
	count: number,
	check: Pick<ObjectsCountCheck, 'comparison' | 'target'>,
): boolean {
	return check.comparison === 'at_least' ? count >= check.target : count <= check.target
}
