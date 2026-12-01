import { z } from 'zod'

export const LOOP_TARGET_SOURCE_MAX = 500

/**
 * `LoopTarget.source` — where a `TargetCard`'s `actual` number comes from, and what it was
 * read from. Any string of 1 to 500 characters:
 *
 * - **a sentence** — the basis in words: when the number was read, the count behind it and who
 *   confirmed it (e.g. "Week of 23 Nov: 2 of 26 commitment-days kept"). The card shows it;
 *   nothing on the server tries to resolve it.
 * - **`metric:<namespace>.<key>`** — a reference into the workspace's metric registry,
 *   resolved on read.
 * - **`event:<slug>`** — a reference to a named event stream, same treatment.
 *
 * One string check, not a union of three. As a union, a source over the length limit failed
 * every branch and the caller only saw the first branch's message ("source must look like
 * metric:<namespace>.<key>"), which pointed at the wrong fix. The prefixes are read where the
 * value is used (`metricMeasure` in apps/dev/src/routes/loops.ts), never checked here.
 */
export const loopTargetSourceSchema = z
	.string()
	.min(1, 'source cannot be empty. Use a metric key, an event key or a sentence about the basis.')
	.max(
		LOOP_TARGET_SOURCE_MAX,
		`source is too long (at most ${LOOP_TARGET_SOURCE_MAX} characters). Keep the basis to one or two sentences: the read date, the count and who confirmed it. A metric key looks like metric:<namespace>.<key>.`,
	)
export type LoopTargetSource = z.infer<typeof loopTargetSourceSchema>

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
 */
export const loopTargetSchema = z.object({
	label: z.string().min(1).max(120),
	source: loopTargetSourceSchema,
	actual: z.number(),
	target: z.number(),
	ownerActorId: z.string().uuid().optional(),
	pace_policy: z.enum(['strict', 'window']).optional(),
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
 * A target row as the flows list returns it: the stored row plus `manual` and `reading`, both
 * set on read and never stored. `manual` is `true` when the number is the one an agent typed in
 * (plain text, `event:` or unknown `metric:` source); `false` when it was counted live.
 * `reading` is the newest checked reading behind a `metric:` target, if any. Not a write shape.
 */
export const loopTargetViewSchema = loopTargetSchema.extend({
	manual: z.boolean().optional(),
	reading: loopTargetReadingSchema.optional(),
})
export type LoopTargetView = z.infer<typeof loopTargetViewSchema>
