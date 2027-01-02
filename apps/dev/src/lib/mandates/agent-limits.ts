import { type CapabilityTag, dailyCountCap, dailySpendCap } from '@mandat/api'
import type { Database } from '@maskin/db'
import { events, agentCaps, heldSends } from '@maskin/db/schema'
import { DEFAULT_RELEASE_WINDOW_SECONDS, heldSendActions, heldSendStatusLine } from '@maskin/shared'
import { and, desc, eq, gte, inArray, or, sql } from 'drizzle-orm'
import {
	ACCESS_DAILY_COUNT_ACTION,
	agentStopKind,
	countSpendToday,
	loadAgentCaps,
} from './resolver'

/**
 * What one agent did today and what it may still do (bet "One access system for agents", task
 * "Cap sends and spend, pause on bursts", part c). Read from the same daily counter the caps are
 * compared with, so the list cannot disagree with the gate about "today".
 *
 * Also the one place a person changes the limits of one agent: the send cap, the spend cap and the
 * cancel window. Only a person writes them (the route checks), and a value outside the choices the
 * page offers is refused here, so a tampered request cannot set a cap of 1000000.
 */

export const SEND_CAP_CHOICES = [10, 20, 50] as const
/** kr a day. "none" is not a number: it is its own choice. */
export const SPEND_CAP_CHOICES = [500, 2000] as const
export const CANCEL_WINDOW_CHOICES = [1, 5, 15] as const

/** The day the counter writes under (UTC, as in resolver.ts). */
const today = (): string => new Date().toISOString().slice(0, 10)

export interface CountLine {
	/** What is counted: the capability (email, slack, ...) of the gate. */
	capability: string
	tag: string
	used: number
	/** The cap for this tag today. Null: no cap. */
	limit: number | null
}

export interface ActivityLine {
	at: string
	capability: string
	tag: string
	/** Items this line counted (an email to three people counts three). */
	count: number
}

export interface WaitingLine {
	id: string
	kind: string
	tool_name: string | null
	release_at: string
	status_line: string
	cancel: boolean
	/** Why a call went back to a person. Set only for a returned call. */
	ask_cause: string | null
}

export interface ActivityToday {
	agent_id: string
	day: string
	paused: boolean
	counts: CountLine[]
	spend: { used_kr: number; limit_kr: number | null }
	cancel_window_minutes: number
	/** The limits a person set. Null for a field left at its default. */
	set: {
		send_cap: number | null
		spend_cap: number | 'none' | null
		cancel_window_minutes: number | null
	}
	waiting: WaitingLine[]
	counted: ActivityLine[]
}

/** The most lines of "counted today" one answer carries. */
const MAX_LINES = 100

export async function loadActivityToday(
	db: Database,
	p: { workspaceId: string; agentId: string },
): Promise<ActivityToday> {
	const day = today()
	const [caps, spendUsed, stopKind, capRow] = await Promise.all([
		loadAgentCaps(db, p),
		countSpendToday(db, p),
		agentStopKind(db, p.workspaceId, p.agentId),
		db
			.select()
			.from(agentCaps)
			.where(and(eq(agentCaps.workspaceId, p.workspaceId), eq(agentCaps.agentId, p.agentId)))
			.limit(1)
			.then((rows) => rows[0] ?? null),
	])

	// One row per count the gate wrote for this agent today under a capability and a tag. Kind and
	// spend counters use other keys and carry no capability, so they are not lines of this list.
	const counted = await db
		.select({
			at: events.createdAt,
			capability: sql<string>`${events.data}->>'capability'`,
			tag: sql<string>`${events.data}->>'tag'`,
			count: sql<string>`coalesce(${events.data}->>'count', '1')`,
		})
		.from(events)
		.where(
			and(
				eq(events.workspaceId, p.workspaceId),
				eq(events.action, ACCESS_DAILY_COUNT_ACTION),
				eq(events.entityId, p.agentId),
				sql`${events.data}->>'day' = ${day}`,
				sql`${events.data}->>'capability' is not null`,
			),
		)
		.orderBy(desc(events.createdAt))

	const usedBy = new Map<string, CountLine>()
	for (const row of counted) {
		const key = `${row.capability}\u0000${row.tag}`
		const found = usedBy.get(key)
		const n = Number(row.count) || 0
		if (found) found.used += n
		else {
			usedBy.set(key, {
				capability: row.capability,
				tag: row.tag,
				used: n,
				limit: dailyCountCap(row.tag as CapabilityTag, caps) ?? null,
			})
		}
	}

	const startOfDay = new Date(`${day}T00:00:00.000Z`)
	const held = await db
		.select()
		.from(heldSends)
		.where(
			and(
				eq(heldSends.workspaceId, p.workspaceId),
				eq(heldSends.agentId, p.agentId),
				or(
					inArray(heldSends.status, ['held', 'claimed']),
					// A delayed call that went back to Ask has no card and no arguments left, so
					// this list is the only place a person sees that it was not sent.
					and(eq(heldSends.kind, 'tool_call'), eq(heldSends.status, 'asked')),
				),
				gte(heldSends.createdAt, startOfDay),
			),
		)
		.orderBy(heldSends.releaseAt)
		.limit(MAX_LINES)

	const windowMinutes = capRow?.cancelWindowMinutes ?? DEFAULT_RELEASE_WINDOW_SECONDS / 60
	return {
		agent_id: p.agentId,
		day,
		paused: stopKind !== null,
		counts: [...usedBy.values()].sort(
			(a, b) => a.capability.localeCompare(b.capability) || a.tag.localeCompare(b.tag),
		),
		spend: { used_kr: spendUsed, limit_kr: dailySpendCap(caps) },
		cancel_window_minutes: windowMinutes,
		set: {
			send_cap: capRow?.sendCap ?? null,
			spend_cap: capRow?.spendCapNone ? 'none' : (capRow?.spendCap ?? null),
			cancel_window_minutes: capRow?.cancelWindowMinutes ?? null,
		},
		waiting: held.map((r) => ({
			id: r.id,
			kind: r.kind,
			tool_name: r.toolName ?? null,
			release_at: r.releaseAt.toISOString(),
			status_line: heldSendStatusLine({
				status: r.status,
				releaseAt: r.releaseAt,
				settledAt: r.settledAt,
				timezone: null,
			}),
			cancel: heldSendActions(r.status).cancel,
			ask_cause: r.status === 'asked' ? (r.askCause ?? null) : null,
		})),
		counted: counted.slice(0, MAX_LINES).map((r) => ({
			at: r.at?.toISOString() ?? '',
			capability: r.capability,
			tag: r.tag,
			count: Number(r.count) || 0,
		})),
	}
}

export interface LimitsInput {
	/** Left out: unchanged. Null: back to the default. */
	send_cap?: (typeof SEND_CAP_CHOICES)[number] | null
	/** A number of kr, "none" for no spend cap, null for the default. Left out: unchanged. */
	spend_cap?: (typeof SPEND_CAP_CHOICES)[number] | 'none' | null
	cancel_window_minutes?: (typeof CANCEL_WINDOW_CHOICES)[number] | null
}

/** Writes the limits a person picked for one agent. Only the fields sent change. */
export async function setAgentLimits(
	db: Database,
	p: { workspaceId: string; agentId: string; setBy: string; limits: LimitsInput },
): Promise<void> {
	const { limits } = p
	const patch: Partial<typeof agentCaps.$inferInsert> = {}
	if (limits.send_cap !== undefined) patch.sendCap = limits.send_cap
	if (limits.spend_cap !== undefined) {
		patch.spendCapNone = limits.spend_cap === 'none'
		patch.spendCap = typeof limits.spend_cap === 'number' ? limits.spend_cap : null
	}
	if (limits.cancel_window_minutes !== undefined) {
		patch.cancelWindowMinutes = limits.cancel_window_minutes
	}
	if (Object.keys(patch).length === 0) return
	await db
		.insert(agentCaps)
		.values({ workspaceId: p.workspaceId, agentId: p.agentId, setBy: p.setBy, ...patch })
		.onConflictDoUpdate({
			target: [agentCaps.workspaceId, agentCaps.agentId],
			set: { ...patch, setBy: p.setBy, setAt: sql`now()` },
		})
}
