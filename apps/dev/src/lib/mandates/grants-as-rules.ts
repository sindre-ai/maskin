import { GRANT_RUNGS, type Grant, type GrantContext, levelOfRung, viewGrants } from '@mandat/api'
import type { CapabilityGrantRung } from '@maskin/db/schema'
import type { MandateTier } from '@maskin/shared'
import type { AgentAccess } from '../integrations/agent-access'
import { groupOfTool } from '../integrations/tool-groups'
import { credentialCapability } from './credential-grants'
import { SEND_KIND_GROUP } from './send-kinds'
import type { MandateRowInput } from './types'

/**
 * What the grants table says, in the two shapes the doors already read: the level of an agent for
 * one tool, and the rows. A workspace that has moved is answered through these two functions, so
 * every door (hosted tools, the gateway, the GitHub proxy, sends, the replay) reads one source and
 * none of them reads the old level or rule rows. Pure: no database, no clock (the caller passes the
 * time in the context), so the decision and its replay cannot drift apart.
 *
 * The capability a tool is granted under is the one the move wrote it under: the send kind of the
 * group it is in (email, slack_message, ...), else tool:<provider>. A tool in no group, and the
 * integration as a whole, are tool:<provider>.
 */

const RUNG_TIER: Partial<Record<CapabilityGrantRung, MandateTier>> = {
	ask: 'ask',
	check_then_do: 'check_then_do',
	do_and_tell: 'do_and_tell',
}

const rungIndex = (r: CapabilityGrantRung): number => GRANT_RUNGS.indexOf(r)

/** The capabilities a tool of a provider is granted under. Several only when a group has several send kinds. */
export function capabilitiesOfTool(
	provider: string,
	tool: string | null,
	credentialId?: string | null,
): string[] {
	// A saved key or login is granted per credential, not per provider.
	if (credentialId) return [credentialCapability(credentialId)]
	const group = tool ? groupOfTool(provider, tool) : undefined
	if (group) {
		const sends = Object.entries(SEND_KIND_GROUP)
			.filter(([, target]) => target.provider === provider && target.group === group.key)
			.map(([kind]) => kind)
		if (sends.length > 0) return sends
	}
	return [`tool:${provider}`]
}

/**
 * The rung an agent has for one capability: its own grant (raised by a chat lift in its own chat),
 * else the default row, which is the answer for an agent added after the move. No grant at all is
 * Off: an agent nobody granted anything to gets nothing.
 */
export function rungOfCapability(
	agentId: string,
	capability: string,
	grants: readonly Grant[],
	context: GrantContext = {},
): CapabilityGrantRung {
	const view = viewGrants(agentId, capability, grants, [], context)
	if (view.own) return view.own
	const fallback = grants.find(
		(g) => g.capability === capability && g.agentId === null && !g.narrows,
	)
	return fallback?.rung ?? 'off'
}

/**
 * The agent's level for one tool, read from the grants. The strictest rung of the capabilities the
 * tool sits under. A saved key or login is on or off: any rung above Off is on.
 */
export function levelFromGrants(p: {
	provider: string
	tool: string | null
	agentId: string
	keychain: boolean
	/** The integration the level is for. A saved key or login is granted under its own id. */
	integrationId?: string | null
	grants: readonly Grant[]
	context?: GrantContext
}): AgentAccess {
	let lowest: CapabilityGrantRung = 'do'
	for (const capability of capabilitiesOfTool(
		p.provider,
		p.tool,
		p.keychain ? p.integrationId : null,
	)) {
		const rung = rungOfCapability(p.agentId, capability, p.grants, p.context)
		if (rungIndex(rung) < rungIndex(lowest)) lowest = rung
	}
	if (p.keychain) return lowest === 'off' ? 'none' : 'read_write'
	const level = levelOfRung(lowest)
	return level === null ? 'none' : level === 'full' ? 'read_write' : (level as AgentAccess)
}

/**
 * The rules the grants hold, as the rows the decision reads. An exception is a row, and an agent's
 * own grant at Check then do or Do and tell is the row that gives the level that meaning. An own
 * grant at Ask is the level itself, the default row and a chat lift are not rules, so they are not
 * rows. An exception keeps the id of the old row it was moved from, so a held send still finds it.
 */
export function rowsFromGrants(grants: readonly Grant[]): MandateRowInput[] {
	const rows: MandateRowInput[] = []
	for (const g of grants) {
		if (g.conversationId) continue
		const tier = RUNG_TIER[g.rung]
		if (!tier) continue
		if (!g.narrows && (g.agentId === null || tier === 'ask')) continue
		rows.push({
			id: g.id,
			agentId: g.agentId,
			kind: g.capability,
			audience: g.narrows ? g.audience : null,
			initiator: g.narrows ? g.initiator : null,
			tier,
			maxAmount: g.maxAmount ?? null,
			maxPerDay: g.maxPerDay ?? null,
			actionTypes: g.actionTypes ?? null,
			holdUntilDigest: g.holdUntilDigest ?? false,
			source: g.source,
		})
	}
	return rows
}
