import { type Grant, loadCapabilityGrants, ruleSentence } from '@mandat/api'
import type { Database } from '@maskin/db'
import {
	MANDATE_TIERS,
	type MandateAudience,
	type MandateInitiator,
	type MandateSource,
	type MandateTier,
} from '@maskin/shared'
import { providerLabel } from '../integrations/access-preamble'
import type { ActorIntegrationAccess } from '../integrations/agent-access'
import { isWorkspaceHumanAdminOrOwner } from '../workspace-auth'
import { loadAgentsOfWorkspace } from './agents-of-workspace'
import { loadAccessByAgent } from './grants-page'
import { SEND_KIND_GROUP, kindLabel } from './overview'
import { loadMandateRows } from './rows'
import { toolRowKind } from './tool-call'
import type { MandateRowInput } from './types'

/**
 * The Who may sheet for one thing: for each capability the thing covers, the rules that narrow it.
 * A rule says which agent (or every agent), to whom, when who started the run, and the caps. Every
 * value is read from the rows the gate reads today, or from the grants table once it holds the
 * capability. Nothing is invented: a capability with no rule shows none.
 *
 * A thing covers its tool calls (kind tool:provider) and the sends of the same provider (the
 * kinds in SEND_KIND_GROUP). A direct tool call is always inside the workspace and its starter is
 * not read, so on a tool the sheet offers Ask and the caps only. Sends read the audience and the
 * starter, so they offer all three steps and both scopes.
 *
 * Once the grants table holds a capability the gate reads the grants and no longer the old rows,
 * so the sheet shows that capability read only rather than saving a rule nothing reads.
 */

export interface WhoMayRule {
	id: string
	agentId: string | null
	agentName: string | null
	audience: MandateAudience | null
	initiator: MandateInitiator | null
	tier: MandateTier
	maxAmount: number | null
	maxPerDay: number | null
	/** The action types the rule covers. Null covers every type. */
	actionTypes: string[] | null
	source: MandateSource
	/** The same words the For You card uses for this rule. */
	sentence: string
}

export interface WhoMayCapability {
	kind: string
	label: string
	/** The steps a rule on this capability may take. */
	tiers: MandateTier[]
	/** Which scopes the gate reads for this capability. */
	scopes: { audience: boolean; initiator: boolean }
	/** false when the grants table holds this capability: shown, not saved. */
	editable: boolean
	rules: WhoMayRule[]
}

export interface WhoMaySheet {
	v: 1
	canEdit: boolean
	thing: { id: string; name: string; provider: string }
	agents: Array<{ id: string; name: string }>
	capabilities: WhoMayCapability[]
}

function nameOf(row: ActorIntegrationAccess): string {
	const base = row.displayName ?? providerLabel(row.provider)
	return row.accountLabel ? `${base} (${row.accountLabel})` : base
}

/** The capabilities a provider's thing covers: its tool calls, then its sends in a fixed order. */
export function capabilitiesOfProvider(provider: string): string[] {
	const sends = Object.entries(SEND_KIND_GROUP)
		.filter(([, v]) => v.provider === provider)
		.map(([kind]) => kind)
	return [toolRowKind(provider), ...sends]
}

const isTool = (kind: string): boolean => kind.startsWith('tool:')

/** The pure part: the sheet from what the host loaded. No database, no clock. */
export function composeWhoMay(input: {
	canEdit: boolean
	thing: { id: string; name: string; provider: string }
	agents: Array<{ id: string; name: string }>
	rows: readonly MandateRowInput[]
	grants: readonly Grant[]
}): WhoMaySheet {
	const names = new Map(input.agents.map((a) => [a.id, a.name]))
	const capabilities = capabilitiesOfProvider(input.thing.provider).map((kind) => {
		const label = kindLabel(kind)
		// A tool's label starts a sentence in the section header and sits inside one in a rule.
		const inSentence = isTool(kind) ? `${label.charAt(0).toLowerCase()}${label.slice(1)}` : label
		const grantsHold = input.grants.some((g) => g.capability === kind)
		const rules: WhoMayRule[] = grantsHold
			? input.grants
					.filter(
						(g): g is Grant & { rung: MandateTier } =>
							g.capability === kind &&
							g.narrows &&
							(MANDATE_TIERS as readonly string[]).includes(g.rung),
					)
					.map((g) => ({
						id: g.id,
						agentId: g.agentId,
						audience: g.audience,
						initiator: g.initiator,
						tier: g.rung,
						maxAmount: g.maxAmount ?? null,
						maxPerDay: g.maxPerDay ?? null,
						actionTypes: g.actionTypes ?? null,
						source: g.source,
					}))
					.map((r) => withText(r, names, inSentence))
			: input.rows
					.filter((r) => r.kind === kind)
					.map((r) =>
						withText(
							{
								id: r.id,
								agentId: r.agentId,
								audience: r.audience,
								initiator: r.initiator,
								tier: r.tier,
								maxAmount: r.maxAmount ?? null,
								maxPerDay: r.maxPerDay ?? null,
								actionTypes: r.actionTypes ?? null,
								source: r.source,
							},
							names,
							inSentence,
						),
					)
		const tool = isTool(kind)
		return {
			kind,
			label,
			tiers: tool ? (['ask'] as MandateTier[]) : [...MANDATE_TIERS],
			scopes: { audience: !tool, initiator: !tool },
			editable: input.canEdit && !grantsHold,
			rules: rules.sort((a, b) => a.sentence.localeCompare(b.sentence)),
		}
	})
	return {
		v: 1,
		canEdit: input.canEdit,
		thing: input.thing,
		agents: input.agents,
		capabilities,
	}
}

function withText(
	r: Omit<WhoMayRule, 'agentName' | 'sentence'>,
	names: Map<string, string>,
	label: string,
): WhoMayRule {
	const agentName = r.agentId ? (names.get(r.agentId) ?? null) : null
	return {
		...r,
		agentName,
		sentence: ruleSentence({
			agentName,
			kindLabel: label,
			tier: r.tier,
			audience: r.audience,
			initiator: r.initiator,
			maxAmount: r.maxAmount,
			maxPerDay: r.maxPerDay,
			actionTypes: r.actionTypes,
		}),
	}
}

/** The sheet for one integration id, or null when no agent of this workspace can reach it. */
export async function buildWhoMay(
	db: Database,
	workspaceId: string,
	actorId: string,
	thingId: string,
): Promise<WhoMaySheet | null> {
	const [agents, rows, grants, canEdit] = await Promise.all([
		loadAgentsOfWorkspace(db, workspaceId),
		loadMandateRows(db, workspaceId),
		loadCapabilityGrants(db, workspaceId),
		isWorkspaceHumanAdminOrOwner(db, actorId, workspaceId),
	])
	const accessByAgent = await loadAccessByAgent(db, workspaceId, agents)
	for (const list of accessByAgent.values()) {
		const found = list.find((r) => r.integrationId === thingId)
		if (found) {
			return composeWhoMay({
				canEdit,
				thing: { id: found.integrationId, name: nameOf(found), provider: found.provider },
				agents,
				rows,
				grants,
			})
		}
	}
	return null
}
