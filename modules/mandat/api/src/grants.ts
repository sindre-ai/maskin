import type { AgentGrantAccess, CapabilityGrantRung } from '@maskin/db/schema'
import type { MandateAudience, MandateInitiator, MandateSource, MandateTier } from '@maskin/shared'

/**
 * One grant per agent and capability, on one ladder: Off, Read, Ask, Check then do, Do and tell,
 * Do. This file is the pure part: what a grant is, how today's access levels and mandates rows
 * read as grants, and what the grants say for one agent and capability. It reads no database and
 * no clock, and it never imports the host app: the host (apps/dev) passes its rows in and takes
 * the answer back, and the decision itself stays the host's decideAction, so the hard floors keep
 * winning. A finance write still asks when the grant says Do.
 *
 * Today's levels map in with no loss: Read to Read, Draft to Ask, Full to Do, no access to Off.
 * A grant that sets only the ladder rung is the agent's own grant (narrows false). A grant with a
 * scope, a cap, or no agent is an exception to it (narrows true), exactly what a mandates row is.
 */

export const GRANT_RUNGS: readonly CapabilityGrantRung[] = [
	'off',
	'read',
	'ask',
	'check_then_do',
	'do_and_tell',
	'do',
]

export const GRANT_RUNG_LABELS: Record<CapabilityGrantRung, string> = {
	off: 'Off',
	read: 'Read',
	ask: 'Ask',
	check_then_do: 'Check then do',
	do_and_tell: 'Do and tell',
	do: 'Do',
}

/** One grant, as the lookup reads it. Capability is the row kind (email, tool:gmail, ...). */
export interface Grant {
	id: string
	/** null = every agent, and only an exception (narrows true) may say so. */
	agentId: string | null
	capability: string
	rung: CapabilityGrantRung
	narrows: boolean
	audience: MandateAudience | null
	initiator: MandateInitiator | null
	maxAmount?: number | null
	maxPerDay?: number | null
	actionTypes?: string[] | null
	/** Holds its sends until the next digest instead of the short undo window. */
	holdUntilDigest?: boolean
	source: MandateSource
	/** A chat lift only: the chat it holds in, and until when. Both null on every other grant. */
	conversationId?: string | null
	expiresAt?: Date | null
}

/**
 * A mandates row as the host holds it. The host's own row type has this shape, so rows pass in and
 * out without a copy.
 */
export interface GrantRow {
	id: string
	agentId: string | null
	kind: string
	audience: MandateAudience | null
	initiator: MandateInitiator | null
	tier: MandateTier
	maxAmount?: number | null
	maxPerDay?: number | null
	actionTypes?: string[] | null
	source: MandateSource
}

/** The level of a tool group, as the host's decision reads it. A tool in no group is unplaced. */
export type GroupLevelLike = 'read' | 'draft' | 'full' | 'unplaced' | null

/** The access level a rung stands for. Check then do is Ask plus the row that replaces the tap. */
const ACCESS_OF_RUNG: Record<CapabilityGrantRung, AgentGrantAccess> = {
	off: 'none',
	read: 'read',
	ask: 'draft',
	check_then_do: 'draft',
	do_and_tell: 'read_write',
	do: 'read_write',
}

const LEVEL_OF_RUNG: Record<CapabilityGrantRung, GroupLevelLike> = {
	off: null,
	read: 'read',
	ask: 'draft',
	check_then_do: 'draft',
	do_and_tell: 'full',
	do: 'full',
}

const TIER_OF_RUNG: Partial<Record<CapabilityGrantRung, MandateTier>> = {
	ask: 'ask',
	check_then_do: 'check_then_do',
	do_and_tell: 'do_and_tell',
}

/** Today's access level as a rung: Draft is Ask, Read and write (Full) is Do. */
export const rungOfAccess = (access: AgentGrantAccess): CapabilityGrantRung =>
	access === 'none' ? 'off' : access === 'read' ? 'read' : access === 'draft' ? 'ask' : 'do'

/** The rung of a group level, or null for a level that is not a rung (a tool in no group). */
export function rungOfLevel(level: GroupLevelLike): CapabilityGrantRung | null {
	if (level === null) return 'off'
	if (level === 'read') return 'read'
	if (level === 'draft') return 'ask'
	if (level === 'full') return 'do'
	return null
}

/** The group level an own rung stands for. */
export const levelOfRung = (rung: CapabilityGrantRung): GroupLevelLike => LEVEL_OF_RUNG[rung]

/**
 * What the grants say for one agent and capability: the agent's own rung (null when it has no own
 * grant, and today's level then stands) and the rows to decide with.
 */
export interface GrantView {
	own: CapabilityGrantRung | null
	rows: GrantRow[]
	/** true when any grant of this agent and capability exists, so the grants speak for it. */
	fromGrants: boolean
	/**
	 * true when this agent's own setting passed over a plain Ask for every agent (see viewGrants).
	 * Left out otherwise, so a view that changed nothing is the view it always was.
	 */
	passedOverAsk?: true
}

function rowOfGrant(g: Grant, tier: MandateTier): GrantRow {
	return {
		id: g.id,
		agentId: g.agentId,
		kind: g.capability,
		audience: g.audience,
		initiator: g.initiator,
		tier,
		maxAmount: g.maxAmount ?? null,
		maxPerDay: g.maxPerDay ?? null,
		actionTypes: g.actionTypes ?? null,
		source: g.source,
	}
}

/**
 * The grants that apply to one agent and capability, read as the level and rows the decision
 * takes. A capability that has no grant for this agent keeps today's rows and level untouched, so
 * a workspace with an empty grants table gets exactly today's answer. Once a grant exists for it,
 * the grants speak for the capability and its old rows are no longer read (they were moved).
 *
 * An own grant at Check then do or Do and tell also becomes the row that gives it that meaning.
 */
export function viewGrants(
	agentId: string,
	capability: string,
	grants: readonly Grant[],
	oldRows: readonly GrantRow[],
	context: GrantContext = {},
): GrantView {
	// The default row (no agent, narrows false) is for agents added later and is never read for an
	// agent that exists. A row with an expiry is live only while the clock the host passes is before
	// it; with no clock it is ignored, which only tightens.
	const mine = grants.filter(
		(g) =>
			g.capability === capability &&
			(g.agentId === null ? g.narrows : g.agentId === agentId) &&
			grantIsLive(g, context.now),
	)
	// A chat lift never stands alone: with no own grant or exception, the grants say nothing for
	// this capability and today's rows and level stand untouched (dropping them could open).
	if (!mine.some((g) => g.narrows || !g.conversationId))
		return { own: null, rows: [...oldRows], fromGrants: false }
	let own: CapabilityGrantRung | null = null
	let ownGrantOfPerson: Grant | null = null
	let lift: CapabilityGrantRung | null = null
	const rows = oldRows.filter((r) => r.kind !== capability)
	for (const g of mine) {
		const tier = TIER_OF_RUNG[g.rung]
		if (!g.narrows) {
			if (g.conversationId) {
				// A chat lift counts only in its own chat, and only on top of an own grant.
				if (g.conversationId === context.conversationId) lift = higherRung(lift, g.rung)
				continue
			}
			own = g.rung
			ownGrantOfPerson = g.source === 'person' ? g : null
			// Ask is the level itself. The other two tiers are rows on top of it.
			if (tier && tier !== 'ask') rows.push(rowOfGrant(g, tier))
			continue
		}
		// An exception only ever asks, checks or does and tells. Anything else is not one.
		if (tier) rows.push(rowOfGrant(g, tier))
	}
	// Nothing lifts Read, and a lift never stands alone: with no own grant it does nothing.
	if (own && lift && own !== 'read') own = higherRung(own, lift)
	// A setting a person made for this one agent beats a plain Ask for every agent, for this agent
	// only. The lifted rung is the agent's own stored rung (a chat lift does not count), and the
	// rule it passes is only the one that says Ask to everyone with no scope: a rule scoped to an
	// audience or an initiator, and a rule pinned to this agent, stay. Read the grant, not the
	// lifted rung, so a chat lift never opens what the person left at Ask.
	if (ownGrantOfPerson && LOOSER_THAN_ASK.includes(ownGrantOfPerson.rung)) {
		const kept = rows.filter((r) => !(r.kind === capability && isPlainAskForEveryone(r)))
		if (kept.length < rows.length) return { own, rows: kept, fromGrants: true, passedOverAsk: true }
	}
	return { own, rows, fromGrants: true }
}

const LOOSER_THAN_ASK: readonly CapabilityGrantRung[] = ['check_then_do', 'do_and_tell', 'do']

/** A rule that says Ask to every agent, at every audience and for whoever started the run. */
const isPlainAskForEveryone = (r: GrantRow): boolean =>
	r.agentId === null && r.tier === 'ask' && r.audience === null && r.initiator === null

/** What a call knows that the grants need: the chat it comes from and the time now. */
export interface GrantContext {
	conversationId?: string | null
	now?: Date
}

const higherRung = (a: CapabilityGrantRung | null, b: CapabilityGrantRung): CapabilityGrantRung =>
	a && GRANT_RUNGS.indexOf(a) >= GRANT_RUNGS.indexOf(b) ? a : b

/** A grant with an expiry is live only before it, by the clock the host passes. */
const grantIsLive = (g: Grant, now: Date | undefined): boolean =>
	!g.expiresAt || (now !== undefined && g.expiresAt.getTime() > now.getTime())

/** The access of a tool call after the grants: the own rung if there is one, else today's. */
export const accessFromView = (view: GrantView, access: AgentGrantAccess): AgentGrantAccess =>
	view.own ? ACCESS_OF_RUNG[view.own] : access

/**
 * Today's level and mandates rows for one agent and capability, written as grants. The level
 * becomes the agent's own grant (pass null for a level that is not a rung, a tool in no group: it
 * gets no own grant and keeps its placement). The rows that apply to the agent (its own and the
 * ones for every agent) become exceptions with their ids kept, so a decision names the same row
 * either way. Nothing is merged, so nothing is lost: the grants say today's answer for every action.
 */
export function grantsFromToday(params: {
	agentId: string
	capability: string
	/** The agent's own rung: rungOfAccess(access) or rungOfLevel(level). */
	own: CapabilityGrantRung | null
	rows: readonly GrantRow[]
	/** The id for the agent's own grant. */
	ownId: string
}): Grant[] {
	const own: Grant[] = params.own
		? [
				{
					id: params.ownId,
					agentId: params.agentId,
					capability: params.capability,
					rung: params.own,
					narrows: false,
					audience: null,
					initiator: null,
					source: 'starting',
				},
			]
		: []
	const exceptions: Grant[] = params.rows
		.filter(
			(r) => r.kind === params.capability && (r.agentId === null || r.agentId === params.agentId),
		)
		.map((r) => ({
			id: r.id,
			agentId: r.agentId,
			capability: r.kind,
			rung: r.tier,
			narrows: true,
			audience: r.audience,
			initiator: r.initiator,
			maxAmount: r.maxAmount ?? null,
			maxPerDay: r.maxPerDay ?? null,
			actionTypes: r.actionTypes ?? null,
			source: r.source,
		}))
	return [...own, ...exceptions]
}

/** The capability an agent's moves on the short list of statuses are granted under. */
export const STATUS_CHANGE_CAPABILITY = 'status_change'

/** The capability archive, delete and editing another actor's work are granted under. */
export const OBJECT_WRITE_CAPABILITY = 'object_write'

const OBJECT_WRITE_KIND_CAPABILITY: Record<string, string> = {
	status_change: STATUS_CHANGE_CAPABILITY,
	archive: OBJECT_WRITE_CAPABILITY,
	delete: OBJECT_WRITE_CAPABILITY,
	edit_others_work: OBJECT_WRITE_CAPABILITY,
}

/** The capabilities an object write of these kinds is granted under. */
export const objectWriteCapabilities = (kinds: readonly string[]): string[] => [
	...new Set(kinds.flatMap((k) => OBJECT_WRITE_KIND_CAPABILITY[k] ?? [])),
]

/**
 * The rung an agent has for a risky object write: for each kind of change in the write, the agent's
 * own grant on its capability, and the lowest of them when a write is several kinds at once. An
 * agent with no own grant for a kind gets Do, because these changes had no gate before and nothing
 * opens or closes at the move to grants. An exception (narrows) never applies to an object write.
 */
export function objectWriteRung(
	agentId: string,
	kinds: readonly string[],
	grants: readonly Grant[],
): CapabilityGrantRung {
	let lowest: CapabilityGrantRung = 'do'
	for (const kind of kinds) {
		const capability = OBJECT_WRITE_KIND_CAPABILITY[kind]
		if (!capability) continue
		const own = grants.find(
			(g) => !g.narrows && g.agentId === agentId && g.capability === capability,
		)
		if (own && GRANT_RUNGS.indexOf(own.rung) < GRANT_RUNGS.indexOf(lowest)) lowest = own.rung
	}
	return lowest
}
