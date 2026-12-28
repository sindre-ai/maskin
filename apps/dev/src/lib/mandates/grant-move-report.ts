import type { Grant } from '@mandat/api'
import type { Database } from '@maskin/db'
import { events } from '@maskin/db/schema'
import { GATE_DECISION_ACTION, type GateOutcome } from '@maskin/shared'
import { and, asc, eq, gte } from 'drizzle-orm'
import { decideAction } from './decide'
import { renderMigrationList } from './grant-migration'
import { planWorkspaceMove } from './grant-move'
import type { BuiltGrants } from './grant-move-rows'
import { decideByGrants } from './grants-parity'
import type { GateDecisionData } from './record'
import { SEND_KINDS } from './send-kinds'
import type { GroupLevel, MandateRowInput } from './types'
import { hasStoredInputs } from './why'

/**
 * The report a person reads before confirming a move: every migrated row, every row that needed
 * the fallback to a stricter rung, the replay of the last 30 days through the migrated grants, and
 * the shadow count of each new protection of spec v3 section 12. Reads only.
 */

const OUTCOME_RANK: Record<GateOutcome, number> = { allow: 0, check: 1, ask: 2, refuse: 3 }

/** Shadow protections, in one place: constants the CTO can change without a rebuild (spec 12.4, 12.6). */
export const SHADOW_DAYS = 30
export const DAILY_SEND_CAP = 20

export interface ReplayDiff {
	eventId: number
	agentId: string
	kind: string
	before: GateOutcome
	after: GateOutcome
}

export interface ReplayResult {
	days: number
	/** Decisions in the window. */
	total: number
	/** Decisions with the inputs a replay needs. */
	replayed: number
	/** The grants answer the same. */
	same: number
	/** The grants answer stricter: allowed by the fallback rule, each listed. */
	tighter: ReplayDiff[]
	/** The grants answer looser. Anything here fails the move. */
	looser: ReplayDiff[]
	/** The level was different when it was decided than it is today, so the old side cannot be redone. */
	levelChangedSince: number
}

export interface ShadowCount {
	id: string
	label: string
	/** How many of the last 30 days of decisions it would have stopped, or null when history cannot say. */
	wouldHaveStopped: number | null
	/** Why a count is missing, or how it was counted. */
	note: string
	/** When a person decides to turn it on or drop it: 30 days after it starts in shadow. */
	decideBy: string
}

export interface MoveReport {
	workspaceId: string
	list: string
	fallbackRows: string[]
	skippedLifts: string[]
	replay: ReplayResult
	shadow: ShadowCount[]
	/** The move may go ahead: nothing came out looser. */
	ok: boolean
}

export interface DecisionRow {
	id: number
	createdAt: Date
	record: Partial<GateDecisionData>
}

async function loadDecisions(
	db: Database,
	workspaceId: string,
	since: Date,
): Promise<DecisionRow[]> {
	const rows = await db
		.select({ id: events.id, data: events.data, createdAt: events.createdAt })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, workspaceId),
				eq(events.action, GATE_DECISION_ACTION),
				gte(events.createdAt, since),
			),
		)
		.orderBy(asc(events.id))
	return rows.map((r) => ({
		id: r.id,
		createdAt: r.createdAt ?? new Date(0),
		record: (r.data ?? {}) as Partial<GateDecisionData>,
	}))
}

/** The grants the move would write, as the lookup reads them. */
export function plannedAsGrants(built: Pick<BuiltGrants, 'grants'>): Grant[] {
	return built.grants.map((g, i) => ({
		id: g.id ?? `moved:${i}`,
		agentId: g.agentId,
		capability: g.capability,
		rung: g.rung,
		narrows: g.narrows,
		audience: g.audience,
		initiator: g.initiator,
		maxAmount: g.maxAmount,
		maxPerDay: g.maxPerDay,
		source: g.source,
		conversationId: g.conversationId,
		expiresAt: g.expiresAt,
	}))
}

/**
 * Each recorded decision of the window, decided again by the old gate and by the migrated grants on
 * the same inputs. The old side uses the level stored with the decision, so a decision made at a
 * level the agent no longer has is counted apart: the move did not change that.
 */
export function replayThroughGrants(p: {
	decisions: readonly DecisionRow[]
	rows: readonly MandateRowInput[]
	grants: readonly Grant[]
	/** The levels today's cells give per agent and kind, to tell a changed level from a changed answer. */
	levelsToday: (agentId: string, kind: string) => readonly GroupLevel[]
	days: number
}): ReplayResult {
	const out: ReplayResult = {
		days: p.days,
		total: p.decisions.length,
		replayed: 0,
		same: 0,
		tighter: [],
		looser: [],
		levelChangedSince: 0,
	}
	for (const d of p.decisions) {
		const { record } = d
		if (!hasStoredInputs(record) || !record.description || !record.inputs) continue
		const level = record.inputs.level
		const { description } = record
		if (!p.levelsToday(description.agentId, description.kind).includes(level)) {
			out.levelChangedSince += 1
			continue
		}
		out.replayed += 1
		const before = decideAction(description, p.rows, level).outcome
		const after = decideByGrants(description, p.rows, level, p.grants, {
			conversationId: record.delegation?.conversationId ?? null,
			now: d.createdAt,
		}).outcome
		const diff = {
			eventId: d.id,
			agentId: description.agentId,
			kind: description.kind,
			before,
			after,
		}
		if (OUTCOME_RANK[after] === OUTCOME_RANK[before]) out.same += 1
		else if (OUTCOME_RANK[after] > OUTCOME_RANK[before]) out.tighter.push(diff)
		else out.looser.push(diff)
	}
	return out
}

const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000)

/**
 * What each new protection of section 12 would have stopped in the last 30 days. Two can be
 * counted from the decision history; the rest cannot, and say so instead of showing a zero that
 * would read as "safe to turn on".
 */
export function shadowCounts(p: {
	decisions: readonly DecisionRow[]
	startedAt: Date
}): ShadowCount[] {
	const decideBy = addDays(p.startedAt, SHADOW_DAYS).toISOString().slice(0, 10)
	const sendKinds = new Set<string>(SEND_KINDS)

	// Daily send cap: sends that went out (allow) or waited for release (check), one per decision,
	// beyond the cap in a day for one agent and kind. A batch counts as one here (the record holds
	// no item count), so this is a floor.
	const perDay = new Map<string, number>()
	let overCap = 0
	for (const d of p.decisions) {
		const r = d.record
		if (!r.description || !r.outcome || !sendKinds.has(r.description.kind)) continue
		if (r.outcome !== 'allow' && r.outcome !== 'check') continue
		const key = `${r.description.agentId}|${r.description.kind}|${d.createdAt.toISOString().slice(0, 10)}`
		const n = (perDay.get(key) ?? 0) + 1
		perDay.set(key, n)
		if (n > DAILY_SEND_CAP) overCap += 1
	}

	// Handoff cap: a session started by another session that was let do more than its starter was
	// on the same kind. The starter's last recorded answer on the kind stands for its effective rung.
	const bySession = new Map<string, Array<{ kind: string; outcome: GateOutcome }>>()
	for (const d of p.decisions) {
		const sid = d.record.delegation?.sessionId
		if (!sid || !d.record.description || !d.record.outcome) continue
		const list = bySession.get(sid) ?? []
		list.push({ kind: d.record.description.kind, outcome: d.record.outcome })
		bySession.set(sid, list)
	}
	let handoff = 0
	let handoffUnknown = 0
	for (const d of p.decisions) {
		const parent = d.record.delegation?.spawnedBySessionId
		if (!parent || !d.record.description || !d.record.outcome) continue
		const last = [...(bySession.get(parent) ?? [])]
			.reverse()
			.find((x) => x.kind === d.record.description?.kind)
		if (!last) {
			handoffUnknown += 1
			continue
		}
		if (OUTCOME_RANK[d.record.outcome] < OUTCOME_RANK[last.outcome]) handoff += 1
	}

	return [
		{
			id: 'outside_content_ceiling',
			label: 'Outside content ceiling',
			wouldHaveStopped: null,
			note: `Not countable: the trigger origin was never recorded. Counting since the deploy date, ${p.startedAt.toISOString().slice(0, 10)}.`,
			decideBy,
		},
		{
			id: 'handoff_cap',
			label: 'Handoff cap',
			wouldHaveStopped: handoff,
			note: `Counted from the starter session's last recorded answer on the same kind. ${handoffUnknown} handoff decision(s) had no starter answer to compare, so this is a floor.`,
			decideBy,
		},
		{
			id: 'daily_send_cap',
			label: `Daily send cap (${DAILY_SEND_CAP})`,
			wouldHaveStopped: overCap,
			note: 'Sends past the cap in one day for one agent and kind. A batch counts as one send, so this is a floor. Change and delete caps need the tool tags and are not counted here.',
			decideBy,
		},
		{
			id: 'person_only_grant_changes',
			label: 'Only a person changes grants',
			wouldHaveStopped: null,
			note: 'Not countable: no record ties agent calls of the access tools to a decision. The CTO and Sebastian should treat the count as unknown, not zero, before switching it on day one.',
			decideBy,
		},
	]
}

const FLAG_WORDS: Record<string, string> = {
	row_refused_direct_calls_is_off:
		'A Check then do or Do and tell row refused direct calls; now Off, never Ask.',
	ungrouped_draft_needs_tagging: 'Draft on writes in no group; tagging must keep that.',
	groups_share_capability_strictest:
		'Two groups share one capability; the stricter rung was kept for both.',
	duplicate_scope_strictest: 'Two rows landed on one scope; the stricter was kept.',
}

export async function buildMoveReport(
	db: Database,
	p: { workspaceId: string; now?: Date; days?: number },
): Promise<MoveReport> {
	const now = p.now ?? new Date()
	const days = p.days ?? SHADOW_DAYS
	const moved = await planWorkspaceMove(db, p.workspaceId, now)
	const decisions = await loadDecisions(db, p.workspaceId, addDays(now, -days))
	const grants = plannedAsGrants(moved.built)

	const levelsToday = (agentId: string, kind: string): GroupLevel[] => {
		const out = new Set<GroupLevel>()
		for (const cell of moved.input.cells) {
			if (cell.agentId !== agentId || !cell.capability.kinds.includes(kind)) continue
			out.add(cell.level === 'none' ? null : cell.level === 'read_write' ? 'full' : cell.level)
		}
		// A write tool in no group is unplaced; its recorded level is not one of the cells'.
		out.add('unplaced')
		return [...out]
	}
	const replay = replayThroughGrants({
		decisions,
		rows: moved.input.rows,
		grants,
		levelsToday,
		days,
	})

	const names = moved.input.names
	const agent = (id: string | null) =>
		id === null ? 'Every agent without its own row' : (names.agents[id] ?? id)
	const fallbackRows = moved.built.grants
		.filter((g) => g.flags.length > 0)
		.map(
			(g) =>
				`- ${agent(g.agentId)}, ${g.capability}: ${g.rung} [${g.flags.map((f) => FLAG_WORDS[f] ?? f).join(' ')}] [from ${g.origin.join(', ')}]`,
		)
	const skippedLifts = moved.built.skippedLifts.map(
		(s) =>
			`- ${agent(s.agentId)}, ${s.capability}: not carried (${s.because.replaceAll('_', ' ')}) [from ${s.source}]`,
	)
	const grantLines = moved.built.grants.map((g) => {
		const scope = [
			g.audience && `audience ${g.audience}`,
			g.initiator && `initiator ${g.initiator}`,
			g.maxAmount != null && `above ${g.maxAmount} asks`,
			g.maxPerDay != null && `from ${g.maxPerDay} a day asks`,
			g.conversationId && `this chat only, until ${g.expiresAt?.toISOString()}`,
		]
			.filter(Boolean)
			.join('; ')
		return `- ${agent(g.agentId)}, ${g.capability}: ${g.rung}${g.narrows ? ' (exception)' : ''}${scope ? ` (${scope})` : ''} [from ${g.origin.join(', ')}]`
	})
	return {
		workspaceId: p.workspaceId,
		list: [
			'Rows the move writes:',
			...grantLines,
			'',
			'Plan by level and rule (what each old row became):',
			renderMigrationList(moved.plan, names),
		].join('\n'),
		fallbackRows,
		skippedLifts,
		replay,
		shadow: shadowCounts({ decisions, startedAt: now }),
		ok: replay.looser.length === 0,
	}
}

export function renderMoveReport(r: MoveReport): string {
	const lines = [
		`# Move to grants, workspace ${r.workspaceId}`,
		'',
		`Replay of the last ${r.replay.days} days: ${r.replay.total} decisions, ${r.replay.replayed} replayed, ${r.replay.same} the same, ${r.replay.tighter.length} stricter, ${r.replay.looser.length} looser, ${r.replay.levelChangedSince} at a level that has changed since.`,
		!r.ok
			? 'Result: FAILED, some answers came out looser. Do not move.'
			: r.replay.replayed === 0
				? 'Result: nothing could be compared, no decision of the window was replayed. This is not proof that nothing opens.'
				: 'Result: nothing came out looser.',
		'',
		'## Rows that needed the fallback',
		...(r.fallbackRows.length > 0 ? r.fallbackRows : ['None.']),
		'',
		'## Chat allows not carried',
		...(r.skippedLifts.length > 0 ? r.skippedLifts : ['None.']),
		'',
		'## Decisions that now come out stricter',
		...(r.replay.tighter.length > 0
			? r.replay.tighter.map(
					(d) => `- event ${d.eventId}, agent ${d.agentId}, ${d.kind}: ${d.before} to ${d.after}`,
				)
			: ['None.']),
		'',
		'## Decisions that would come out looser (must be none)',
		...(r.replay.looser.length > 0
			? r.replay.looser.map(
					(d) => `- event ${d.eventId}, agent ${d.agentId}, ${d.kind}: ${d.before} to ${d.after}`,
				)
			: ['None.']),
		'',
		'## Shadow counts, last 30 days',
		...r.shadow.map(
			(s) =>
				`- ${s.label}: ${s.wouldHaveStopped === null ? 'not countable' : `${s.wouldHaveStopped} would have stopped`}. ${s.note} Decide by ${s.decideBy}.`,
		),
		'',
		'## Every migrated row',
		r.list,
	]
	return lines.join('\n')
}
