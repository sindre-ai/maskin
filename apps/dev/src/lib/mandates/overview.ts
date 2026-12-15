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
import { FALSE_PASS_BAR, type KindScore, MIN_HARD_CASES, barDecision } from '../check/scoring'
import { providerLabel } from '../integrations/access-preamble'
import type { ActorIntegrationAccess } from '../integrations/agent-access'
import { effectiveLevel, isKeychainMode, listAgentAccess } from '../integrations/agent-access'
import { groupsOf } from '../integrations/tool-groups'
import { rehearsalSummary } from '../rehearsal/verdict'
import { isWorkspaceHumanAdminOrOwner } from '../workspace-auth'
import { pickLadderRow } from './decide'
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

/** The cell text of a group with no draft path whose level is Draft: nothing asks a person there. */
export const NEEDS_FULL_LABEL = 'Refused, needs Full'

export const CAUSE_LABELS: Record<string, string> = {
	level: 'Group level',
	default: 'Draft by default',
	row: 'Exception row',
	read: 'Read, and nothing lifts it',
	off: 'No access',
	refuse: 'Needs a saved draft, so a direct call is refused',
	needs_full: 'No draft path here, so it acts as Read until the level is Full',
	unknown: 'No group and no rule permits it',
}

export interface LadderCell {
	agentId: string
	agentName: string
	/** The agent's level for this group: Read, Draft or Full (none is Off). */
	level: 'none' | 'read' | 'draft' | 'read_write'
	rung: RungKey
	rungLabel: string
	cause: 'level' | 'default' | 'row' | 'read' | 'off' | 'refuse' | 'needs_full' | 'unknown'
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

/** The fixed rehearsal bar for a kind: 30 cases a person edited or rejected, and a false pass rate under the bar. */
export interface RehearsalBar {
	/** MIN_HARD_CASES: the count a kind must reach. Fixed, never edited on the page. */
	needed: number
	/** FALSE_PASS_BAR: the highest false pass rate allowed. Fixed. */
	falsePassBar: number
	hardCases: number
	judged: number
	falsePassRate: number | null
	allowed: boolean
	reason: string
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
	/** Where this row's kind stands against the fixed rehearsal bar. */
	bar: RehearsalBar
}

export interface CheckerStat {
	kind: string
	kindLabel: string
	cases: number
	agreement: number
	falsePasses: number
	falseBlocks: number
	unknown: number
	hardCases: number
	judged: number
	falsePassRate: number | null
	bar: RehearsalBar
}

/** The rehearsal count and false pass rate per kind, from rehearsal cases only. */
export interface RehearsalStat {
	kind: string
	kindLabel: string
	/** Judged rehearsal cases: the ones that count. A pending case is counted apart. */
	cases: number
	pending: number
	hardCases: number
	judged: number
	falsePasses: number
	falsePassRate: number | null
}

/** One rehearsed run waiting for the owner's good, edit or reject tap. */
export interface PendingRehearsal {
	caseId: string
	/** The decision record the case and the verdict route are keyed on. */
	decisionEventId: number
	kind: string
	kindLabel: string
	tool: string | null
	flowId: string | null
	flowTitle: string | null
	agentId: string | null
	agentName: string | null
	/** The exact text the agent would have sent, or the call's arguments. */
	proposedText: string
	createdAt: string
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
	/** Rehearsal count and false pass rate per kind, from rehearsed runs only. */
	rehearsal: RehearsalStat[]
	/** Runs waiting for the owner's verdict. Empty unless the caller may judge them. */
	rehearsals: PendingRehearsal[]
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

/** The first tool of a group, so effectiveLevel reads the same group the gate would. */
function groupTool(provider: string, groupKey: string): string | null {
	const group = groupsOf(provider).find((g) => g.key === groupKey)
	return group?.tools[0] ?? null
}

/**
 * The agent's level that governs one row kind, or null when the kind names no known target.
 * Reads effectiveLevel, the one function the gate uses, so a built-in cap (Resend's own-address
 * email never rises above Draft without a saved group level) shows here too.
 */
export function levelForKind(
	access: readonly ActorIntegrationAccess[],
	kind: string,
): 'none' | 'read' | 'draft' | 'read_write' | null {
	if (isSendKind(kind) || kind.startsWith('tool:')) {
		const target = isSendKind(kind) ? SEND_KIND_GROUP[kind] : null
		if (isSendKind(kind) && !target) return null
		const provider = target ? target.provider : kind.slice('tool:'.length)
		const tool = target ? groupTool(provider, target.group) : null
		const matches = access.filter((a) => a.provider === provider)
		if (matches.length === 0) return 'none'
		return loosest(
			matches.map((a) =>
				effectiveLevel(
					{
						provider: a.provider,
						keychain: isKeychainMode(a.providerMode),
						saved: a.access,
						groups: a.groups,
						chatAllowed: false,
						inPilot: false,
					},
					tool,
				),
			),
		)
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
export function integrationShapes(agentAccess: ActorIntegrationAccess[][]): IntegrationShape[] {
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

/** How tight a rung is, for combining the answers of a group that holds more than one kind. */
const RUNG_STRICTNESS: Record<RungKey, number> = {
	do: 0,
	check: 1,
	ask: 2,
	refuse: 3,
	read: 0,
	off: 0,
	unknown: 0,
}

/**
 * The ladder: for each integration and each of its groups, every agent's level and the answer
 * after the rows are applied. The level comes from effectiveLevel, the one function the gate uses,
 * so a built-in cap shows here. Per kind, the row is the one the gate would pick for a plain action
 * (most specific first, then strictest), not the strictest row anywhere; a group with more than one
 * kind shows the tightest of its kinds' answers. Only a row that covers the whole group changes the
 * cell; a row scoped to one audience or initiator tightens that case alone and is listed below with
 * its scope.
 */
export function buildLadder(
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
				const tool = group.key === '' ? null : groupTool(shape.provider, group.key)
				const viaDraft = !shape.wholeIntegration && group.draft
				const cells: LadderCell[] = agents.map((agent) => {
					const access = accessByAgent.get(agent.id) ?? []
					const own = access.find((a) => a.integrationId === shape.integrationId)
					const level = own
						? effectiveLevel(
								{
									provider: own.provider,
									keychain: isKeychainMode(own.providerMode),
									saved: own.access,
									groups: own.groups,
									chatAllowed: false,
									inPilot: false,
								},
								tool,
							)
						: 'none'
					let picked: {
						row: MandateRowInput | null
						answer: ReturnType<typeof ladderRung>
					} | null = null
					for (const kind of kinds) {
						const row = pickLadderRow(rows, [kind], agent.id)
						const answer = ladderRung(level, row?.tier ?? null, viaDraft)
						if (!picked || RUNG_STRICTNESS[answer.rung] > RUNG_STRICTNESS[picked.answer.rung]) {
							picked = { row, answer }
						}
					}
					const ladderAnswer = picked?.answer ?? ladderRung(level, null, viaDraft)
					// A group with no draft path inherits its integration's Draft level but acts as Read:
					// no saved draft exists for a person to approve, so the gate refuses and says to
					// request Full. Say that instead of Ask, which promises an approval step.
					const needsFull = group.onlyReadOrFull && level === 'draft'
					const answer: typeof ladderAnswer = needsFull
						? { rung: 'refuse', cause: 'needs_full' }
						: ladderAnswer
					const saved =
						!own || own.access === 'none'
							? 'none'
							: group.key === ''
								? own.access
								: (own.groups[group.key] ?? own.access)
					// The built-in Draft on Resend's own-address email caps a saved Full when no group
					// level is set. Say where that came from instead of calling it the group level.
					const capped = answer.cause === 'level' && level === 'draft' && saved === 'read_write'
					const cause = capped ? 'default' : answer.cause
					return {
						agentId: agent.id,
						agentName: agent.name,
						level,
						rung: answer.rung,
						rungLabel: needsFull ? NEEDS_FULL_LABEL : RUNG_LABELS[answer.rung],
						cause,
						causeLabel: CAUSE_LABELS[cause] ?? cause,
						rowId: answer.cause === 'row' ? (picked?.row?.id ?? null) : null,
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
	hard_cases: number
	judged: number
	misses_judged: number
}

/** The fixed bar's answer for one kind's counts, from the scoring module's one rule. */
function barOf(score: KindScore): RehearsalBar {
	const answer = barDecision(score)
	return {
		needed: MIN_HARD_CASES,
		falsePassBar: FALSE_PASS_BAR,
		hardCases: score.hardCases,
		judged: score.judged,
		falsePassRate: score.falsePassRate,
		allowed: answer.allowed,
		reason: answer.reason,
	}
}

const emptyScore = (kind: string): KindScore => ({
	kind,
	cases: 0,
	pending: 0,
	hardCases: 0,
	judged: 0,
	unknown: 0,
	unjudged: 0,
	agreement: null,
	falsePasses: 0,
	falseBlocks: 0,
	falsePassRate: null,
	scored: false,
})

async function loadCheckerStats(db: Database, workspaceId: string): Promise<CheckerStat[]> {
	// A pending rehearsal is not judged yet, so it is left out of every count here. It counts
	// toward nothing in the score, exactly as scoreKind treats it.
	const rows = (await db.execute(sql`
		select kind,
		       count(*) filter (
		         where person_verdict in ('as_is', 'edited', 'rejected')
		       )::int as cases,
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
		         where person_verdict in ('as_is', 'edited', 'rejected')
		           and (checker_verdict is null or checker_verdict = 'unknown')
		       )::int as unknown_count,
		       count(*) filter (
		         where person_verdict in ('edited', 'rejected')
		       )::int as hard_cases,
		       count(*) filter (
		         where person_verdict in ('as_is', 'edited', 'rejected')
		           and checker_verdict in ('pass', 'fail')
		       )::int as judged,
		       count(*) filter (
		         where person_verdict in ('edited', 'rejected')
		           and checker_verdict in ('pass', 'fail')
		       )::int as misses_judged
		from check_eval_cases
		where workspace_id = ${workspaceId}
		group by kind
		order by kind
	`)) as unknown as RawStatRow[]
	return rows.map((r) => {
		const cases = Number(r.cases)
		const falsePasses = Number(r.false_passes)
		const judged = Number(r.judged)
		const missesJudged = Number(r.misses_judged)
		const hardCases = Number(r.hard_cases)
		const falsePassRate = missesJudged > 0 ? falsePasses / missesJudged : null
		const score: KindScore = {
			kind: r.kind,
			cases,
			pending: 0,
			hardCases,
			judged,
			unknown: Number(r.unknown_count),
			unjudged: cases - judged - Number(r.unknown_count),
			agreement: judged === 0 ? null : Number(r.agreement) / judged,
			falsePasses,
			falseBlocks: Number(r.false_blocks),
			falsePassRate,
			scored: hardCases >= MIN_HARD_CASES,
		}
		return {
			kind: r.kind,
			kindLabel: kindLabel(r.kind),
			cases,
			agreement: Number(r.agreement),
			falsePasses,
			falseBlocks: Number(r.false_blocks),
			unknown: Number(r.unknown_count),
			hardCases,
			judged,
			falsePassRate,
			bar: barOf(score),
		}
	})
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

/** The rehearsal count and false pass rate per kind, from rehearsed runs only. */
async function loadRehearsalStats(db: Database, workspaceId: string): Promise<RehearsalStat[]> {
	const scores = await rehearsalSummary(db, { workspaceId })
	return scores.map((s) => ({
		kind: s.kind,
		kindLabel: kindLabel(s.kind),
		cases: s.cases,
		pending: s.pending,
		hardCases: s.hardCases,
		judged: s.judged,
		falsePasses: s.falsePasses,
		falsePassRate: s.falsePassRate,
	}))
}

interface RawPendingRow {
	case_id: string
	decision_event_id: string | number
	kind: string
	tool: string | null
	flow_id: string | null
	flow_title: string | null
	agent_id: string | null
	proposed_text: string | null
	created_at: string
}

/**
 * Every rehearsed run waiting for the owner's verdict, with the exact text the agent would have
 * sent. Reads the eval set, keyed by the decision record; the verdict route is the only writer.
 */
async function loadPendingRehearsals(
	db: Database,
	workspaceId: string,
	agentNames: Map<string, string>,
): Promise<PendingRehearsal[]> {
	const rows = (await db.execute(sql`
		select c.id::text as case_id,
		       c.decision_event_id as decision_event_id,
		       c.kind,
		       c.tool,
		       c.flow_id::text as flow_id,
		       o.title as flow_title,
		       e.data->>'agentId' as agent_id,
		       c.proposed_text,
		       c.created_at
		from check_eval_cases c
		left join objects o on o.id = c.flow_id
		left join events e on e.id = c.decision_event_id
		where c.workspace_id = ${workspaceId}
		  and c.source = 'rehearsal'
		  and c.person_verdict = 'pending'
		order by c.created_at desc
		limit 100
	`)) as unknown as RawPendingRow[]
	return rows.map((r) => ({
		caseId: r.case_id,
		decisionEventId: Number(r.decision_event_id),
		kind: r.kind,
		kindLabel: kindLabel(r.kind),
		tool: r.tool,
		flowId: r.flow_id,
		flowTitle: r.flow_title,
		agentId: r.agent_id,
		agentName: r.agent_id ? (agentNames.get(r.agent_id) ?? null) : null,
		proposedText: r.proposed_text ?? '',
		createdAt: new Date(r.created_at).toISOString(),
	}))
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
	const [history, checker, pilot, rehearsal] = await Promise.all([
		loadRowHistory(db, workspaceId),
		loadCheckerStats(db, workspaceId),
		loadPilotFlows(db, workspaceId),
		loadRehearsalStats(db, workspaceId),
	])
	// A pending run holds the exact text, so only a caller who may judge it reads the list.
	const rehearsals = canEdit
		? await loadPendingRehearsals(db, workspaceId, new Map(agents.map((a) => [a.id, a.name])))
		: []
	const offers = await loadOffers(db, workspaceId, accessByAgent, mandateRows, agents)
	const barByKind = new Map(checker.map((s) => [s.kind, s.bar]))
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
			bar: barByKind.get(r.kind) ?? barOf(emptyScore(r.kind)),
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
		rehearsal,
		rehearsals,
		offers,
		pilot,
		kindChoices,
		limits: LIMITS,
		notes: {
			off: 'Off detaches the tool server from the agent. Read attaches it and never writes.',
			groups:
				'Groups marked Read or Full only have no draft to approve, so Ask and Check then do cannot exist there.',
			effective:
				'One answer per group: the strictest of the group level and an exception row that matches the action, with the most specific row picked first as the gate does. Read is never lifted. A row scoped to one audience or initiator is listed below and tightens only that case.',
		},
	}
}

/** Audience and initiator lists for the page's editor. */
export const OVERVIEW_AUDIENCES = MANDATE_AUDIENCES
export const OVERVIEW_INITIATORS = MANDATE_INITIATORS
