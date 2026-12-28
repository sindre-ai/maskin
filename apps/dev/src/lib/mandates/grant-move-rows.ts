import type { MandateAudience, MandateInitiator, MandateSource } from '@maskin/shared'
import {
	GRANT_RUNGS,
	type GrantRung,
	type GrantSeed,
	type LegacyCapability,
	type MigrationPlan,
	OBJECT_CAPABILITIES,
} from './grant-migration'
import type { MandateRowInput } from './types'

/**
 * From the plan to the rows of the grants table. Pure: no database, no clock (the time is passed
 * in). The plan says what each old level and row becomes as a seed on a tool group; this turns a
 * seed into the table's own shape, where a capability is a row kind.
 *
 * Rules that keep the move from opening anything:
 *  - A group with more than one kind gets the same own grant on each kind.
 *  - Two groups that share a kind (every GitHub group is tool:github) land on the strictest rung
 *    of the two, and say so.
 *  - A row seed at Off (a Check then do or Do and tell row on a call with no saved draft) cannot be
 *    stored as an exception, which only ever asks, checks or does and tells. It lowers the own
 *    grant of that agent and capability to Off, the CTO's rule of 23 Dec, and says so.
 *  - A row with no agent keeps no agent: it stays one exception for every agent, so an agent added
 *    later is held by it too. The copies the plan makes per agent are dropped when they say the
 *    same as the default; a copy that is stricter (an agent whose level is Draft) is kept.
 *  - A chat lift is stored only when it has an end, only on top of an own grant it raises, and
 *    never over Read. What cannot be stored is listed, never dropped silently.
 */

/** A grant to write. An id is set only when it reuses the old row's id, so a held send still resolves. */
export interface PlannedGrant {
	id?: string
	agentId: string | null
	capability: string
	rung: GrantRung
	narrows: boolean
	audience: MandateAudience | null
	initiator: MandateInitiator | null
	maxAmount: number | null
	maxPerDay: number | null
	/** Holds its sends until the next digest. Copied from the old row; never set on a level or a lift. */
	holdUntilDigest: boolean
	/**
	 * The action types the grant covers; any other type asks. Copied from the old row; null on a
	 * level, a lift and an object write. An empty list is kept as it is (every type asks), never
	 * turned into null, which would cover every type.
	 */
	actionTypes: string[] | null
	source: MandateSource
	/** Where it came from, for the list ("agent_grants:<id>", "mandates:<id>", "agent_chat_grants:<id>"). */
	origin: string[]
	/** Why a person should look at this row. Empty means it is the same answer as today. */
	flags: string[]
	conversationId: string | null
	expiresAt: Date | null
}

/** One old Allow for a chat, already worked out per capability by the loader. */
export interface LiftInput {
	/** The old row ("agent_chat_grants:<id>"). */
	sourceId: string
	agentId: string
	conversationId: string
	/** null: no end (a saved key's chat Allow). A lift must end, so it is not carried. */
	expiresAt: Date | null
	/** Where the old Allow lifted: the capabilities of the integration it applied to, and to what. */
	targets: Array<{
		capability: string
		rung: GrantRung
		/**
		 * true when another group of the same integration shares this kind and the old Allow did not
		 * lift it. The grant is per kind, so a lift stored here would raise that group too.
		 */
		sharedWithUnlifted?: boolean
	}>
}

export type SkippedLift = {
	source: string
	agentId: string
	capability: string
	because:
		| 'no_end_date'
		| 'expired'
		| 'read_not_lifted'
		| 'no_own_grant'
		| 'no_effect'
		| 'lowered_by_rule'
		| 'kind_shared_with_unlifted_group'
}

export interface BuiltGrants {
	grants: PlannedGrant[]
	skippedLifts: SkippedLift[]
}

export const FLAG_SHARED_CAPABILITY = 'groups_share_capability_strictest'
export const FLAG_ROW_SEED_OFF = 'row_refused_direct_calls_is_off'
export const FLAG_DUPLICATE_SCOPE = 'duplicate_scope_strictest'

const rungIndex = (r: GrantRung): number => GRANT_RUNGS.indexOf(r)
const strictest = (a: GrantRung, b: GrantRung): GrantRung => (rungIndex(a) <= rungIndex(b) ? a : b)

/** The lower of two caps, where no cap (null) is the highest. */
const lowerCap = (a: number | null, b: number | null): number | null =>
	a === null ? b : b === null ? a : Math.min(a, b)

/** [kept, other]: the stricter rung; on a tie the lower id, and a grant with an id before one without. */
function stricterOf(a: PlannedGrant, b: PlannedGrant): [PlannedGrant, PlannedGrant] {
	if (rungIndex(a.rung) !== rungIndex(b.rung)) {
		return rungIndex(a.rung) < rungIndex(b.rung) ? [a, b] : [b, a]
	}
	if (a.id === undefined || b.id === undefined) {
		return a.id === undefined && b.id !== undefined ? [b, a] : [a, b]
	}
	return a.id <= b.id ? [a, b] : [b, a]
}

/**
 * The action types of two rows on one scope. A list beats no list (the old gate asks for a type a
 * row does not list, so the listed row is the stricter one). Two lists keep only the types both
 * name: every other type asks, which is never more than either row allowed. Sorted, so the answer
 * does not depend on which row loads first.
 */
function mergeActionTypes(a: string[] | null, b: string[] | null): string[] | null {
	if (a === null) return b ? [...b].sort() : null
	if (b === null) return [...a].sort()
	return a.filter((t) => b.includes(t)).sort()
}

const EXCEPTION_RUNGS: readonly GrantRung[] = ['ask', 'check_then_do', 'do_and_tell']

const ownKey = (agentId: string | null, capability: string) =>
	`${agentId ?? 'default'}|${capability}`

export interface BuildInput {
	plan: MigrationPlan
	rows: readonly MandateRowInput[]
	lifts: readonly LiftInput[]
	/** The row kinds of a capability, from the loader. */
	kindsOf: (cap: Pick<LegacyCapability, 'integrationId' | 'groupKey'>) => readonly string[]
	now: Date
}

export function buildGrantRows(input: BuildInput): BuiltGrants {
	const rowById = new Map(input.rows.map((r) => [r.id, r]))
	const own = new Map<string, PlannedGrant>()
	const exceptions = new Map<string, PlannedGrant>()

	// 1. Own grants: one per agent and kind, from the level alone.
	for (const seed of input.plan.seeds) {
		if (seed.origin.rowIds.length > 0) continue
		const kinds = input.kindsOf(seed.capability)
		for (const kind of kinds) {
			const key = ownKey(seed.agentId, kind)
			const prior = own.get(key)
			const flags: string[] = [...seed.flags]
			if (prior) {
				const rung = strictest(prior.rung, seed.rung)
				if (prior.rung !== seed.rung) flags.push(FLAG_SHARED_CAPABILITY)
				prior.rung = rung
				prior.flags = [...new Set([...prior.flags, ...flags])]
				prior.origin = [...new Set([...prior.origin, ...seed.origin.levelSources])]
				continue
			}
			own.set(key, {
				agentId: seed.agentId,
				capability: kind,
				rung: seed.rung,
				narrows: false,
				audience: null,
				initiator: null,
				maxAmount: null,
				maxPerDay: null,
				holdUntilDigest: false,
				actionTypes: null,
				source: seed.origin.levelSources.some((s) => s.startsWith('agent_grants:'))
					? 'person'
					: 'starting',
				origin: [...seed.origin.levelSources],
				flags,
				conversationId: null,
				expiresAt: null,
			})
		}
	}

	// The default cell's row seeds by row id, to drop per-agent copies that say the same.
	const defaultRung = new Map<string, GrantRung>()
	for (const seed of input.plan.seeds) {
		if (seed.agentId === null && seed.origin.rowIds[0]) {
			defaultRung.set(seed.origin.rowIds[0], seed.rung)
		}
	}

	// 2. Row seeds: an exception, or a lowering of the own grant to Off.
	for (const seed of input.plan.seeds) {
		const rowId = seed.origin.rowIds[0]
		if (!rowId) continue
		const row = rowById.get(rowId)
		if (!row) throw new Error(`Plan names a row that was not loaded: ${rowId}`)
		const kinds = seed.scope.kind ? [seed.scope.kind] : input.kindsOf(seed.capability)
		if (seed.rung === 'off') {
			for (const kind of kinds) {
				const grant = own.get(ownKey(seed.agentId, kind))
				if (!grant) throw new Error(`No own grant to lower for ${seed.agentId} on ${kind}`)
				grant.rung = 'off'
				grant.flags = [...new Set([...grant.flags, FLAG_ROW_SEED_OFF])]
				grant.origin = [...new Set([...grant.origin, `mandates:${rowId}`])]
			}
			continue
		}
		if (!EXCEPTION_RUNGS.includes(seed.rung)) {
			throw new Error(`A row seed at ${seed.rung} cannot be an exception (row ${rowId})`)
		}
		// A copy of a workspace-wide row for one agent that says what the default says adds nothing.
		if (row.agentId === null && seed.agentId !== null && defaultRung.get(rowId) === seed.rung) {
			continue
		}
		for (const kind of kinds) {
			const key = [
				seed.agentId ?? 'default',
				kind,
				seed.scope.audience ?? '',
				seed.scope.initiator ?? '',
			].join('|')
			const candidate: PlannedGrant = {
				// Reuse the old id where the grant stands in for the very row: the row's own agent, or
				// the default of a workspace-wide row. A held send that names it still finds it.
				id: row.agentId === seed.agentId ? row.id : undefined,
				agentId: seed.agentId,
				capability: kind,
				rung: seed.rung,
				narrows: true,
				audience: seed.scope.audience ?? null,
				initiator: seed.scope.initiator ?? null,
				maxAmount: seed.maxAmount,
				maxPerDay: seed.maxPerDay,
				holdUntilDigest: row.holdUntilDigest ?? false,
				actionTypes: row.actionTypes ? [...row.actionTypes] : null,
				source: row.source,
				origin: [`mandates:${row.id}`],
				flags: [...seed.flags],
				conversationId: null,
				expiresAt: null,
			}
			const prior = exceptions.get(key)
			if (!prior) {
				exceptions.set(key, candidate)
				continue
			}
			// Two rows that land on one scope: keep the stricter rung, and on a tie the lower id so the
			// answer never depends on load order. A cap is never dropped: the lower of the two caps
			// stands, so the merged grant asks wherever either row would have.
			const [keep, other] = stricterOf(prior, candidate)
			keep.maxAmount = lowerCap(keep.maxAmount, other.maxAmount)
			keep.maxPerDay = lowerCap(keep.maxPerDay, other.maxPerDay)
			// A row that holds until the digest still holds when it is merged with one that does not.
			keep.holdUntilDigest = keep.holdUntilDigest || other.holdUntilDigest
			keep.actionTypes = mergeActionTypes(keep.actionTypes, other.actionTypes)
			keep.flags = [...new Set([...prior.flags, ...candidate.flags, FLAG_DUPLICATE_SCOPE])]
			keep.origin = [...new Set([...prior.origin, ...candidate.origin])]
			exceptions.set(key, keep)
		}
	}

	// 3. Chat lifts.
	const lifts = new Map<string, PlannedGrant>()
	const skippedLifts: SkippedLift[] = []
	for (const lift of input.lifts) {
		for (const target of lift.targets) {
			const skip = (because: SkippedLift['because']) =>
				skippedLifts.push({
					source: lift.sourceId,
					agentId: lift.agentId,
					capability: target.capability,
					because,
				})
			const base = own.get(ownKey(lift.agentId, target.capability))
			if (!base) {
				skip('no_own_grant')
				continue
			}
			// An own grant a rule lowered to Off stays Off in a chat: the old gate kept the row under the
			// Allow, and a lift sits above the own grant, so it would open what the row held shut.
			if (base.flags.includes(FLAG_ROW_SEED_OFF)) {
				skip('lowered_by_rule')
				continue
			}
			// One grant per kind: a lift worked out for one group would raise the others on that kind.
			if (target.sharedWithUnlifted) {
				skip('kind_shared_with_unlifted_group')
				continue
			}
			if (lift.expiresAt === null) {
				skip('no_end_date')
				continue
			}
			if (lift.expiresAt.getTime() <= input.now.getTime()) {
				skip('expired')
				continue
			}
			if (base.rung === 'read') {
				skip('read_not_lifted')
				continue
			}
			if (rungIndex(target.rung) <= rungIndex(base.rung)) {
				skip('no_effect')
				continue
			}
			const key = `${lift.agentId}|${target.capability}|${lift.conversationId}`
			const prior = lifts.get(key)
			const planned: PlannedGrant = {
				agentId: lift.agentId,
				capability: target.capability,
				rung: prior ? strictest(prior.rung, target.rung) : target.rung,
				narrows: false,
				audience: null,
				initiator: null,
				maxAmount: null,
				maxPerDay: null,
				holdUntilDigest: false,
				actionTypes: null,
				source: 'person',
				origin: [...(prior?.origin ?? []), lift.sourceId],
				flags: [],
				conversationId: lift.conversationId,
				expiresAt: lift.expiresAt,
			}
			lifts.set(key, planned)
		}
	}

	// 4. Object writes and status changes start at Do for every agent, as today.
	const objects: PlannedGrant[] = OBJECT_CAPABILITIES.map((capability) => ({
		agentId: null,
		capability,
		rung: 'do' as const,
		narrows: false,
		audience: null,
		initiator: null,
		maxAmount: null,
		maxPerDay: null,
		holdUntilDigest: false,
		actionTypes: null,
		source: 'starting' as const,
		origin: ['object_writes_today'],
		flags: [],
		conversationId: null,
		expiresAt: null,
	}))

	return {
		grants: [...own.values(), ...exceptions.values(), ...lifts.values(), ...objects],
		skippedLifts,
	}
}

/** The rung of a seed, for the list. */
export type { GrantSeed }
