import type { MandateAudience, MandateInitiator, MandateTier } from '@maskin/shared'
import type { MandateRowInput } from './types'

/**
 * The plan for moving the two old sources of "what may this agent do" into grants: the access
 * level of an agent on an integration (none, read, draft, read_write, and the same per action
 * group) and the workspace rows (ask, check then do, do and tell).
 *
 * Pure on purpose. It takes the levels as the gate already resolves them (effectiveLevel) and the
 * rows as loadMandateRows returns them, and gives back plain seeds. It does not know the grants
 * table: the table shape is not decided yet, so the one place that writes a seed to a table is a
 * later, thin adapter. Nothing here reads a database, a clock or a setting.
 *
 * The rule is that nothing opens. Each seed answers a call the way today's gate (decideAction)
 * does, or tighter. Where today's answer cannot be written as a rung without changing it, the seed
 * is the tighter side and carries a flag so a person sees it in the list of migrated rows.
 */

/** The ladder of the one access system. */
export const GRANT_RUNGS = ['off', 'read', 'ask', 'check_then_do', 'do_and_tell', 'do'] as const
export type GrantRung = (typeof GRANT_RUNGS)[number]

export type LegacyLevel = 'none' | 'read' | 'draft' | 'read_write'

/** What a seed needs a person to look at. */
export type SeedFlag =
	/** A Check then do or Do and tell row on a call with no saved draft was refused; the seed is Off, never Ask (CTO, 24 Dec). */
	| 'row_refused_direct_calls_is_off'
	/** Draft on writes outside any group: some tools need Full and were refused, tagging must keep that. */
	| 'ungrouped_draft_needs_tagging'

/** One place an agent may act: a group of one integration, or its writes in no group (groupKey ''). */
export interface LegacyCapability {
	integrationId: string
	provider: string
	groupKey: string
	/** The row kinds this capability's writes are keyed on (the sends of the group, or tool:provider). */
	kinds: readonly string[]
	/**
	 * Whether a saved draft a person approves exists here. false: every write is a direct tool call,
	 * which the old gate refuses for a Check then do or Do and tell row and for the Draft level.
	 */
	draftPath: boolean
}

/** The level one agent has for one capability, or the integration default when agentId is null. */
export interface LegacyLevelCell {
	/** null = the integration's default, which every agent without its own row follows. */
	agentId: string | null
	capability: LegacyCapability
	level: LegacyLevel
	/** Old rows this level came from, for the list ("agent_grants:<id>", "integrations:<id>"). */
	sourceIds: readonly string[]
}

export interface SeedScope {
	/** Set only when the capability has more than one kind, so a row for one kind stays that narrow. */
	kind?: string
	audience?: MandateAudience
	initiator?: MandateInitiator
}

export interface GrantSeed {
	/** null = every agent without a grant of its own (the integration default). */
	agentId: string | null
	capability: Pick<LegacyCapability, 'integrationId' | 'provider' | 'groupKey'>
	rung: GrantRung
	scope: SeedScope
	/** Above this amount the grant asks. */
	maxAmount: number | null
	/** From this many actions of the kind today the grant asks. */
	maxPerDay: number | null
	origin: { levelSources: readonly string[]; rowIds: readonly string[] }
	flags: SeedFlag[]
}

/** Why an old row did not become a seed of its own. */
export type RowDisposition =
	| { row: string; result: 'seeded'; seeds: number }
	| {
			row: string
			result: 'no_effect'
			because: 'level_read' | 'level_off' | 'shadowed_by_other_row' | 'no_agent_has_it'
	  }
	| { row: string; result: 'unplaced_kind' }

export interface MigrationPlan {
	seeds: GrantSeed[]
	rows: RowDisposition[]
}

/** Spec rule: Read to Read, Draft to Ask, Full to Do. None is Off. */
export function rungForLevel(level: LegacyLevel): GrantRung {
	if (level === 'none') return 'off'
	if (level === 'read') return 'read'
	if (level === 'draft') return 'ask'
	return 'do'
}

const TIER_RANK: Record<MandateTier, number> = { do_and_tell: 0, check_then_do: 1, ask: 2 }

/**
 * The rung of one level under one row, as today's decision gives it for a write that is not on a
 * floor. Matches decideAction in decide.ts, written out once for the whole capability.
 */
export function rungForLevelAndRow(
	level: LegacyLevel,
	tier: MandateTier | null,
	capability: Pick<LegacyCapability, 'draftPath'>,
): { rung: GrantRung; flags: SeedFlag[] } {
	if (level === 'none') return { rung: 'off', flags: [] }
	// Nothing lifts Read: not a row, not a standing approval.
	if (level === 'read') return { rung: 'read', flags: [] }
	if (level === 'draft') {
		// Draft asks today on every write, a delete included (decideAction: level Draft, no row, asks).
		// A Check then do row on a Draft group is the owner's standing approval, but only for a saved
		// draft: a direct tool call under it was refused, so that lands on Off, never Ask.
		if (tier === 'check_then_do') {
			return capability.draftPath
				? { rung: 'check_then_do', flags: [] }
				: { rung: 'off', flags: ['row_refused_direct_calls_is_off'] }
		}
		return { rung: 'ask', flags: [] }
	}
	if (tier === null) return { rung: 'do', flags: [] }
	if (tier === 'ask') return { rung: 'ask', flags: [] }
	if (!capability.draftPath) return { rung: 'off', flags: ['row_refused_direct_calls_is_off'] }
	return { rung: tier === 'check_then_do' ? 'check_then_do' : 'do_and_tell', flags: [] }
}

const specificity = (row: MandateRowInput): number =>
	(row.agentId !== null ? 1 : 0) +
	(row.audience !== null ? 1 : 0) +
	(row.initiator !== null ? 1 : 0)

/** The row that applies to a plain action: the most specific, and among equals the strictest. */
function best(rows: readonly MandateRowInput[]): MandateRowInput | null {
	let out: MandateRowInput | null = null
	for (const row of rows) {
		if (!out) {
			out = row
			continue
		}
		const a = specificity(row)
		const b = specificity(out)
		if (a > b) out = row
		else if (a === b) {
			const ra = TIER_RANK[row.tier]
			const rb = TIER_RANK[out.tier]
			if (ra > rb || (ra === rb && row.id < out.id)) out = row
		}
	}
	return out
}

const isWholeGroup = (row: MandateRowInput): boolean =>
	row.audience === null && row.initiator === null

/**
 * One seed per level cell for the level alone, and one more for every row that has an effect on
 * that cell. Rows with a scope (an audience or an initiator) keep it. Every old row ends in the
 * plan's row list as seeded, without effect (and why) or in a kind no capability knows, so the
 * list for Sebastian shows where each one went and none is dropped silently.
 */
export function planGrantSeeds(input: {
	cells: readonly LegacyLevelCell[]
	rows: readonly MandateRowInput[]
}): MigrationPlan {
	const seeds: GrantSeed[] = []
	const used = new Map<string, number>()
	const noEffect = new Map<string, 'level_read' | 'level_off' | 'shadowed_by_other_row'>()
	const known = new Set<string>()
	for (const cell of input.cells) for (const k of cell.capability.kinds) known.add(k)

	for (const cell of input.cells) {
		const { capability } = cell
		const cap = {
			integrationId: capability.integrationId,
			provider: capability.provider,
			groupKey: capability.groupKey,
		}
		const base = rungForLevelAndRow(cell.level, null, capability)
		seeds.push({
			agentId: cell.agentId,
			capability: cap,
			rung: base.rung,
			scope: {},
			maxAmount: null,
			maxPerDay: null,
			origin: { levelSources: cell.sourceIds, rowIds: [] },
			flags: base.flags,
		})

		const applicable = input.rows.filter(
			(r) =>
				capability.kinds.includes(r.kind) &&
				(r.agentId === null || (cell.agentId !== null && r.agentId === cell.agentId)),
		)
		for (const row of applicable) {
			if (cell.level === 'none' || cell.level === 'read') {
				noEffect.set(row.id, cell.level === 'none' ? 'level_off' : 'level_read')
				continue
			}
			// For a whole-group row, a more specific or stricter row of the same kind beats it: only the
			// one the gate would pick becomes a seed. The list says which row was shadowed.
			const peers = applicable.filter((r) => r.kind === row.kind && isWholeGroup(r))
			if (isWholeGroup(row) && best(peers)?.id !== row.id) {
				noEffect.set(row.id, 'shadowed_by_other_row')
				continue
			}
			const { rung, flags } = rungForLevelAndRow(cell.level, row.tier, capability)
			const scope: SeedScope = {}
			if (capability.kinds.length > 1) scope.kind = row.kind
			if (row.audience) scope.audience = row.audience
			if (row.initiator) scope.initiator = row.initiator
			seeds.push({
				agentId: cell.agentId,
				capability: cap,
				rung,
				scope,
				maxAmount: row.maxAmount ?? null,
				maxPerDay: row.maxPerDay ?? null,
				origin: { levelSources: cell.sourceIds, rowIds: [row.id] },
				flags,
			})
			used.set(row.id, (used.get(row.id) ?? 0) + 1)
		}
	}

	const rows: RowDisposition[] = input.rows.map((r) => {
		const count = used.get(r.id)
		if (count) return { row: r.id, result: 'seeded', seeds: count }
		if (!known.has(r.kind)) return { row: r.id, result: 'unplaced_kind' }
		return { row: r.id, result: 'no_effect', because: noEffect.get(r.id) ?? 'no_agent_has_it' }
	})
	return { seeds, rows }
}

/** The objects and status changes today's gate never checks: every agent starts at Do. */
export const OBJECT_CAPABILITIES = ['object_write', 'status_change'] as const

export function objectSeeds(): Array<{
	agentId: null
	capability: (typeof OBJECT_CAPABILITIES)[number]
	rung: 'do'
}> {
	return OBJECT_CAPABILITIES.map((capability) => ({ agentId: null, capability, rung: 'do' }))
}

/** Words for the list: who and what each seed is about. Missing names fall back to the id. */
export interface MigrationNames {
	agents: Readonly<Record<string, string>>
	integrations: Readonly<Record<string, string>>
}

const RUNG_WORDS: Record<GrantRung, string> = {
	off: 'Off',
	read: 'Read',
	ask: 'Ask',
	check_then_do: 'Check then do',
	do_and_tell: 'Do and tell',
	do: 'Do',
}

/**
 * The list of every migrated row, one line per seed, for the person who confirms it. A seed that
 * is tighter than the old level gives (a flag) says so on its own line, and rows that became
 * nothing are listed under it with the reason, so no old row is missing from the list.
 */
export function renderMigrationList(plan: MigrationPlan, names: MigrationNames): string {
	const agent = (id: string | null) =>
		id === null ? 'Every agent without its own row' : (names.agents[id] ?? id)
	const lines = plan.seeds.map((s) => {
		const where = names.integrations[s.capability.integrationId] ?? s.capability.provider
		const group = s.capability.groupKey ? ` / ${s.capability.groupKey}` : ''
		const scope = Object.entries(s.scope)
			.map(([k, v]) => `${k} ${v}`)
			.join(', ')
		const caps = [
			s.maxAmount != null ? `above ${s.maxAmount} asks` : null,
			s.maxPerDay != null ? `from ${s.maxPerDay} a day asks` : null,
		].filter(Boolean)
		const extra = [scope, ...caps].filter(Boolean).join('; ')
		const flags = s.flags.length > 0 ? ` FLAG ${s.flags.join(', ')}` : ''
		const from = [...s.origin.levelSources, ...s.origin.rowIds.map((r) => `mandates:${r}`)]
		return `- ${agent(s.agentId)}, ${where}${group}: ${RUNG_WORDS[s.rung]}${extra ? ` (${extra})` : ''}${flags} [from ${from.join(', ')}]`
	})
	const idle = plan.rows.filter((r) => r.result !== 'seeded')
	const rest = idle.map((r) =>
		r.result === 'no_effect'
			? `- mandates:${r.row}: no effect, ${r.because.replaceAll('_', ' ')}`
			: `- mandates:${r.row}: kind not placed in any group, needs a decision`,
	)
	return [...lines, ...(rest.length > 0 ? ['', 'Rows with no seed:', ...rest] : [])].join('\n')
}
