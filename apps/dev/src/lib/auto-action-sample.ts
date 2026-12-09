import { createHash } from 'node:crypto'

/** Monday's digest carries this many auto-released actions, marked blind (spec section 8). */
export const MONDAY_SAMPLE_SIZE = 5
/** The sample is drawn from actions released in the last 7 days. */
export const MONDAY_SAMPLE_WINDOW_MS = 7 * 24 * 60 * 60_000

/** True when `now` falls on a Monday in the person's timezone (UTC when none or invalid). */
export function isDigestMonday(now: Date, timezone: string | null): boolean {
	const weekday = (tz: string) =>
		new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(now)
	try {
		return weekday(timezone ?? 'UTC') === 'Mon'
	} catch {
		return weekday('UTC') === 'Mon'
	}
}

export interface SampleCandidate {
	/** The released action's id. */
	id: string
	releasedAt: Date
}

/**
 * Picks the actions a Monday digest samples. Deterministic for one `seed` (use the digest's local
 * date, so a re-run of the same morning picks the same actions) and spread evenly otherwise: each
 * candidate is ranked by a hash of seed and id, so the pick does not favour the newest or the
 * busiest agent. Returns fewer than `size` when fewer were released, and an empty list when none
 * were. Pure: no clock, DB or randomness of its own.
 */
export function pickMondaySample<T extends SampleCandidate>(
	candidates: readonly T[],
	opts: { now: Date; seed: string; size?: number },
): T[] {
	const size = opts.size ?? MONDAY_SAMPLE_SIZE
	const since = opts.now.getTime() - MONDAY_SAMPLE_WINDOW_MS
	const rank = (c: T) => createHash('sha256').update(`${opts.seed}:${c.id}`).digest('hex')
	return candidates
		.filter((c) => c.releasedAt.getTime() > since && c.releasedAt.getTime() <= opts.now.getTime())
		.map((c) => ({ c, key: rank(c) }))
		.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.c.id < b.c.id ? -1 : 1))
		.slice(0, Math.max(0, size))
		.map((x) => x.c)
}
