import { type Grant, type GrantContext, accessFromView, viewGrants } from '@mandat/api'
import type { AgentAccess } from '../integrations/agent-access'
import { type ToolLevel, classifyLevel, classifyTool } from '../integrations/tool-kinds'
import { amountOfArgs } from './call-amount'
import { decideAction } from './decide'
import { detectFloor, isPermanentDelete } from './floors'
import { classifyUnplacedTool, firstWordOf } from './tool-verb'
import type { ActionDescription, GateDecision, GroupLevel, MandateRowInput } from './types'

/**
 * The mandate decision for one call of an integration tool (not a send: sends pass the send gate).
 *
 * The access passed in is the agent's level for this one tool: the level of the tool's action group
 * where a person set one, else the level on the integration (see integrations/agent-access.ts).
 * The group map below stays empty, so a Full tool keeps today's level. The seam is
 * TOOL_GROUP_LEVELS: the day a provider gets an entry, a write tool of that provider that is not
 * in it is unplaced and asks, and a placed tool takes the level it is listed at. A workspace that
 * has no rows and a provider with no entry gets exactly today's answer, which is what keeps this
 * safe to ship before the groups exist (tested before and after in tool-call.test.ts).
 */

export type PlacedLevel = 'draft' | 'full'

/** provider -> tool name -> level. Empty: the per-tool level above already carries the groups. */
export type ToolGroupLevels = Readonly<Record<string, Readonly<Record<string, PlacedLevel>>>>

export const TOOL_GROUP_LEVELS: ToolGroupLevels = {}

/** The group level of one tool, from the agent's access and the group map. */
export function levelOfTool(
	provider: string,
	toolName: string,
	access: AgentAccess,
	groups: ToolGroupLevels = TOOL_GROUP_LEVELS,
): GroupLevel {
	if (access === 'none') return null
	if (access === 'read') return 'read'
	// The access given here is already the level for this tool (its group's level where a person
	// set one), so Draft stays Draft: it asks, it never falls through to Full.
	if (access === 'draft') return 'draft'
	const providerGroups = groups[provider]
	// No group map for this provider yet: Read and write is today's Full.
	if (!providerGroups) return 'full'
	return providerGroups[toolName] ?? 'unplaced'
}

export interface ToolCallFacts {
	provider: string
	toolName: string
	args?: unknown
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } | null
	/**
	 * The level the tool itself needs, when the door knows it better than the name tables do: a
	 * custom server's own tool levels place its draft tool at Draft. Left out, the name tables decide.
	 */
	toolLevel?: ToolLevel | null
	access: AgentAccess
	agentId: string
	rows: readonly MandateRowInput[]
	/** true when a card can be posted for a person to approve this exact call. */
	approvalPath: boolean
	groups?: ToolGroupLevels
	/**
	 * How many actions of this provider's tools the agent already did today without a person's yes.
	 * Read from the daily counter by the door and passed in, so this file stays free of the clock
	 * and the database. Left out it counts as none.
	 */
	volumeToday?: number
	/**
	 * The workspace's capability grants. Left out or empty, the answer is the one the access level
	 * and the rows give, which is today's. A grant for this provider's tools speaks for them instead.
	 */
	grants?: readonly Grant[]
	/**
	 * The chat the call comes from and the time now, for a workspace that has moved to grants: a
	 * chat lift counts only in its own chat and only before it ends. Left out, no lift counts, which
	 * only tightens.
	 */
	grantContext?: GrantContext
}

/** The row kind a rule on a provider's tools is keyed on. */
export const toolRowKind = (provider: string): string => `tool:${provider}`

/** What the grants say for this agent and this provider's tools. The one lookup the gate and its description share. */
const grantViewOf = (f: ToolCallFacts) =>
	viewGrants(f.agentId, toolRowKind(f.provider), f.grants ?? [], f.rows, f.grantContext)

/**
 * One decision for a tool call. Nothing here is read from the agent beyond the tool name and its
 * arguments, which are the call itself. The audience is internal and the call is not a send:
 * first contact and price belong to the send gate, and the tool floors (finance, access) come from
 * the tool's own name through detectFloor.
 */
export function decideToolCallByRules(f: ToolCallFacts): GateDecision {
	const view = grantViewOf(f)
	// A workspace that has moved passes the context, and the access it passes in already is the
	// agent's rung for this very tool (its group's capability), read from the grants. The own grant
	// of tool:<provider> must not replace it: a group a person set lower stays lower.
	const { description, level } = describeToolCall({
		...f,
		access: f.grantContext ? f.access : accessFromView(view, f.access),
	})
	return decideAction(description, view.rows, level)
}

/**
 * The description the decision reads, and the level it reads it at. Shared with the rehearsal
 * capture, so a rehearsed call is recorded with exactly the description a live call is judged on.
 */
export function describeToolCall(f: ToolCallFacts): {
	description: ActionDescription
	level: GroupLevel
} {
	const placed = levelOfTool(f.provider, f.toolName, f.access, f.groups)
	// A tool that only needs Draft (saving a Gmail draft, a send tool that sends only an approved
	// draft) is covered by an agent at Draft: that is the step Draft exists for, so it is not asked
	// a second time. Rows and floors still tighten it. Any other tool at Draft asks.
	const level =
		placed === 'draft' &&
		(f.toolLevel ?? classifyLevel(f.provider, f.toolName, f.annotations ?? undefined)) === 'draft'
			? 'full'
			: placed
	const placedWrite = classifyTool(f.provider, f.toolName, f.annotations ?? undefined) === 'write'
	// A tool in no group is read by its first word as well, and the stricter reading wins.
	const write =
		placed === 'unplaced'
			? placedWrite || classifyUnplacedTool(f.toolName, f.annotations).write
			: placedWrite
	// A delete or remove tool is a permanent delete, and a floor, when this agent's own setting
	// passed over the rule that asks for every agent: a person made the agent Do for the tool
	// server's writes, and that never reaches a delete. Every other call keeps the answer it had.
	const passedOverAsk = grantViewOf(f).passedOverAsk === true
	const unplaced = classifyUnplacedTool(f.toolName, f.annotations)
	const floor = detectFloor({
		provider: f.provider,
		tool: f.toolName,
		args: f.args,
		write,
		audience: 'internal',
		isSend: false,
		permanentDelete:
			passedOverAsk &&
			isPermanentDelete({
				firstWord: unplaced.firstWord,
				reversible: unplaced.reversible,
				ownWork: false,
			}),
	})
	return {
		level,
		description: {
			agentId: f.agentId,
			kind: toolRowKind(f.provider),
			write,
			audience: 'internal',
			initiator: 'unknown',
			ownWork: false,
			floor,
			viaDraft: false,
			approvalPath: f.approvalPath,
			amount: amountOfArgs(f.args),
			volumeToday: f.volumeToday ?? 0,
			actionType: firstWordOf(f.toolName) || null,
		},
	}
}

const SECRET_KEY =
	/token|secret|password|passwd|authorization|api[-_]?key|credential|cookie|bearer/i
const MAX_KEYS = 12
const MAX_VALUE = 200

function shown(value: unknown): string {
	const text = typeof value === 'string' ? value : JSON.stringify(value)
	const flat = (text ?? '').replace(/\s+/g, ' ').trim()
	return flat.length > MAX_VALUE ? `${flat.slice(0, MAX_VALUE)}…` : flat
}

/**
 * The call's arguments as short lines for a card, so a person can judge the call and not only its
 * name. A value under a key that looks like a secret is hidden, each value is cut short, and only
 * the first keys are listed (the rest are counted).
 */
export function argsForCard(args: unknown): string[] {
	if (args === null || args === undefined) return []
	if (typeof args !== 'object' || Array.isArray(args)) return [`input: ${shown(args)}`]
	const entries = Object.entries(args as Record<string, unknown>).filter(([, v]) => v !== undefined)
	const lines = entries
		.slice(0, MAX_KEYS)
		.map(([k, v]) => `${k}: ${SECRET_KEY.test(k) ? '(hidden)' : shown(v)}`)
	if (entries.length > MAX_KEYS) lines.push(`and ${entries.length - MAX_KEYS} more`)
	return lines
}
