import { z } from 'zod'

/** Longest `source` text. Room for a metric key, or a sentence with the read date and who confirmed it. */
export const LOOP_TARGET_SOURCE_MAX = 500

/**
 * `LoopTarget.source` — how a `TargetCard` knows where its `actual` number
 * comes from. Any text of 1 to 500 characters, read by shape:
 *
 * - **`metric:<namespace>.<key>`** — a reference into the workspace's metric
 *   registry, resolved on read by whoever populates `actual` server-side.
 * - **`event:<slug>`** — a reference to a named event stream, same treatment.
 * - **`query:<json>`** — a count read live through the data query, the same engine the custom
 *   views use. The JSON is a query spec without its scope (always the flow), e.g.
 *   `query:{"type":"contact","filters":{"status":"qualified"}}`.
 * - **anything else** — a human line the operator wrote (e.g. "Week of 23 Nov:
 *   2 of 26 commitment-days kept"). The card renders it; nothing on the server
 *   tries to resolve it.
 *
 * This used to be a union of the two prefixed shapes and a plain string. A plain
 * string already accepted everything the other two did, and when a value was empty
 * or too long Zod reported the first branch's message ("must look like
 * metric:..."), which sent agents after a rule that does not exist. One string rule
 * says what is actually wrong.
 */
export const loopTargetSourceSchema = z
	.string()
	.min(1, { message: 'source cannot be empty' })
	.max(LOOP_TARGET_SOURCE_MAX, {
		message: `source can be at most ${LOOP_TARGET_SOURCE_MAX} characters`,
	})
export type LoopTargetSource = z.infer<typeof loopTargetSourceSchema>

/** The span a target's number is for: per day, per week or per month. */
export const LOOP_TARGET_PERIOD_UNITS = ['day', 'week', 'month'] as const
export const loopTargetPeriodUnitSchema = z.enum(LOOP_TARGET_PERIOD_UNITS)
export type LoopTargetPeriodUnit = z.infer<typeof loopTargetPeriodUnitSchema>

/** A target with no period unit reads as per week. */
export const DEFAULT_LOOP_TARGET_PERIOD_UNIT: LoopTargetPeriodUnit = 'week'

/** The period unit of a target, with the default applied. */
export function targetPeriodUnit(target: {
	period_unit?: LoopTargetPeriodUnit | undefined
}): LoopTargetPeriodUnit {
	return target.period_unit ?? DEFAULT_LOOP_TARGET_PERIOD_UNIT
}

/**
 * A single row inside `metadata.targets` on a loop (bet SPEC D5). Zod-locked
 * so an ad-hoc metadata write from an MCP tool or a legacy client can't
 * poison the render layer with a missing / wrong-type field. `pace` is
 * intentionally not on the shape — it is derived on read from
 * `actual` / `target` (+ optional `pace_policy`), never persisted; persisting
 * it would desync on the next write.
 *
 * `pace_policy` is optional and only meaningful when a caller wants to pin the
 * verdict rule ("strict" — behind unless `actual >= target`; "window" — allow
 * a rolling tolerance). Absent means the default "behind unless caught up"
 * verdict.
 *
 * `period_unit` is optional: whether `target` is per day, per week or per month. Absent reads as
 * week (see `targetPeriodUnit`), so rows stored before the field existed need no rewrite.
 */
export const loopTargetSchema = z.object({
	label: z.string().min(1).max(120),
	source: loopTargetSourceSchema,
	actual: z.number(),
	target: z.number(),
	ownerActorId: z.string().uuid().optional(),
	pace_policy: z.enum(['strict', 'window']).optional(),
	period_unit: loopTargetPeriodUnitSchema.optional(),
})
export type LoopTarget = z.infer<typeof loopTargetSchema>

/**
 * The newest checked reading behind a `metric:` target, on the read shape only. When it is
 * present `actual` is the reading's value, and an agent could not have written it (see
 * `readings` in the db schema). `expected` is where the number should be today as a straight
 * line from the target's start to its deadline, `null` when there is no deadline.
 */
export const loopTargetReadingSchema = z.object({
	readAt: z.string(),
	source: z.string(),
	expected: z.number().nullable(),
})
export type LoopTargetReading = z.infer<typeof loopTargetReadingSchema>

/**
 * A target row as the flows list returns it: the stored row plus `manual`, `readAt` and `reading`,
 * all set on read and never stored. `manual` is `true` when the number is the one an agent typed in
 * (plain text, `event:` or unknown `metric:` source); `false` when it was counted live.
 * `reading` is the newest checked reading behind a `metric:` target, if any. Not a write shape.
 */
export const loopTargetViewSchema = loopTargetSchema.extend({
	manual: z.boolean().optional(),
	/**
	 * When the number of a hand-typed target was last saved (ISO time), stamped by the server and
	 * never sent by an agent. Absent for a live-counted target, and for a hand-typed one saved
	 * before the stamp existed or kept only as a row in the flow.
	 */
	readAt: z.string().optional(),
	reading: loopTargetReadingSchema.optional(),
	/**
	 * True when `actual` was counted over the period the caller asked for (period_from and period_to
	 * on the flows list), so the card can tell a count for one week from the number it was asked for.
	 * Never stored; absent when no period was asked for, and for counts that have no period.
	 */
	windowed: z.boolean().optional(),
})
export type LoopTargetView = z.infer<typeof loopTargetViewSchema>
