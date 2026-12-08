import type { Database } from '@maskin/db'
import { events } from '@maskin/db/schema'
import { GATE_DECISION_ACTION, type GateOutcome, MANDATE_TIER_LABELS } from '@maskin/shared'
import type { MandateTier, ReplayControl } from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import { decideAction } from './decide'
import type { GateDecisionData } from './record'
import { loadMandateRows } from './rows'
import type { DecisionInputs, GroupLevel, MandateRowInput } from './types'
import { hasStoredInputs } from './why'
import { wordDecision } from './wording'

/**
 * The Replay: what a recorded decision would be under today's rules. It runs decideAction, the
 * same function the real gate runs, on the description and inputs stored with the decision and on
 * today's rows. It reads only: it writes no record, sends and releases nothing, changes no row, and
 * never calls the checker. What it cannot know today (the checker's result, the window, a floor
 * that depended on the text) is shown as then, and labelled.
 */

export interface ReplayRow {
	control: ReplayControl
	before: string
	now: string
	/** true when the two columns differ: the page marks the row. */
	differs: boolean
	/** Set where the now column is the then value because it cannot be read again. */
	note: string | null
}

export type ReplayResult =
	| {
			status: 'ok'
			thenOutcome: GateOutcome
			nowOutcome: GateOutcome
			/** true when the outcome would be different today. */
			changed: boolean
			/** One plain sentence, the page's headline. */
			summary: string
			thenWording: string
			nowWording: string
			rows: ReplayRow[]
	  }
	| { status: 'inputs_not_recorded'; message: string }

/** What today's rules are, as the replay reads them. */
export interface ReplayToday {
	rows: readonly MandateRowInput[]
	/** The group level of the action's tool group today. */
	level: GroupLevel
	/** 'now' when the level was read today, 'as_then' when it could not be and the old value stands. */
	levelSource: 'now' | 'as_then'
}

const OUTCOME_PHRASE: Record<GateOutcome, string> = {
	allow: 'went ahead',
	check: 'went ahead after the check',
	ask: 'asked a person',
	refuse: 'was refused',
}

const LEVEL_LABEL: Record<string, string> = {
	read: 'Read',
	draft: 'Draft',
	full: 'Full',
	unplaced: 'In no group',
}

const levelLabel = (level: GroupLevel | undefined): string =>
	level === undefined ? 'not recorded' : level === null ? 'No level' : (LEVEL_LABEL[level] ?? level)

const rowLabel = (tier: MandateTier | null | undefined): string =>
	tier ? MANDATE_TIER_LABELS[tier] : 'No row'

export function replayRecord(
	record: Partial<GateDecisionData> | null | undefined,
	today: ReplayToday,
): ReplayResult {
	if (!record || !hasStoredInputs(record) || !record.description || !record.inputs) {
		return {
			status: 'inputs_not_recorded',
			message: 'Inputs not recorded: this decision was made before the inputs were stored.',
		}
	}
	const description = record.description
	const thenInputs: DecisionInputs = record.inputs
	const thenOutcome: GateOutcome = record.outcome ?? 'refuse'
	const nowDecision = decideAction(description, today.rows, today.level)
	const nowOutcome = nowDecision.outcome

	const nowRow = nowDecision.inputs.rowId
		? (today.rows.find((r) => r.id === nowDecision.inputs.rowId) ?? null)
		: null
	const thenTier = record.policy?.tier ?? null
	const nowTier = nowRow?.tier ?? null
	const levelNote = today.levelSource === 'as_then' ? 'Level not re-read, shown as then.' : null

	const rows: ReplayRow[] = [
		{
			control: 'level',
			before: levelLabel(thenInputs.level),
			now: levelLabel(today.level),
			differs: thenInputs.level !== today.level,
			note: levelNote,
		},
		{
			control: 'row',
			before: rowLabel(thenTier),
			now: rowLabel(nowTier),
			differs: thenInputs.rowId !== nowDecision.inputs.rowId || thenTier !== nowTier,
			note: null,
		},
		{
			control: 'floor',
			before: thenInputs.floorId ?? 'None',
			now: nowDecision.inputs.floorId ?? 'None',
			differs: thenInputs.floorId !== nowDecision.inputs.floorId,
			note: 'The floor is read from what was stored, shown as then.',
		},
		{
			control: 'own_work',
			before: thenInputs.ownWork ? 'Yes' : 'No',
			now: nowDecision.inputs.ownWork ? 'Yes' : 'No',
			differs: thenInputs.ownWork !== nowDecision.inputs.ownWork,
			note: null,
		},
		{
			control: 'initiator',
			before: thenInputs.initiator,
			now: nowDecision.inputs.initiator,
			differs: thenInputs.initiator !== nowDecision.inputs.initiator,
			note: null,
		},
		{
			control: 'checker',
			before: record.check?.result ?? 'not recorded',
			now: record.check?.result ?? 'not recorded',
			differs: false,
			note: 'The checker is not called again, shown as then.',
		},
		{
			control: 'window',
			before: 'not recorded',
			now: 'not recorded',
			differs: false,
			note: 'Shown as then.',
		},
	]

	const thenWording =
		record.wording?.text ?? wordDecision({ ...nowDecision, outcome: thenOutcome }).text
	const nowWording = wordDecision(nowDecision).text
	const changed = thenOutcome !== nowOutcome
	const summary = changed
		? `Then it ${OUTCOME_PHRASE[thenOutcome]}. Today it ${OUTCOME_PHRASE[nowOutcome]}.`
		: `The same today: it ${OUTCOME_PHRASE[nowOutcome]}.`
	return {
		status: 'ok',
		thenOutcome,
		nowOutcome,
		changed,
		summary,
		thenWording,
		nowWording,
		rows,
	}
}

/**
 * Replays one stored decision against today's rows. Reads only. The level comes from
 * resolveLevel when the caller can read today's group level, and otherwise the stored level stands
 * and the level row says so.
 */
export async function replayStoredDecision(
	db: Database,
	p: {
		workspaceId: string
		decisionEventId: number
		resolveLevel?: (record: GateDecisionData) => Promise<GroupLevel>
	},
): Promise<ReplayResult | null> {
	const [row] = await db
		.select()
		.from(events)
		.where(
			and(
				eq(events.id, p.decisionEventId),
				eq(events.workspaceId, p.workspaceId),
				eq(events.action, GATE_DECISION_ACTION),
			),
		)
		.limit(1)
	if (!row) return null
	const record = (row.data ?? null) as Partial<GateDecisionData> | null
	if (!record || !hasStoredInputs(record) || !record.inputs)
		return replayRecord(record, {
			rows: [],
			level: null,
			levelSource: 'as_then',
		})
	const rows = await loadMandateRows(db, p.workspaceId)
	const levelNow = p.resolveLevel ? await p.resolveLevel(record as GateDecisionData) : undefined
	return replayRecord(record, {
		rows,
		level: levelNow === undefined ? record.inputs.level : levelNow,
		levelSource: levelNow === undefined ? 'as_then' : 'now',
	})
}
