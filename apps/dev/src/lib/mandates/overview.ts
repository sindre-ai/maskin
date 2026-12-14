import type { Database } from '@maskin/db'
import { actors, objects, workspaceMembers } from '@maskin/db/schema'
import {
	FLOOR_IDS,
	FLOOR_LABELS,
	GATE_DECISION_ACTION,
	MANDATE_AUDIENCES,
	MANDATE_INITIATORS,
	MANDATE_TIER_LABELS,
	type MandateAudience,
	type MandateInitiator,
	type MandateTier,
} from '@maskin/shared'
import { and, desc, eq, sql } from 'drizzle-orm'
import { providerLabel } from '../integrations/access-preamble'
import type { ActorIntegrationAccess } from '../integrations/agent-access'
import { listAgentAccess } from '../integrations/agent-access'
import { groupsOf } from '../integrations/tool-groups'
import { isWorkspaceHumanAdminOrOwner } from '../workspace-auth'
import { loadMandateRows } from './rows'
import { SEND_KIND_LABELS, isSendKind } from './send-kinds'
import type { MandateRowInput } from './types'

/**
 * Everything the one autonomy page shows, read once: the ladder per tool group and agent, the
 * exception rows with their effective answer and source, the floors, the checker's agreement per
 * kind, the standing-rule offers, the pilot cap and the named limits. Reads only.
 *
 * The effective answer is the one decision function (decide.ts) in its ladder form: the strictest
 * of the group level and the matching row. A row never lifts Read, and a Check then do or Do and
 * tell row only works where a saved draft can wait, so on a tool kind those answer Refused today
 * (nothing can hold a direct call until the held-call task lands). The page says so rather than
 * promising more.
 */

export type RungKey = 'off' | 'read' | 'ask' | 'check' | 'do' | 'refuse' | 'unknown'

export const RUNG_LABELS: Record<RungKey, string> = {
	off: 'Off',
	read: 'Read',
	ask: 'Ask',
	check: 'Check then do',
	do: 'Do and tell',
	refuse: 'Refused',
	unknown: 'Not placed',
}

export const CAUSE_LABELS: Record<string, string> = {
	level: 'Group level',
	row: 'Exception row',
	read: 'Read, and nothing lifts it',
	off: 'No access',
	refuse: 'Needs a saved draft, so a direct call is refused',
	unknown: 'No group and no rule permits it',
}

export interface LadderCell {
	agentId: string
	agentName: string
	/** The agent's level for this group: Read, Draft or Full (none is Off). */
	level: 'none' | 'read' | 'draft' | 'read_write'
	rung: RungKey
	rungLabel: string
	cause: 'level' | 'row' | 'read' | 'off' | 'refuse' | 'unknown'
	causeLabel: string
	/** The row that produced the tightening, when cause is row. */
	rowId: string | null
}

export interface LadderGroup {
	key: string
	label: string
	/** Whether Draft is a choice here. A group without it takes Read or Full only. */
	draft: boolean
	onlyReadOrFull: boolean
	cells: LadderCell[]
}

export interface LadderIntegration {
	integrationId: string
	provider: string
	name: string
	/** A provider with no named groups: writes follow the integration level. */
	wholeIntegration: boolean
	groups: LadderGroup[]
}

export interface RowHistory {
	at: string
	kind: 'dropped' | 'restored'
	from: string | null
	to: string | null
	cause: string | null
	eventId: number
}

export interface RowEffective {
	agentId: string
	agentName: string
	rung: RungKey
	rungLabel: string
	cause: string
	causeLabel: string
}

export interface OverviewRow {
	id: string
	agentId: string | null
	agentName: string | null
	kind: string
	kindLabel: string
	audience: MandateAudience | null
	initiator: MandateInitiator | null
	tier: MandateTier
	tierLabel: string
	source: string
	maxAmount: number | null
	maxPerDay: number | null
	effective: RowEffective[]
	history: RowHistory[]
}

export interface CheckerStat {
	kind: string
	kindLabel: string
	cases: number
	agreement: number
	falsePasses: number
	falseBlocks: number
	unknown: number
}

export interface StandingRuleOffer {
	key: string
	agentId: string
	agentName: string
	kind: string
	kindLabel: string
	audience: MandateAudience
	clean: number
	/** The offer always writes a Check then do row: it replaces the person's tap on a Draft group. */
	tier: 'check_then_do'
}

export interface PilotFlow {
	id: string
	title: string
}

export interface OverviewGrant {
	integrationId: string
	agentId: string
	access: 'none' | 'read' | 'draft' | 'read_write'
	/** Only the groups a person set; a group left out follows access. */
	groupLevels: Record<string, 'read' | 'draft' | 'read_write'>
}

export interface MandatesOverview {
	canEdit: boolean
	agents: Array<{ id: string; name: string }>
	ladder: LadderIntegration[]
	grants: OverviewGrant[]
	rows: OverviewRow[]
	floors: Array<{ id: string; label: string }>
	checker: CheckerStat[]
	offers: StandingRuleOffer[]
	pilot: PilotFlow[]
	/** The kinds a new row can be keyed on, with their labels. */
	kindChoices: Array<{ kind: string; label: string }>
	limits: string[]
	notes: {
		off: string
		groups: string
		effective: string
	}
}

/** Which send kind belongs to which integration group. Sends are the only kinds keyed to a group. */
export const SEND_KIND_GROUP: Readonly<Record<string, { provider: string; group: string }>> = {
	email: { provider: 'gmail', group: 'send' },
	agent_email: { provider: 'resend', group: 'own_address_email' },
	linkedin_message: { provider: 'linkedin-unipile', group: 'messages' },
	linkedin_inmail: { provider: 'linkedin-unipile', group: 'messages' },
	linkedin_comment: { provider: 'linkedin-unipile', group: 'comments' },
	linkedin_comment_reply: { provider: 'linkedin-unipile', group: 'comments' },
	linkedin_post: { provider: 'linkedin-unipile', group: 'posts' },
	linkedin_post_edit: { provider: 'linkedin-unipile', group: 'posts' },
	linkedin_connection_request: { provider: 'linkedin-unipile', group: 'connection_requests' },
	slack_message: { provider: 'slack', group: 'messages' },
}

const LEVEL_RANK: Record<'none' | 'read' | 'draft' | 'read_write', number> = {
	none: 0,
	read: 1,
	draft: 2,
	read_write: 3,
}

const loosest = (
	levels: Array<'none' | 'read' | 'draft' | 'read_write'>,
): 'none' | 'read' | 'draft' | 'read_write' =>
	levels.reduce((best, l) => (LEVEL_RANK[l] > LEVEL_RANK[best] ? l : best), 'none')

export const kindLabel = (kind: string): string => {
	if (isSendKind(kind)) return SEND_KIND_LABELS[kind]
	if (kind.startsWith('tool:')) return `All writes on ${providerLabel(kind.slice(5))}`
	return kind
}

/** The agent's level that governs one row kind, or null when the kind names no known target. */
export function levelForKind(
	access: readonly ActorIntegrationAccess[],
	kind: string,
): 'none' | 'read' | 'draft' | 'read_write' | null {
	if (isSendKind(kind)) {
		const target = SEND_KIND_GROUP[kind]
		if (!target) return null
		const matches = access.filter((a) => a.provider === target.provider)
		if (matches.length === 0) return 'none'
		return loosest(
			matches.map((a) => (a.access === 'none' ? 'none' : (a.groups[target.group] ?? a.access))),
		)
	}
	if (kind.startsWith('tool:')) {
		const provider = kind.slice('tool:'.length)
		const matches = access.filter((a) => a.provider === provider)
		if (matches.length === 0) return 'none'
		return loosest(matches.map((a) => a.access))
	}
	return null
}

/**
 * The ladder answer for one level and one row: the strictest of the two, in the one order the
 * gate uses. `viaDraft` is false for a tool call, which is why a Check then do or Do and tell row
 * there answers Refused: only a saved draft can wait for release today.
 */
export function ladderRung(
	level: 'none' | 'read' | 'draft' | 'read_write' | null,
	rowTier: MandateTier | null,
	viaDraft: boolean,
): { rung: RungKey; cause: LadderCell['cause'] } {
	if (level === null) return { rung: 'unknown', cause: 'unknown' }
	if (level === 'none') return { rung: 'off', cause: 'off' }
	if (level === 'read') return { rung: 'read', cause: 'read' }
	if (level === 'draft') {
		if (rowTier === 'check_then_do' && viaDraft) return { rung: 'check', cause: 'row' }
		return { rung: 'ask', cause: rowTier ? 'row' : 'level' }
	}
	// Full
	if (!rowTier) return { rung: 'do', cause: 'level' }
	if (rowTier === 'ask') return { rung: 'ask', cause: 'row' }
	if (!viaDraft) return { rung: 'refuse', cause: 'refuse' }
	return { rung: rowTier === 'do_and_tell' ? 'do' : 'check', cause: 'row' }
}

const TIER_RANK: Record<MandateTier, number> = { ask: 0, check_then_do: 1, do_and_tell: 2 }

const strictestTier = (tiers: MandateTier[]): MandateTier | null => {
	if (tiers.length === 0) return null
	return tiers.reduce((a, b) => (TIER_RANK[a] <= TIER_RANK[b] ? a : b))
}

interface AgentRow {
	id: string
	name: string
}

async function loadAgents(db: Database, workspaceId: string): Promise<AgentRow[]> {
	const rows = await db
		.select({ id: actors.id, name: actors.name })
		.from(actors)
		.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
		.where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(actors.type, 'agent')))
		.orderBy(actors.name)
	return rows.map((r) => ({ id: r.id, name: r.name ?? 'Untitled agent' }))
}

interface IntegrationShape {
	integrationId: string
	provider: string
	name: string
	wholeIntegration: boolean
	groups: LadderGroup[]
}

function integrationName(row: ActorIntegrationAccess): string {
	const base = row.displayName ?? providerLabel(row.provider)
	return row.accountLabel ? `${base} (${row.accountLabel})` : base
}

/** The integrations of a workspace, from any agent's access list (they all list the same rows). */
function integrationShapes(agentAccess: ActorIntegrationAccess[][]): IntegrationShape[] {
	const seen = new Map<string, ActorIntegrationAccess>()
	for (const rows of agentAccess) {
		for (const row of rows) if (!seen.has(row.integrationId)) seen.set(row.integrationId, row)
	}
	return [...seen.values()].map((row) => {
		const groups = groupsOf(row.provider)
		return {
			integrationId: row.integrationId,
			provider: row.provider,
			name: integrationName(row),
			wholeIntegration: groups.length === 0,
			groups:
				groups.length === 0
					? [{ key: '', label: 'Writes', draft: true, onlyReadOrFull: false, cells: [] }]
					: groups.map((g) => ({
							key: g.key,
							label: g.label,
							draft: g.draft,
							onlyReadOrFull: !g.draft,
							cells: [],
						})),
		}
	})
}

/** The kinds a group's writes are keyed on, for matching exception rows to a ladder cell. */
function kindsForGroup(provider: string, groupKey: string): string[] {
	// A provider whose groups are not sends (GitHub) keys its rows by tool:provider.
	const sendKinds = Object.entries(SEND_KIND_GROUP)
		.filter(([, target]) => target.provider === provider && target.group === groupKey)
		.map(([kind]) => kind)
	if (sendKinds.length > 0) return sendKinds
	return [`tool:${provider}`]
}

/**
 * The ladder: for each integration and each of its groups, every agent's level and the answer
 * after the rows are applied. A row with an audience or an initiator is counted here as a
 * tightening, because it does tighten at least that case; the row list shows its exact scope.
 */
function buildLadder(
	shapes: IntegrationShape[],
	agents: AgentRow[],
	accessByAgent: Map<string, ActorIntegrationAccess[]>,
	rows: MandateRowInput[],
): LadderIntegration[] {
	return [...shapes]
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((shape) => ({
			integrationId: shape.integrationId,
			provider: shape.provider,
			name: shape.name,
			wholeIntegration: shape.wholeIntegration,
			groups: shape.groups.map((group) => {
				const kinds = kindsForGroup(shape.provider, group.key)
				const cells: LadderCell[] = agents.map((agent) => {
					const access = accessByAgent.get(agent.id) ?? []
					const own = access.find((a) => a.integrationId === shape.integrationId)
					const level =
						!own || own.access === 'none'
							? 'none'
							: group.key === ''
								? own.access
								: (own.groups[group.key] ?? own.access)
					const matching = rows.filter(
						(r) => kinds.includes(r.kind) && (r.agentId === null || r.agentId === agent.id),
					)
					const tier = strictestTier(matching.map((r) => r.tier))
					const viaDraft = !shape.wholeIntegration && group.draft
					const answer = ladderRung(level, tier, viaDraft)
					const row = matching.find((r) => r.tier === tier) ?? null
					const scope =
						row && (row.audience || row.initiator)
							? ` (only ${row.audience ?? 'any audience'}${row.initiator ? `, ${row.initiator}` : ''})`
							: ''
					return {
						agentId: agent.id,
						agentName: agent.name,
						level,
						rung: answer.rung,
						rungLabel: RUNG_LABELS[answer.rung],
						cause: answer.cause,
						causeLabel:
							answer.cause === 'row'
								? `${CAUSE_LABELS.row}${scope}`
								: (CAUSE_LABELS[answer.cause] ?? answer.cause),
						rowId: answer.cause === 'row' ? (row?.id ?? null) : null,
					}
				})
				return { ...group, cells }
			}),
		}))
}

interface RawHistoryRow {
	id: number
	action: string
	created_at: string
	data: {
		mandate_id?: string
		from?: string
		to?: string
		cause?: string
	} | null
}

async function loadRowHistory(
	db: Database,
	workspaceId: string,
): Promise<Map<string, RowHistory[]>> {
	const rows = (await db.execute(sql`
		select id, action, created_at, data
		from events
		where workspace_id = ${workspaceId}
		  and action in ('mandate_dropped', 'mandate_put_back')
		order by id desc
		limit 500
	`)) as unknown as RawHistoryRow[]
	const byRow = new Map<string, RowHistory[]>()
	for (const row of rows) {
		const mandateId = row.data?.mandate_id
		if (!mandateId) continue
		const list = byRow.get(mandateId) ?? []
		list.push({
			at: new Date(row.created_at).toISOString(),
			kind: row.action === 'mandate_dropped' ? 'dropped' : 'restored',
			from: row.data?.from ?? null,
			to: row.data?.to ?? null,
			cause: row.data?.cause ?? null,
			eventId: Number(row.id),
		})
		byRow.set(mandateId, list)
	}
	return byRow
}

interface RawStatRow {
	kind: string
	cases: number
	agreement: number
	false_passes: number
	false_blocks: number
	unknown_count: number
}

async function loadCheckerStats(db: Database, workspaceId: string): Promise<CheckerStat[]> {
	const rows = (await db.execute(sql`
		select kind,
		       count(*)::int as cases,
		       count(*) filter (
		         where (person_verdict = 'as_is' and checker_verdict = 'pass')
		            or (person_verdict in ('edited', 'rejected') and checker_verdict = 'fail')
		       )::int as agreement,
		       count(*) filter (
		         where person_verdict in ('edited', 'rejected') and checker_verdict = 'pass'
		       )::int as false_passes,
		       count(*) filter (
		         where person_verdict = 'as_is' and checker_verdict = 'fail'
		       )::int as false_blocks,
		       count(*) filter (
		         where checker_verdict is null or checker_verdict = 'unknown'
		       )::int as unknown_count
		from check_eval_cases
		where workspace_id = ${workspaceId}
		group by kind
		order by kind
	`)) as unknown as RawStatRow[]
	return rows.map((r) => ({
		kind: r.kind,
		kindLabel: kindLabel(r.kind),
		cases: Number(r.cases),
		agreement: Number(r.agreement),
		falsePasses: Number(r.false_passes),
		falseBlocks: Number(r.false_blocks),
		unknown: Number(r.unknown_count),
	}))
}

interface RawDecisionRow {
	id: number
	entity_id: string
	data: {
		description?: { agentId?: string; audience?: MandateAudience }
		inputs?: { floorId?: string | null }
	} | null
}

interface RawCaseRow {
	object_id: string
	kind: string
	person_verdict: string
	checker_verdict: string | null
}

/**
 * Standing-rule offers: ten clean answers in a row on one agent, kind and audience, where the
 * checker agreed and the action was not a floor. Nothing is written here; the page's one tap
 * writes the earned row.
 */
async function loadOffers(
	db: Database,
	workspaceId: string,
	agentAccess: Map<string, ActorIntegrationAccess[]>,
	rows: MandateRowInput[],
	agents: AgentRow[],
): Promise<StandingRuleOffer[]> {
	const decisions = (await db.execute(sql`
		select id, entity_id::text as entity_id, data
		from events
		where workspace_id = ${workspaceId} and action = ${GATE_DECISION_ACTION}
		order by id desc
		limit 600
	`)) as unknown as RawDecisionRow[]
	const facts = new Map<
		string,
		{ agentId: string; audience: MandateAudience; floorId: string | null }
	>()
	for (const d of decisions) {
		const agentId = d.data?.description?.agentId
		const audience = d.data?.description?.audience
		if (!agentId || !audience) continue
		// Newest first, so the first decision for one object is the one the case belongs to.
		if (!facts.has(d.entity_id)) {
			facts.set(d.entity_id, { agentId, audience, floorId: d.data?.inputs?.floorId ?? null })
		}
	}
	const cases = (await db.execute(sql`
		select object_id::text as object_id, kind, person_verdict, checker_verdict
		from check_eval_cases
		where workspace_id = ${workspaceId}
		order by created_at desc
		limit 1000
	`)) as unknown as RawCaseRow[]

	interface State {
		agentId: string
		kind: string
		audience: MandateAudience
		clean: number
		broken: boolean
	}
	const states = new Map<string, State>()
	for (const c of cases) {
		const fact = facts.get(c.object_id)
		if (!fact) continue
		const key = `${fact.agentId}|${c.kind}|${fact.audience}`
		const state = states.get(key) ?? {
			agentId: fact.agentId,
			kind: c.kind,
			audience: fact.audience,
			clean: 0,
			broken: false,
		}
		const clean =
			c.person_verdict === 'as_is' && c.checker_verdict === 'pass' && fact.floorId === null
		if (!clean) state.broken = true
		else if (!state.broken) state.clean += 1
		states.set(key, state)
	}

	const agentNames = new Map(agents.map((a) => [a.id, a.name]))
	const offers: StandingRuleOffer[] = []
	for (const [key, state] of states) {
		if (state.clean < 10) continue
		const level = levelForKind(agentAccess.get(state.agentId) ?? [], state.kind)
		// A rule can only replace a person's tap on a Draft group; on Full there is nothing to earn.
		if (level !== 'draft') continue
		const already = rows.some(
			(r) =>
				r.kind === state.kind &&
				(r.agentId === null || r.agentId === state.agentId) &&
				(r.audience === null || r.audience === state.audience),
		)
		if (already) continue
		offers.push({
			key,
			agentId: state.agentId,
			agentName: agentNames.get(state.agentId) ?? 'Untitled agent',
			kind: state.kind,
			kindLabel: kindLabel(state.kind),
			audience: state.audience,
			clean: state.clean,
			tier: 'check_then_do',
		})
	}
	return offers
}

/**
 * The standing-rule offers for a workspace, for the digest and the page alike. Reads only.
 */
export async function listStandingRuleOffers(
	db: Database,
	workspaceId: string,
): Promise<StandingRuleOffer[]> {
	const [agents, rows] = await Promise.all([
		loadAgents(db, workspaceId),
		loadMandateRows(db, workspaceId),
	])
	const accessLists = await Promise.all(agents.map((a) => listAgentAccess(db, workspaceId, a.id)))
	const accessByAgent = new Map<string, ActorIntegrationAccess[]>()
	for (const [i, agent] of agents.entries()) accessByAgent.set(agent.id, accessLists[i] ?? [])
	return loadOffers(db, workspaceId, accessByAgent, rows, agents)
}

async function loadPilotFlows(db: Database, workspaceId: string): Promise<PilotFlow[]> {
	const rows = await db
		.select({ id: objects.id, title: objects.title })
		.from(objects)
		.where(
			and(
				eq(objects.workspaceId, workspaceId),
				eq(objects.type, 'loop'),
				eq(objects.status, 'pilot'),
			),
		)
		.orderBy(desc(objects.updatedAt))
		.limit(50)
	return rows.map((r) => ({ id: r.id, title: r.title ?? 'Untitled flow' }))
}

const LIMITS = [
	'Saved keys cannot be held: Maskin cannot tell which API a key belongs to.',
	'Shell commands are outside the gate.',
	'Command-line and private-address servers are on or off at launch only.',
	'GitHub writes are grouped but not held yet: the token proxy comes in a later task.',
]

export async function buildMandatesOverview(
	db: Database,
	workspaceId: string,
	actorId: string,
): Promise<MandatesOverview> {
	const [agents, mandateRows, canEdit] = await Promise.all([
		loadAgents(db, workspaceId),
		loadMandateRows(db, workspaceId),
		isWorkspaceHumanAdminOrOwner(db, actorId, workspaceId),
	])
	const accessLists = await Promise.all(agents.map((a) => listAgentAccess(db, workspaceId, a.id)))
	const accessByAgent = new Map<string, ActorIntegrationAccess[]>()
	for (const [i, agent] of agents.entries()) accessByAgent.set(agent.id, accessLists[i] ?? [])

	const shapes = integrationShapes(accessLists)
	const ladder = buildLadder(shapes, agents, accessByAgent, mandateRows)
	const grants: OverviewGrant[] = []
	for (const agent of agents) {
		for (const row of accessByAgent.get(agent.id) ?? []) {
			grants.push({
				integrationId: row.integrationId,
				agentId: agent.id,
				access: row.access,
				groupLevels: row.groups,
			})
		}
	}
	const [history, checker, pilot] = await Promise.all([
		loadRowHistory(db, workspaceId),
		loadCheckerStats(db, workspaceId),
		loadPilotFlows(db, workspaceId),
	])
	const offers = await loadOffers(db, workspaceId, accessByAgent, mandateRows, agents)
	const kinds = new Set<string>([
		...Object.keys(SEND_KIND_LABELS),
		...[...new Set(shapes.map((s) => s.provider))].map((p) => `tool:${p}`),
		...mandateRows.map((r) => r.kind),
	])
	const kindChoices = [...kinds].map((kind) => ({ kind, label: kindLabel(kind) }))

	const rows: OverviewRow[] = mandateRows.map((r) => {
		const appliesTo = r.agentId ? agents.filter((a) => a.id === r.agentId) : agents
		const viaDraft = isSendKind(r.kind)
		const effective: RowEffective[] = appliesTo.map((agent) => {
			const level = levelForKind(accessByAgent.get(agent.id) ?? [], r.kind)
			const answer = ladderRung(level, r.tier, viaDraft)
			return {
				agentId: agent.id,
				agentName: agent.name,
				rung: answer.rung,
				rungLabel: RUNG_LABELS[answer.rung],
				cause: answer.cause,
				causeLabel: CAUSE_LABELS[answer.cause] ?? answer.cause,
			}
		})
		return {
			id: r.id,
			agentId: r.agentId,
			agentName: r.agentId ? (agents.find((a) => a.id === r.agentId)?.name ?? null) : null,
			kind: r.kind,
			kindLabel: kindLabel(r.kind),
			audience: r.audience,
			initiator: r.initiator,
			tier: r.tier,
			tierLabel: MANDATE_TIER_LABELS[r.tier],
			source: r.source,
			maxAmount: r.maxAmount ?? null,
			maxPerDay: r.maxPerDay ?? null,
			effective,
			history: history.get(r.id) ?? [],
		}
	})

	return {
		canEdit,
		agents,
		ladder,
		grants,
		rows,
		floors: FLOOR_IDS.map((id) => ({ id, label: FLOOR_LABELS[id] })),
		checker,
		offers,
		pilot,
		kindChoices,
		limits: LIMITS,
		notes: {
			off: 'Off detaches the tool server from the agent. Read attaches it and never writes.',
			groups:
				'Groups marked Read or Full only have no draft to approve, so Ask and Check then do cannot exist there.',
			effective:
				'One answer per group: the strictest of the group level and the exception row. Read is never lifted.',
		},
	}
}

/** Audience and initiator lists for the page's editor. */
export const OVERVIEW_AUDIENCES = MANDATE_AUDIENCES
export const OVERVIEW_INITIATORS = MANDATE_INITIATORS
