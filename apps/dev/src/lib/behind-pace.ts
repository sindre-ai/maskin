/**
 * behind-pace.ts — which open targets are behind the pace line, and whose driver hears about it
 * (bet "Agents drive goals between messages", task "Wake the driver when a goal is behind").
 *
 * The pace line is the straight line from the day the target was made (0) to its deadline (the
 * goal), the same one the flows page shows as `reading.expected` (see `expectedByNow` in
 * readings.ts). A target is behind when its actual is under BEHIND_PACE_FLOOR of where the line is
 * today. A target with no deadline, no goal above 0 or no actual number has no pace line to be
 * behind, and a target past its deadline is a miss for a person to call, not a pace question.
 *
 * Who is woken: the driver of the active bet the target is `target_of`, on the bet, when that
 * driver is an agent. Any other target is the driver's own, so its driver is woken on the target.
 * One item per woken object, naming every target behind under it.
 *
 * Read-only: the sweep (services/next-step-sweep.ts) claims one wake per object and day.
 */
import type { Database } from '@maskin/db'
import { actors, objects, relationships } from '@maskin/db/schema'
import { TARGET_OF_RELATIONSHIP_TYPE, TARGET_TYPE } from '@maskin/ext-targets/shared'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { expectedByNow, latestReadings, readingKey } from './readings'
import { openLinks } from './relationship-links'

/** ASSUMED, no source: behind means under 90% of the pace line, as the flows page reads "on target". */
export const BEHIND_PACE_FLOOR = 0.9
/** Targets looked at per workspace per tick. */
const CANDIDATES_PER_WORKSPACE = 500
const BET_ACTIVE_STATUS = 'active'

export interface PaceGap {
	/** Where the number should be today on the straight line. */
	expected: number
	actual: number
	goal: number
	/** expected minus actual, always above 0. */
	gap: number
}

/** A number, or text that is only a number. Anything else is not a reading. */
function numberOf(value: unknown): number | null {
	if (typeof value === 'number') return Number.isFinite(value) ? value : null
	if (typeof value === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(value)) return Number(value)
	return null
}

/** The first 10 characters of a stored deadline as a date at the end of that day (UTC), or null. */
export function deadlineOf(value: unknown): Date | null {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(value)) return null
	const d = new Date(`${value.slice(0, 10)}T23:59:59.999Z`)
	return Number.isNaN(d.getTime()) ? null : d
}

/**
 * The gap to the pace line, or null when the target is not behind or has no line. `actual` is the
 * newest checked reading when there is one, else the number on the target.
 */
export function paceGap(input: {
	start: Date
	deadline: Date | null
	goal: number | null
	actual: number | null
	now: Date
}): PaceGap | null {
	const { start, deadline, goal, actual, now } = input
	if (!deadline || goal === null || actual === null || !(goal > 0)) return null
	if (now.getTime() > deadline.getTime()) return null
	const expected = expectedByNow({ start, deadline, goal, now })
	if (expected === null || !(expected > 0)) return null
	if (actual >= expected * BEHIND_PACE_FLOOR) return null
	return { expected, actual, goal, gap: expected - actual }
}

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1))

/** One plain line that names the gap, for the wake prompt. */
export function describeGap(title: string | null, deadline: Date, g: PaceGap): string {
	return `${title ?? '(untitled target)'}: ${fmt(g.actual)} of ${fmt(g.goal)}, should be about ${fmt(g.expected)} by today, so ${fmt(g.gap)} behind. Deadline ${deadline.toISOString().slice(0, 10)}.`
}

export interface BehindPaceItem {
	objectId: string
	workspaceId: string
	type: string
	status: string
	driverId: string
	/** One line per target behind pace under this object. */
	gaps: string[]
}

/** `metric:<namespace>.<key>` source: the measure, lowercase, else null. */
function metricMeasure(source: unknown): string | null {
	return typeof source === 'string' && source.startsWith('metric:')
		? source.slice('metric:'.length).toLowerCase()
		: null
}

/** Open targets behind the pace line, grouped under the object whose driver should hear of it. */
export async function findBehindPaceItems(
	db: Database,
	opts: { workspaceId: string; now: Date; limit?: number },
): Promise<BehindPaceItem[]> {
	const rows = await db
		.select({
			id: objects.id,
			title: objects.title,
			createdAt: objects.createdAt,
			driver: objects.driver,
			metadata: objects.metadata,
		})
		.from(objects)
		.where(
			and(
				eq(objects.workspaceId, opts.workspaceId),
				eq(objects.type, TARGET_TYPE),
				eq(objects.status, 'open'),
				sql`${objects.metadata}->>'deadline' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'`,
			),
		)
		.limit(opts.limit ?? CANDIDATES_PER_WORKSPACE)
	if (rows.length === 0) return []

	const measures = rows.flatMap((r) => {
		const m = metricMeasure((r.metadata as Record<string, unknown> | null)?.source)
		return m ? [m] : []
	})
	const readings = await latestReadings(
		db,
		opts.workspaceId,
		rows.map((r) => r.id),
		[...new Set(measures)],
	)

	const behind: { id: string; driver: string | null; line: string }[] = []
	for (const row of rows) {
		const meta = (row.metadata ?? {}) as Record<string, unknown>
		const deadline = deadlineOf(meta.deadline)
		const measure = metricMeasure(meta.source)
		const reading = measure ? readings.get(readingKey(row.id, measure)) : undefined
		const gap = paceGap({
			start: row.createdAt ?? opts.now,
			deadline,
			goal: numberOf(meta.target),
			actual: reading ? reading.value : numberOf(meta.actual),
			now: opts.now,
		})
		if (gap && deadline) {
			behind.push({ id: row.id, driver: row.driver, line: describeGap(row.title, deadline, gap) })
		}
	}
	if (behind.length === 0) return []

	// The active bets these targets measure, when their driver is an agent.
	const bets = await db
		.select({
			targetId: relationships.sourceId,
			id: objects.id,
			status: objects.status,
			driver: objects.driver,
		})
		.from(relationships)
		.innerJoin(objects, eq(objects.id, relationships.targetId))
		.innerJoin(actors, and(eq(actors.id, objects.driver), eq(actors.type, 'agent')))
		.where(
			and(
				openLinks,
				eq(relationships.type, TARGET_OF_RELATIONSHIP_TYPE),
				inArray(
					relationships.sourceId,
					behind.map((b) => b.id),
				),
				eq(objects.workspaceId, opts.workspaceId),
				eq(objects.type, 'bet'),
				eq(objects.status, BET_ACTIVE_STATUS),
			),
		)
	const betOf = new Map(bets.map((b) => [b.targetId, b]))

	// Targets that serve no active agent-driven bet go to their own driver, if that is an agent.
	const ownDrivers = behind.flatMap((b) => (!betOf.has(b.id) && b.driver ? [b.driver] : []))
	const agents = ownDrivers.length
		? new Set(
				(
					await db
						.select({ id: actors.id })
						.from(actors)
						.where(and(inArray(actors.id, [...new Set(ownDrivers)]), eq(actors.type, 'agent')))
				).map((a) => a.id),
			)
		: new Set<string>()

	const items = new Map<string, BehindPaceItem>()
	for (const b of behind) {
		const bet = betOf.get(b.id)
		const key = bet?.id ?? b.id
		const existing = items.get(key)
		if (existing) {
			existing.gaps.push(b.line)
			continue
		}
		if (bet?.driver) {
			items.set(key, {
				objectId: bet.id,
				workspaceId: opts.workspaceId,
				type: 'bet',
				status: bet.status,
				driverId: bet.driver,
				gaps: [b.line],
			})
		} else if (b.driver && agents.has(b.driver)) {
			items.set(key, {
				objectId: b.id,
				workspaceId: opts.workspaceId,
				type: TARGET_TYPE,
				status: 'open',
				driverId: b.driver,
				gaps: [b.line],
			})
		}
	}
	return [...items.values()]
}
