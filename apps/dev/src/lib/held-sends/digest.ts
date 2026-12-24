import type { Database } from '@maskin/db'
import { actors, heldSends, notificationPreferences } from '@maskin/db/schema'
import { heldSendActions, heldSendStatusLine } from '@maskin/shared'
import { and, eq, gte, inArray, lt, or, sql } from 'drizzle-orm'
import { isDigestMonday, pickMondaySample } from '../auto-action-sample'
import { type StandingRuleOffer, listStandingRuleOffers } from '../mandates/overview'

/**
 * The daily digest of auto-actions (spec section 8): what was done, checked, cancelled and sent
 * back to a person, plus the rows that dropped, each with the Why link and the taps that are
 * open for it. This builds the lines from the held sends. The owning agent writes the briefing
 * from them and adds the needs-you lines, which are For You items it already reads.
 *
 * Ids, categories and times only. A line never carries message text, a recipient or a title.
 */

export const DIGEST_WINDOW_MS = 24 * 60 * 60_000

export interface DigestLine {
	/** The action id (the held send's id). */
	action_id: string
	object_id: string
	kind: string
	agent_id: string
	agent_name: string | null
	tier: 'check_then_do' | 'do_and_tell'
	/** When the line happened: released, cancelled, sent back or dropped. */
	at: string
	/** The Why page of this action, a path on the web app (/{workspace}/why/{object}). */
	why_path: string
	/** One honest sentence: "Sent 14:20", "Cancelled 14:05", or "Waiting, cancel until 14:20". */
	status_line: string
	/** When the action releases, or released if it was never cancelled or sent back. */
	release_at: string
	/** The taps that make sense now. A digest line is after the fact, so mostly Mark wrong. */
	actions: { cancel: boolean; mark_wrong: boolean }
	hold_until_digest: boolean
	/** Set once a person opened a digest that listed this action. */
	digest_opened_at: string | null
	/** Taps open for this line, each a path the app calls with POST. */
	taps: {
		/** Only after release: Mark wrong, "it should not have gone". Drops the row once. */
		not_gone: string | null
		/** Only for a row that dropped and was not put back yet. */
		put_back: string | null
	}
	cancel_reason?: 'wrong' | 'changed_mind' | null
	ask_cause?: string | null
	dropped_from_tier?: string | null
	dropped_to_tier?: string | null
	drop_cause?: string | null
}

export interface SampleLine {
	action_id: string
	object_id: string
	kind: string
	agent_id: string
	agent_name: string | null
	released_at: string
	why_path: string
	/** Shown without the checker's verdict, so the person judges it blind. */
	blind: true
}

export interface AutoActionDigest {
	workspace_id: string
	since: string
	until: string
	done: DigestLine[]
	checked: DigestLine[]
	cancelled: DigestLine[]
	back_to_ask: DigestLine[]
	row_drops: DigestLine[]
	/** Five released actions of the last 7 days, on Mondays only. Empty otherwise. */
	monday_sample: SampleLine[]
	/** Standing rules the checker earned: ten clean approvals where it agreed. One tap writes one. */
	offers: StandingRuleOffer[]
	is_monday: boolean
	counts: Record<'done' | 'checked' | 'cancelled' | 'back_to_ask' | 'row_drops', number>
}

type Row = typeof heldSends.$inferSelect

const whyPath = (r: Row) => `/${r.workspaceId}/why/${r.objectId}`

function line(r: Row, at: Date, names: Map<string, string>, timezone: string | null): DigestLine {
	const dropped = !!r.droppedAt
	return {
		action_id: r.id,
		object_id: r.objectId,
		kind: r.kind,
		agent_id: r.agentId,
		agent_name: names.get(r.agentId) ?? null,
		tier: r.tier,
		at: at.toISOString(),
		why_path: whyPath(r),
		status_line: heldSendStatusLine({
			status: r.status,
			releaseAt: r.releaseAt,
			settledAt: r.settledAt,
			timezone,
		}),
		release_at: r.releaseAt.toISOString(),
		actions: heldSendActions(r.status),
		hold_until_digest: r.holdUntilDigest,
		digest_opened_at: r.digestOpenedAt?.toISOString() ?? null,
		taps: {
			not_gone: r.status === 'released' && !dropped ? `/api/held-sends/${r.id}/not-gone` : null,
			put_back:
				dropped && !r.putBackAt && r.droppedFromTier ? `/api/held-sends/${r.id}/put-back` : null,
		},
		...(r.status === 'cancelled' ? { cancel_reason: r.cancelReason ?? null } : {}),
		...(r.status === 'asked' || r.status === 'failed' ? { ask_cause: r.askCause ?? null } : {}),
		...(dropped
			? {
					dropped_from_tier: r.droppedFromTier ?? null,
					dropped_to_tier: r.droppedToTier ?? null,
					drop_cause: r.droppedCause ?? null,
				}
			: {}),
	}
}

/** The person's local date (YYYY-MM-DD), the seed that keeps a re-run of one morning stable. */
function localDate(now: Date, timezone: string | null): string {
	const fmt = (tz: string) =>
		new Intl.DateTimeFormat('en-CA', {
			timeZone: tz,
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
		}).format(now)
	try {
		return fmt(timezone ?? 'UTC')
	} catch {
		return fmt('UTC')
	}
}

export async function timezoneOf(db: Database, actorId: string): Promise<string | null> {
	const [row] = await db
		.select({ timezone: notificationPreferences.timezone })
		.from(notificationPreferences)
		.where(eq(notificationPreferences.actorId, actorId))
		.limit(1)
	return row?.timezone ?? null
}

export async function buildAutoActionDigest(
	db: Database,
	params: { workspaceId: string; now?: Date; since?: Date; timezone?: string | null },
): Promise<AutoActionDigest> {
	const now = params.now ?? new Date()
	const since = params.since ?? new Date(now.getTime() - DIGEST_WINDOW_MS)
	const timezone = params.timezone ?? null

	const rows = await db
		.select()
		.from(heldSends)
		.where(
			and(
				eq(heldSends.workspaceId, params.workspaceId),
				or(
					and(
						gte(heldSends.settledAt, since),
						lt(heldSends.settledAt, new Date(now.getTime() + 1)),
					),
					and(
						gte(heldSends.droppedAt, since),
						lt(heldSends.droppedAt, new Date(now.getTime() + 1)),
					),
				),
			),
		)
	const agentIds = [...new Set(rows.map((r) => r.agentId))]
	const names = new Map<string, string>()
	if (agentIds.length > 0) {
		for (const a of await db
			.select({ id: actors.id, name: actors.name })
			.from(actors)
			.where(inArray(actors.id, agentIds))) {
			names.set(a.id, a.name)
		}
	}

	const inWindow = (d: Date | null) => !!d && d >= since && d <= now
	const done: DigestLine[] = []
	const checked: DigestLine[] = []
	const cancelled: DigestLine[] = []
	const backToAsk: DigestLine[] = []
	const rowDrops: DigestLine[] = []
	for (const r of rows) {
		const settled = r.settledAt
		if (r.status === 'released' && inWindow(settled) && settled) {
			;(r.tier === 'check_then_do' ? checked : done).push(line(r, settled, names, timezone))
		} else if (r.status === 'cancelled' && inWindow(settled) && settled) {
			cancelled.push(line(r, settled, names, timezone))
		} else if ((r.status === 'asked' || r.status === 'failed') && inWindow(settled) && settled) {
			backToAsk.push(line(r, settled, names, timezone))
		}
		if (r.droppedAt && inWindow(r.droppedAt)) rowDrops.push(line(r, r.droppedAt, names, timezone))
	}
	const byTime = (a: DigestLine, b: DigestLine) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)
	for (const list of [done, checked, cancelled, backToAsk, rowDrops]) list.sort(byTime)

	const isMonday = isDigestMonday(now, timezone)
	let sample: SampleLine[] = []
	if (isMonday) {
		const released = await db
			.select()
			.from(heldSends)
			.where(
				and(
					eq(heldSends.workspaceId, params.workspaceId),
					eq(heldSends.status, 'released'),
					sql`${heldSends.settledAt} IS NOT NULL`,
				),
			)
		const picked = pickMondaySample(
			released.flatMap((r) => (r.settledAt ? [{ id: r.id, releasedAt: r.settledAt, row: r }] : [])),
			{ now, seed: localDate(now, timezone) },
		)
		const sampleNames = new Map(names)
		const missing = [...new Set(picked.map((p) => p.row.agentId))].filter(
			(id) => !sampleNames.has(id),
		)
		if (missing.length > 0) {
			for (const a of await db
				.select({ id: actors.id, name: actors.name })
				.from(actors)
				.where(inArray(actors.id, missing))) {
				sampleNames.set(a.id, a.name)
			}
		}
		sample = picked.map((p) => ({
			action_id: p.row.id,
			object_id: p.row.objectId,
			kind: p.row.kind,
			agent_id: p.row.agentId,
			agent_name: sampleNames.get(p.row.agentId) ?? null,
			released_at: p.releasedAt.toISOString(),
			why_path: whyPath(p.row),
			blind: true as const,
		}))
	}

	const offers = await listStandingRuleOffers(db, params.workspaceId)

	return {
		workspace_id: params.workspaceId,
		since: since.toISOString(),
		until: now.toISOString(),
		done,
		checked,
		cancelled,
		back_to_ask: backToAsk,
		row_drops: rowDrops,
		monday_sample: sample,
		offers,
		is_monday: isMonday,
		counts: {
			done: done.length,
			checked: checked.length,
			cancelled: cancelled.length,
			back_to_ask: backToAsk.length,
			row_drops: rowDrops.length,
		},
	}
}

/**
 * Writes the digest-opened signal: a person opened a digest that listed these actions. Set once,
 * the first time, and only for actions of this workspace. The digest bet calls it when its mail or
 * page is opened and reads digest_opened_at back; this bet only keeps the place. Returns how many
 * actions were marked.
 */
export async function markDigestOpened(
	db: Database,
	params: { workspaceId: string; actionIds: string[]; at?: Date },
): Promise<number> {
	if (params.actionIds.length === 0) return 0
	const marked = await db
		.update(heldSends)
		.set({ digestOpenedAt: params.at ?? new Date() })
		.where(
			and(
				eq(heldSends.workspaceId, params.workspaceId),
				inArray(heldSends.id, params.actionIds),
				sql`${heldSends.digestOpenedAt} IS NULL`,
			),
		)
		.returning({ id: heldSends.id })
	return marked.length
}
