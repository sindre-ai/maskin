/**
 * work-shadow-report.ts — what switching work items to enforce would have stopped.
 *
 * In shadow mode a start that shares a claim with a live item is written as a `coalesced` item and
 * still runs. This report reads those items after the shadow week and answers, per trigger pair and
 * per cron: how many starts would have been coalesced (N), how many follow-up runs would have
 * replaced them (M), and whether any job would have been dropped.
 *
 * - N: coalesced items in the group.
 * - M: follow-ups. A follow-up is one run per live item that absorbed starts, so M counts the
 *   distinct items the group coalesced into. A start whose live item is unknown (the live session
 *   had no record) counts as its own follow-up, and is shown as `unlinked`.
 * - Would drop: a start from one trigger coalesced into an item of a different trigger, where the
 *   starting trigger is not on dedup_scope = 'trigger'. Two different jobs would have merged into
 *   one run. The pre-enforce script (set-trigger-dedup-scope.ts) removes these.
 *
 * Enforce is refused while any cron shows M below N or any would-drop row exists.
 * Docs: docs/reference/work.md.
 */
import type { Database } from '@maskin/db'
import { triggers, workItems } from '@maskin/db/schema'
import { and, desc, eq, gte } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'

export const SHADOW_REPORT_DEFAULT_DAYS = 7
/** Rows read per report. A report that hits it says so, and the numbers are then a floor. */
export const SHADOW_REPORT_ROW_CAP = 50_000

export type ShadowReportRowKind = 'cron' | 'trigger_pair' | 'other'

export interface ShadowReportRow {
	kind: ShadowReportRowKind
	/** The trigger whose start was coalesced. Null for starts with no trigger. */
	triggerId: string | null
	triggerName: string | null
	/** The trigger of the live item it coalesced into, for a trigger pair. */
	holderTriggerId: string | null
	holderTriggerName: string | null
	/** Why the start happened (the cause of the coalesced items). */
	cause: string
	wouldCoalesce: number
	followUps: number
	/** Of the followUps, how many have no known live item. */
	unlinked: number
	/** Starts of a different job merged into this holder's run. */
	wouldDrop: number
}

export interface ShadowReport {
	workspaceId: string
	since: string
	rows: ShadowReportRow[]
	/** True when the row cap was hit: the numbers are a floor. */
	truncated: boolean
	/** Empty means enforce may be switched on. */
	enforceBlockers: string[]
}

interface CoalescedRow {
	cause: string
	triggerId: string | null
	triggerName: string | null
	triggerScope: string | null
	coalescedInto: string | null
	holderTriggerId: string | null
	holderTriggerName: string | null
}

/** A start of one job merged into the run of another job. */
function isCrossJob(r: CoalescedRow): boolean {
	return (
		r.triggerId !== null &&
		r.holderTriggerId !== null &&
		r.triggerId !== r.holderTriggerId &&
		r.triggerScope !== 'trigger'
	)
}

function kindOf(r: CoalescedRow): ShadowReportRowKind {
	if (r.cause === 'trigger_cron') return 'cron'
	return r.triggerId ? 'trigger_pair' : 'other'
}

function groupKey(r: CoalescedRow, kind: ShadowReportRowKind): string {
	if (kind === 'cron') return `cron:${r.triggerId ?? ''}`
	if (kind === 'trigger_pair') return `pair:${r.triggerId}:${r.holderTriggerId ?? ''}`
	return `other:${r.cause}`
}

/** Pure: turns coalesced rows into report rows. Exported for the tests. */
export function summariseCoalesced(rows: CoalescedRow[]): ShadowReportRow[] {
	const groups = new Map<string, { row: ShadowReportRow; holders: Set<string> }>()
	for (const r of rows) {
		const kind = kindOf(r)
		const key = groupKey(r, kind)
		let group = groups.get(key)
		if (!group) {
			group = {
				row: {
					kind,
					triggerId: r.triggerId,
					triggerName: r.triggerName,
					holderTriggerId: kind === 'trigger_pair' ? r.holderTriggerId : null,
					holderTriggerName: kind === 'trigger_pair' ? r.holderTriggerName : null,
					cause: r.cause,
					wouldCoalesce: 0,
					followUps: 0,
					unlinked: 0,
					wouldDrop: 0,
				},
				holders: new Set(),
			}
			groups.set(key, group)
		}
		group.row.wouldCoalesce += 1
		if (r.coalescedInto) group.holders.add(r.coalescedInto)
		else group.row.unlinked += 1
		if (isCrossJob(r)) group.row.wouldDrop += 1
	}
	return [...groups.values()]
		.map(({ row, holders }) => ({ ...row, followUps: holders.size + row.unlinked }))
		.sort(
			(a, b) =>
				b.wouldDrop - a.wouldDrop ||
				b.wouldCoalesce - a.wouldCoalesce ||
				a.kind.localeCompare(b.kind) ||
				(a.triggerName ?? '').localeCompare(b.triggerName ?? ''),
		)
}

function label(name: string | null, id: string | null): string {
	return name ?? id ?? 'no trigger'
}

/** The reasons enforce must stay off. Empty when the report is clean. */
export function enforceBlockersFor(rows: ShadowReportRow[]): string[] {
	const blockers: string[] = []
	for (const r of rows) {
		if (r.kind === 'cron' && r.followUps < r.wouldCoalesce) {
			blockers.push(
				`cron "${label(r.triggerName, r.triggerId)}": ${r.wouldCoalesce} fires would coalesce into ${r.followUps} follow-ups`,
			)
		}
		if (r.wouldDrop > 0) {
			blockers.push(
				`would drop: "${label(r.triggerName, r.triggerId)}" merges into "${label(r.holderTriggerName, r.holderTriggerId)}" ${r.wouldDrop} times`,
			)
		}
	}
	return blockers
}

export async function buildShadowReport(
	db: Database,
	workspaceId: string,
	opts: { since?: Date } = {},
): Promise<ShadowReport> {
	const since = opts.since ?? new Date(Date.now() - SHADOW_REPORT_DEFAULT_DAYS * 86_400_000)
	const holder = alias(workItems, 'holder')
	const holderTrigger = alias(triggers, 'holder_trigger')
	const found = await db
		.select({
			cause: workItems.cause,
			triggerId: workItems.triggerId,
			triggerName: triggers.name,
			triggerScope: triggers.dedupScope,
			coalescedInto: workItems.coalescedInto,
			holderTriggerId: holder.triggerId,
			holderTriggerName: holderTrigger.name,
		})
		.from(workItems)
		.leftJoin(triggers, eq(triggers.id, workItems.triggerId))
		.leftJoin(holder, eq(holder.id, workItems.coalescedInto))
		.leftJoin(holderTrigger, eq(holderTrigger.id, holder.triggerId))
		.where(
			and(
				eq(workItems.workspaceId, workspaceId),
				eq(workItems.state, 'coalesced'),
				eq(workItems.mode, 'shadow'),
				gte(workItems.createdAt, since),
			),
		)
		.orderBy(desc(workItems.createdAt))
		.limit(SHADOW_REPORT_ROW_CAP + 1)

	const truncated = found.length > SHADOW_REPORT_ROW_CAP
	const rows = summariseCoalesced(found.slice(0, SHADOW_REPORT_ROW_CAP))
	const enforceBlockers = enforceBlockersFor(rows)
	if (truncated) enforceBlockers.push('the report hit its row cap, so its numbers are a floor')
	return { workspaceId, since: since.toISOString(), rows, truncated, enforceBlockers }
}

/** Plain text for a person: one line per group, then the verdict. */
export function formatShadowReport(report: ShadowReport): string {
	const lines = [`Shadow report for ${report.workspaceId} since ${report.since}`]
	if (report.rows.length === 0) lines.push('No start would have been coalesced.')
	for (const r of report.rows) {
		const who =
			r.kind === 'trigger_pair'
				? `pair "${label(r.triggerName, r.triggerId)}" into "${label(r.holderTriggerName, r.holderTriggerId)}"`
				: r.kind === 'cron'
					? `cron "${label(r.triggerName, r.triggerId)}"`
					: `other (${r.cause})`
		const unlinked = r.unlinked > 0 ? ` (${r.unlinked} unlinked)` : ''
		const drop = r.wouldDrop > 0 ? `, WOULD DROP ${r.wouldDrop}` : ''
		lines.push(
			`${who}: would coalesce ${r.wouldCoalesce}, follow-ups ${r.followUps}${unlinked}${drop}`,
		)
	}
	if (report.truncated) {
		lines.push(`Row cap of ${SHADOW_REPORT_ROW_CAP} reached: the numbers above are a floor.`)
	}
	lines.push(
		report.enforceBlockers.length === 0
			? 'Enforce: allowed.'
			: `Enforce: refused.\n${report.enforceBlockers.map((b) => `- ${b}`).join('\n')}`,
	)
	return lines.join('\n')
}
