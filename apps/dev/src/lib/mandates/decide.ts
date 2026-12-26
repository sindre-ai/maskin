import type { GateOutcome, MandateAudience, MandateInitiator, MandateTier } from '@maskin/shared'
import type {
	ActionDescription,
	DecisionCause,
	DecisionInputs,
	GateDecision,
	GroupLevel,
	MandateRowInput,
} from './types'

/**
 * The one decision: allow, check, ask or refuse, as a function of the description, the rows and
 * the group level, and nothing else. No clock, no database, no setting is read here, so the real
 * gate and the replay of a recorded decision call the same function and cannot drift apart.
 *
 * Order of the answer:
 *   1. a read is allowed (reads do not reach the gate)
 *   2. level Read refuses, and nothing lifts it: not a row, a floor, own work or a chat Allow
 *   3. a hard floor asks (a person's tap on the exact text), whatever the level and the rows
 *   4. own new work, internal, needs no new ask
 *   5. the strictest of the level and the matching row; a Check then do row on a Draft group is the
 *      owner's standing approval, so it replaces the person's tap with the check
 *   6. a Do and tell or Check then do outcome that came from a row is refused for a direct call
 *      with text, because only a saved draft object can be held
 *
 * A row only ever tightens the level (the one loosening is the standing approval above). A level of null means no rule permits the action: it asks
 * where a person can approve the exact text, and is refused where not.
 */

const RANK: Record<GateOutcome, number> = { allow: 0, check: 1, ask: 2, refuse: 3 }

const TIER_OUTCOME: Record<MandateTier, GateOutcome> = {
	do_and_tell: 'allow',
	check_then_do: 'check',
	ask: 'ask',
}

/** The fields of an action a row is matched on. */
export type RowMatch = {
	agentId: string
	kind: string
	audience: MandateAudience | null
	initiator: MandateInitiator | null
}

function rowMatches(row: MandateRowInput, d: RowMatch): boolean {
	if (row.kind !== d.kind) return false
	if (row.agentId !== null && row.agentId !== d.agentId) return false
	if (row.audience !== null && row.audience !== d.audience) return false
	// A row that names an initiator applies to that one only. unknown is its own value and never
	// matches person.
	if (row.initiator !== null && row.initiator !== d.initiator) return false
	return true
}

/** How narrow a row is: each pinned field counts one. */
const specificity = (row: MandateRowInput): number =>
	(row.agentId !== null ? 1 : 0) +
	(row.audience !== null ? 1 : 0) +
	(row.initiator !== null ? 1 : 0)

/** The most specific of these rows, and among equals the strictest. Deterministic, whatever order. */
function bestAmong(rows: readonly MandateRowInput[]): MandateRowInput | null {
	let best: MandateRowInput | null = null
	for (const row of rows) {
		if (!best) {
			best = row
			continue
		}
		const a = specificity(row)
		const b = specificity(best)
		if (a > b) best = row
		else if (a === b) {
			const ra = RANK[TIER_OUTCOME[row.tier]]
			const rb = RANK[TIER_OUTCOME[best.tier]]
			if (ra > rb || (ra === rb && row.id < best.id)) best = row
		}
	}
	return best
}

/**
 * The row that applies: the most specific match, and among equals the strictest. Deterministic,
 * whatever order the rows come in.
 */
export function pickRow(rows: readonly MandateRowInput[], d: RowMatch): MandateRowInput | null {
	return bestAmong(rows.filter((row) => rowMatches(row, d)))
}

/**
 * The row the gate applies to a plain action of a group for this agent, with no audience or
 * initiator pinned: every whole-group row of the group's kinds is a candidate, the most specific
 * wins, and among equals the strictest. The ladder reads the answer through this, so a row scoped
 * to one agent can never be outvoted by a stricter row that covers everyone.
 */
export function pickLadderRow(
	rows: readonly MandateRowInput[],
	kinds: readonly string[],
	agentId: string,
): MandateRowInput | null {
	return bestAmong(
		rows.filter(
			(r) =>
				kinds.includes(r.kind) &&
				(r.agentId === null || r.agentId === agentId) &&
				r.audience === null &&
				r.initiator === null,
		),
	)
}

function limitExceeded(row: MandateRowInput, d: ActionDescription): 'amount' | 'volume' | null {
	if (row.maxAmount != null && d.amount != null && d.amount > row.maxAmount) return 'amount'
	if (row.maxPerDay != null && (d.volumeToday ?? 0) >= row.maxPerDay) return 'volume'
	return null
}

function decideByRules(
	d: ActionDescription,
	rows: readonly MandateRowInput[],
	level: GroupLevel,
): GateDecision {
	const row = pickRow(rows, d)
	const inputs: DecisionInputs = {
		rowId: row?.id ?? null,
		level,
		floorId: d.floor,
		ownWork: d.ownWork,
		initiator: d.initiator,
	}
	const done = (outcome: GateOutcome, cause: DecisionCause): GateDecision => ({
		outcome,
		cause,
		inputs,
	})

	if (!d.write) return done('allow', { source: 'not_a_write' })

	if (level === 'read') return done('refuse', { source: 'read', level: 'read' })

	if (d.floor) return done('ask', { source: 'floor', floorId: d.floor })

	if (d.ownWork && d.audience === 'internal') return done('allow', { source: 'own_work' })

	if (level === null) {
		return done(d.approvalPath ? 'ask' : 'refuse', { source: 'no_rule' })
	}
	if (level === 'unplaced') return done('ask', { source: 'unplaced' })

	// level is draft or full from here.
	const levelOutcome: GateOutcome = level === 'draft' ? 'ask' : 'allow'
	if (!row) return done(levelOutcome, { source: 'level', level })

	const limit = limitExceeded(row, d)
	if (limit) return done('ask', { source: 'row', rowId: row.id, tier: row.tier, limit })

	// On a Draft group a person approves the exact text. A Check then do row is the owner's standing
	// approval and replaces that tap with the check. A Do and tell row cannot (it would release
	// without anyone), so there the level stays in charge and the answer is still Ask.
	if (level === 'draft') {
		if (row.tier !== 'check_then_do') return done('ask', { source: 'level', level })
		if (!d.viaDraft) return done('refuse', { source: 'direct_call', tier: row.tier, rowId: row.id })
		return done('check', { source: 'row', rowId: row.id, tier: row.tier })
	}

	// Full group: the row decides, and it can only tighten.
	const outcome = TIER_OUTCOME[row.tier]
	if (outcome !== 'ask' && !d.viaDraft) {
		return done('refuse', { source: 'direct_call', tier: row.tier, rowId: row.id })
	}
	return done(outcome, { source: 'row', rowId: row.id, tier: row.tier })
}

/**
 * The decision, and then the colour of the linked decisions on top of it. Colour is one more input
 * that can only tighten: red raises Allow and Check to Ask, amber raises Allow to Check, green and
 * none change nothing. A Refuse stays a Refuse and an Ask stays an Ask, so a hard floor keeps its
 * own cause. A read is not touched. With no decisionColour on the description (the flag is off)
 * this is exactly the answer from the rules above, and the inputs gain no new field.
 */
export function decideAction(
	d: ActionDescription,
	rows: readonly MandateRowInput[],
	level: GroupLevel,
): GateDecision {
	const base = decideByRules(d, rows, level)
	const colour = d.decisionColour
	if (!colour) return base

	const inputs: DecisionInputs = {
		...base.inputs,
		decisionColour: colour,
		decisionColourPageId: d.decisionColourPageId ?? null,
	}
	const tightened = (outcome: GateOutcome, tint: 'amber' | 'red'): GateDecision => ({
		outcome,
		cause: {
			source: 'colour',
			colour: tint,
			pageId: d.decisionColourPageId ?? null,
			...(base.cause.source === 'row' ? { rowId: base.cause.rowId, tier: base.cause.tier } : {}),
		},
		inputs,
	})
	if (base.cause.source === 'not_a_write') return { ...base, inputs }
	if (colour === 'red' && (base.outcome === 'allow' || base.outcome === 'check')) {
		return tightened('ask', 'red')
	}
	if (colour === 'amber' && base.outcome === 'allow') return tightened('check', 'amber')
	return { ...base, inputs }
}
