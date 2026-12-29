import { z } from 'zod'
import { doneWhenResponseSchema } from './done-when'

/**
 * A bet's goal fields. The deadline and the plan are two metadata fields on the bet, checked on
 * every write. The done-when list is not a field: it lives in its own table (see done-when.ts),
 * so only a person's tap can approve it. GET /api/objects/{id} returns all three as one block, so
 * a screen reads them without parsing the body.
 */

export const BET_GOAL_DEADLINE_FIELD = 'deadline'
export const BET_GOAL_PLAN_FIELD = 'plan'
export const BET_GOAL_PLAN_MAX = 4000

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/** True for a real calendar date written YYYY-MM-DD ("2027-02-30" is not). */
export function isIsoDate(value: string): boolean {
	const match = ISO_DATE.exec(value)
	if (!match) return false
	const [, y, m, d] = match.map(Number) as [number, number, number, number]
	const date = new Date(Date.UTC(y, m - 1, d))
	return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
}

/** Empty means "clear the field", so null and a blank string are both allowed on a write. */
function isBlank(value: unknown): boolean {
	return value === null || (typeof value === 'string' && value.trim() === '')
}

/**
 * The goal rules a write to a bet must keep, for the fields the write sets. Returns one entry per
 * broken rule; empty when the write is fine. A field the write leaves out is not checked.
 */
export function findBetGoalViolations(
	metadata: Record<string, unknown>,
): Array<{ field: string; message: string }> {
	const out: Array<{ field: string; message: string }> = []
	if (Object.hasOwn(metadata, BET_GOAL_DEADLINE_FIELD)) {
		const value = metadata[BET_GOAL_DEADLINE_FIELD]
		if (!isBlank(value) && !(typeof value === 'string' && isIsoDate(value))) {
			out.push({
				field: BET_GOAL_DEADLINE_FIELD,
				message: `${BET_GOAL_DEADLINE_FIELD} must be a real date written YYYY-MM-DD, or empty to clear it`,
			})
		}
	}
	if (Object.hasOwn(metadata, BET_GOAL_PLAN_FIELD)) {
		const value = metadata[BET_GOAL_PLAN_FIELD]
		if (!isBlank(value) && (typeof value !== 'string' || value.length > BET_GOAL_PLAN_MAX)) {
			out.push({
				field: BET_GOAL_PLAN_FIELD,
				message: `${BET_GOAL_PLAN_FIELD} must be text of at most ${BET_GOAL_PLAN_MAX} characters, or empty to clear it`,
			})
		}
	}
	return out
}

export const betGoalResponseSchema = z.object({
	deadline: z.string().nullable(),
	plan: z.string().nullable(),
	done_when: doneWhenResponseSchema.nullable(),
})

export type BetGoalResponse = z.infer<typeof betGoalResponseSchema>

/** The goal block of a bet, from its stored metadata and its current done-when list. */
export function readBetGoal(
	metadata: unknown,
	doneWhen: z.infer<typeof doneWhenResponseSchema> | null,
): BetGoalResponse {
	const meta = (metadata && typeof metadata === 'object' ? metadata : {}) as Record<string, unknown>
	const deadline = meta[BET_GOAL_DEADLINE_FIELD]
	const plan = meta[BET_GOAL_PLAN_FIELD]
	return {
		deadline: typeof deadline === 'string' && isIsoDate(deadline) ? deadline : null,
		plan: typeof plan === 'string' && plan.trim() !== '' ? plan : null,
		done_when: doneWhen,
	}
}
