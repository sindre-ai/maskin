import {
	type Grant,
	type GrantRow,
	loadCapabilityGrants,
	rungOfAccess,
	rungOfLevel,
	viewGrants,
} from '@mandat/api'
import type { Database } from '@maskin/db'
import { accessStops, actors } from '@maskin/db/schema'
import { FLOOR_IDS, FLOOR_LABELS } from '@maskin/shared'
import { and, eq, isNull } from 'drizzle-orm'
import { levelNotAllowed } from '../integrations/access-level'
import { providerLabel } from '../integrations/access-preamble'
import type { ActorIntegrationAccess } from '../integrations/agent-access'
import { listAgentAccess } from '../integrations/agent-access'
import { type ServerTrust, loadTrustByIntegration } from '../integrations/tool-changes'
import { groupsOf } from '../integrations/tool-groups'
import { TRUST_LABEL } from '../integrations/tool-trust'
import { isWorkspaceHumanAdminOrOwner } from '../workspace-auth'
import { loadAgentsOfWorkspace } from './agents-of-workspace'
import { loadMandateRows } from './rows'
import {
	type LoadStepUpEvidence,
	type PageStepUp,
	noStepUpEvidence,
	prefetchStepUpEvidence,
	stepUpEvidenceFromDb,
	stepUpsFor,
} from './step-up-offers'
import { toolRowKind } from './tool-call'
import { type PageTool, toolsOfProvider } from './tool-tags'

/**
 * Everything the one access page shows, read once. The shape is the Mandat page's snapshot
 * (modules/mandat/ui): agents, the things an agent may use, one grant per agent and thing, the
 * floors. Reads only.
 *
 * Every rung comes from the same lookup the gate uses (viewGrants): the agent's own grant when the
 * grants table holds one for the thing, else today's access level read as a rung. Nothing is
 * invented. A workspace whose grants table is empty (nothing has moved yet) shows today's answers.
 *
 * A thing is one connected integration. A direct tool call can only be Off, Read, Ask or Do today:
 * Check then do and Do and tell need a saved draft to wait on, and a tool call has none, so those
 * two rungs are not offered on a tool (the design's rule for the migration is the same).
 */

export type PageRung = 'off' | 'read' | 'ask' | 'check' | 'tell' | 'do'

const PAGE_RUNG = {
	off: 'off',
	read: 'read',
	ask: 'ask',
	check_then_do: 'check',
	do_and_tell: 'tell',
	do: 'do',
} as const

export interface PageThing {
	/** The integration id. It is also what a rung change writes to. */
	id: string
	/** The capability key the grants table and the gate use for this thing's tools. */
	capability: string
	name: string
	provider: string
	/** The rungs a person may pick here. */
	only: PageRung[]
	/** True when the integration holds levels for single action groups, which this page does not edit. */
	hasGroupLevels: boolean
	/** The tools this code names for the provider, each with its tag. Empty when none are named. */
	tools: PageTool[]
	/** The action groups the tools sit in, as a person names them. */
	groups: Array<{ key: string; label: string }>
	/**
	 * Tools of a custom server whose definition changed since a person approved it. Empty when none
	 * did, or when no baseline was taken (nothing is flagged without one).
	 */
	changedTools: string[]
	/**
	 * The trust of a custom tool server, for the badge on its place. Absent for anything else: only
	 * a tool server has one. The label is the word a person reads (Not trusted yet for an unknown one).
	 */
	trust?: PageTrust
}

export interface PageTrust {
	state: 'trusted' | 'unknown' | 'changed' | 'flagged'
	label: string
	/** Who trusted it and when. Null until somebody did. */
	trustedBy: string | null
	trustedAt: string | null
	newTools: string[]
	flaggedTools: string[]
	/** Runs in the agent container: the trust names the exact command and is declared, not enforced per tool. */
	declared: boolean
	/** The launch command has no exact version, so it cannot be trusted as it is. */
	unpinned: boolean
}

function pageTrust(trust: ServerTrust | undefined): PageTrust | undefined {
	if (!trust) return undefined
	return {
		state: trust.state,
		label: TRUST_LABEL[trust.state],
		trustedBy: trust.trustedBy,
		trustedAt: trust.trustedAt,
		newTools: trust.newTools,
		flaggedTools: trust.flaggedTools,
		declared: trust.declared,
		unpinned: trust.unpinned,
	}
}

/** One rule that narrows a grant, as the gate reads it. A scope is a word, a cap is a number. */
export interface PageLimit {
	rung: PageRung
	audience: string | null
	initiator: string | null
	maxAmount: number | null
	maxPerDay: number | null
	actionTypes: string[] | null
}

export interface PageGrant {
	agent: string
	thing: string
	rung: PageRung
	/** Where the rung is stored today: the grants table, or the access level still waiting to move. */
	store: 'grants' | 'level'
	/** Rows that narrow this grant (a cap, an audience, who started the run), as the gate reads them. */
	narrowedBy: number
	/** The rung a group of tools has for this agent when the integration holds one. Others follow rung. */
	groupRungs: Record<string, PageRung>
	/** The rules that narrow this grant: scope and caps. */
	limits: PageLimit[]
}

/** One live Stop. agent null is the Stop of the whole workspace. */
export interface PageStop {
	agent: string | null
	/** The person who pressed it, by name. Null when that person has since been removed. */
	by: string | null
	/** ISO time of the press. */
	at: string
	/** Why it paused itself ("Paused after 14 sends"). Null for a person's own press. */
	reason: string | null
}

export interface GrantsPage {
	v: 1
	canEdit: boolean
	/** Every Stop that has not been resumed. Empty when nothing is stopped. */
	stops: PageStop[]
	agents: Array<{ id: string; name: string }>
	things: PageThing[]
	grants: PageGrant[]
	/** Step-ups a person may tap. Empty until a grant has enough answers a person saw. */
	stepUps: PageStepUp[]
	floors: Array<{ id: string; name: string }>
}

function nameOf(row: ActorIntegrationAccess): string {
	const base = row.displayName ?? providerLabel(row.provider)
	return row.accountLabel ? `${base} (${row.accountLabel})` : base
}

function onlyFor(row: ActorIntegrationAccess): PageRung[] {
	const rungs: PageRung[] = ['off', 'read', 'ask', 'do']
	return rungs.filter((r) => {
		const access =
			r === 'off' ? 'none' : r === 'read' ? 'read' : r === 'ask' ? 'draft' : 'read_write'
		if (access === 'none') return true
		return (
			levelNotAllowed(
				{ provider: row.provider, providerMode: row.providerMode, gated: row.gated },
				access,
			) === null
		)
	})
}

/** The group levels a person set on the integration, read as rungs. A group not listed follows the rung. */
function groupRungsOf(row: ActorIntegrationAccess): Record<string, PageRung> {
	const out: Record<string, PageRung> = {}
	for (const [key, level] of Object.entries(row.groups ?? {})) {
		const rung = rungOfLevel(level === 'read_write' ? 'full' : level)
		if (rung) out[key] = PAGE_RUNG[rung]
	}
	return out
}

const rungOfTier = (tier: GrantRow['tier']): keyof typeof PAGE_RUNG =>
	tier === 'ask' ? 'ask' : tier === 'check_then_do' ? 'check_then_do' : 'do_and_tell'

/** The pure part: the page from what the host loaded. No database, no clock. */
export function composeGrantsPage(input: {
	canEdit: boolean
	agents: Array<{ id: string; name: string }>
	accessByAgent: Map<string, ActorIntegrationAccess[]>
	grants: readonly Grant[]
	rows: readonly GrantRow[]
	stops?: readonly PageStop[]
	/** Where the answers a person saw come from. Defaults to none, so no step-up is offered. */
	stepUpEvidence?: LoadStepUpEvidence
	/** Marked tool names by integration id. A thing not in it has none. */
	trustByThing?: ReadonlyMap<string, ServerTrust>
}): GrantsPage {
	const things = new Map<string, PageThing>()
	for (const agent of input.agents) {
		for (const row of input.accessByAgent.get(agent.id) ?? []) {
			if (things.has(row.integrationId)) continue
			things.set(row.integrationId, {
				id: row.integrationId,
				capability: toolRowKind(row.provider),
				name: nameOf(row),
				provider: row.provider,
				only: onlyFor(row),
				hasGroupLevels: Object.keys(row.groups ?? {}).length > 0,
				tools: toolsOfProvider(row.provider),
				groups: groupsOf(row.provider).map((g) => ({ key: g.key, label: g.label })),
				changedTools: [...(input.trustByThing?.get(row.integrationId)?.changedTools ?? [])],
				trust: pageTrust(input.trustByThing?.get(row.integrationId)),
			})
		}
	}
	const grants: PageGrant[] = []
	for (const agent of input.agents) {
		for (const row of input.accessByAgent.get(agent.id) ?? []) {
			const thing = things.get(row.integrationId)
			if (!thing) continue
			const view = viewGrants(agent.id, thing.capability, input.grants, input.rows)
			const own = view.own ?? rungOfAccess(row.access)
			const narrowing = view.rows.filter(
				(r) => r.kind === thing.capability && (r.agentId === null || r.agentId === agent.id),
			)
			grants.push({
				agent: agent.id,
				thing: thing.id,
				rung: PAGE_RUNG[own],
				store: view.own ? 'grants' : 'level',
				narrowedBy: narrowing.length,
				groupRungs: groupRungsOf(row),
				limits: narrowing.map((r) => ({
					rung: PAGE_RUNG[rungOfTier(r.tier)],
					audience: r.audience ?? null,
					initiator: r.initiator ?? null,
					maxAmount: r.maxAmount ?? null,
					maxPerDay: r.maxPerDay ?? null,
					actionTypes: r.actionTypes ?? null,
				})),
			})
		}
	}
	const sortedThings = [...things.values()].sort((a, b) => a.name.localeCompare(b.name))
	return {
		v: 1,
		canEdit: input.canEdit,
		stops: [...(input.stops ?? [])],
		agents: input.agents,
		things: sortedThings,
		grants,
		stepUps: stepUpsFor(grants, sortedThings, input.stepUpEvidence ?? noStepUpEvidence),
		floors: FLOOR_IDS.map((id) => ({ id, name: FLOOR_LABELS[id] })),
	}
}

/** The Stops that are on now: who pressed each and when, or the reason it paused itself. Resumed ones are history, not shown. */
async function loadLiveStops(db: Database, workspaceId: string): Promise<PageStop[]> {
	const rows = await db
		.select({
			agentId: accessStops.agentId,
			by: actors.name,
			at: accessStops.stoppedAt,
			reason: accessStops.reason,
		})
		.from(accessStops)
		.leftJoin(actors, eq(actors.id, accessStops.stoppedBy))
		.where(and(eq(accessStops.workspaceId, workspaceId), isNull(accessStops.resumedAt)))
	return rows.map((r) => ({
		agent: r.agentId,
		by: r.by ?? null,
		at: r.at.toISOString(),
		reason: r.reason ?? null,
	}))
}

export async function buildGrantsPage(
	db: Database,
	workspaceId: string,
	actorId: string,
	/** Only this agent: the snapshot an outside host shows for one agent's view. */
	onlyAgentId?: string,
): Promise<GrantsPage> {
	const [allAgents, rows, grants, canEdit, stops, trustByThing] = await Promise.all([
		loadAgentsOfWorkspace(db, workspaceId),
		loadMandateRows(db, workspaceId),
		loadCapabilityGrants(db, workspaceId),
		isWorkspaceHumanAdminOrOwner(db, actorId, workspaceId),
		loadLiveStops(db, workspaceId),
		loadTrustByIntegration(db, workspaceId),
	])
	const agents = onlyAgentId ? allAgents.filter((a) => a.id === onlyAgentId) : allAgents
	const accessByAgent = await loadAccessByAgent(db, workspaceId, agents)
	const page = composeGrantsPage({
		canEdit,
		agents,
		accessByAgent,
		grants,
		rows,
		stops,
		trustByThing,
	})
	// The evidence loader is async and the card's lookup is sync, so read first and then offer.
	// The thresholds stay in stepUpOffer: the page only decides which grants to read for.
	const evidence = await prefetchStepUpEvidence(
		page.grants,
		page.things,
		stepUpEvidenceFromDb(db, workspaceId),
	)
	return { ...page, stepUps: stepUpsFor(page.grants, page.things, evidence) }
}

/** What each agent may use today, one list per agent. */
export async function loadAccessByAgent(
	db: Database,
	workspaceId: string,
	agents: ReadonlyArray<{ id: string }>,
): Promise<Map<string, ActorIntegrationAccess[]>> {
	const lists = await Promise.all(agents.map((a) => listAgentAccess(db, workspaceId, a.id)))
	const accessByAgent = new Map<string, ActorIntegrationAccess[]>()
	for (const [i, agent] of agents.entries()) accessByAgent.set(agent.id, lists[i] ?? [])
	return accessByAgent
}
