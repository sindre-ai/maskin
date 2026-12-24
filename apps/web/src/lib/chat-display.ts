// Pure rules for the Chats Display panel: the Type and Team filters that live in the URL as comma
// lists, the chips above the list, the count on the button and the empty copy. No React here.

import { NO_TEAM, buildTeamByAgentId, buildTeamChips } from '@/lib/agents-index-filters'
import type { ChatsFilter } from '@/lib/chats-filter'
import { CHAT_TYPES, type ChatType } from '@maskin/shared'

export const CHAT_TYPE_LABELS: Record<ChatType, string> = {
	direct: 'Direct',
	topic: 'Topic',
	group: 'Group',
}

/** A comma list from the URL: blanks dropped, repeats removed (case-insensitive), order kept. */
export function parseList(raw: unknown): string[] {
	if (typeof raw !== 'string') return []
	const seen = new Set<string>()
	const out: string[] = []
	for (const part of raw.split(',')) {
		const item = part.trim()
		if (!item || seen.has(item.toLowerCase())) continue
		seen.add(item.toLowerCase())
		out.push(item)
	}
	return out
}

/** The chat types in a URL value, in the fixed order Direct, Topic, Group. Unknown words drop out. */
export function parseTypes(raw: unknown): ChatType[] {
	const wanted = new Set(parseList(raw).map((t) => t.toLowerCase()))
	return CHAT_TYPES.filter((t) => wanted.has(t))
}

/** The URL value for a list: undefined when empty, so it never shows in the address. */
export function joinList(items: readonly string[]): string | undefined {
	return items.length > 0 ? items.join(',') : undefined
}

/** Adds the item, or removes it when it is already there. Teams match without regard to case. */
export function toggleItem<T extends string>(items: readonly T[], item: T): T[] {
	const key = item.toLowerCase()
	return items.some((i) => i.toLowerCase() === key)
		? items.filter((i) => i.toLowerCase() !== key)
		: [...items, item]
}

/** What a collapsed Type row reads: "All" or the chosen types joined by ", ". */
export function typeSummary(types: readonly ChatType[]): string {
	return types.length === 0 ? 'All' : types.map((t) => CHAT_TYPE_LABELS[t]).join(', ')
}

export function teamSummary(teams: readonly string[]): string {
	return teams.length === 0 ? 'All' : teams.join(', ')
}

/**
 * The teams to offer: the first tag of each agent, A to Z. A tag that every agent carries behind
 * an earlier tag is not a team, and a filter on it would match nothing.
 */
export function teamOptions(
	agents: Array<{ id: string; type?: string; tags?: string[] }>,
): string[] {
	const onlyAgents = agents.filter((a) => a.type === undefined || a.type === 'agent')
	const teams = [...buildTeamByAgentId(onlyAgents).values()]
	return buildTeamChips(teams)
		.map((c) => c.team)
		.filter((t) => t !== NO_TEAM)
}

/** The number on the Display button. Group by is not counted. */
export function displayCount({
	show,
	types,
	teams,
}: {
	show: ChatsFilter
	types: readonly ChatType[]
	teams: readonly string[]
}): number {
	return (show !== 'all' ? 1 : 0) + (types.length > 0 ? 1 : 0) + (teams.length > 0 ? 1 : 0)
}

export interface ChatFilterChip {
	id: 'type' | 'team'
	label: 'Type' | 'Team'
	value: string
	/** The muted line beside the Team chip. */
	explainer?: string
	clearLabel: string
}

function orJoin(items: readonly string[]): string {
	return items.join(' or ')
}

/** The chips above the list, Type first. */
export function chatFilterChips({
	types,
	teams,
}: {
	types: readonly ChatType[]
	teams: readonly string[]
}): ChatFilterChip[] {
	const chips: ChatFilterChip[] = []
	if (types.length > 0) {
		chips.push({
			id: 'type',
			label: 'Type',
			value: typeSummary(types),
			clearLabel: 'Clear type filter',
		})
	}
	if (teams.length > 0) {
		chips.push({
			id: 'team',
			label: 'Team',
			value: teams.join(', '),
			explainer: `Chats with at least one ${orJoin(teams)} agent`,
			clearLabel: 'Clear team filter',
		})
	}
	return chips
}

const TYPE_EMPTY: Record<ChatType, { title: string; body: string }> = {
	direct: {
		title: 'No direct chats',
		body: 'Direct chats are one to one, with an agent or a person.',
	},
	topic: { title: 'No topic chats', body: 'Topic chats are about one bet, task or loop.' },
	group: {
		title: 'No group chats',
		body: 'Group chats have two or more people or agents besides you.',
	},
}

const TEAM_BODY = 'Chats show up here once someone on the team is in the conversation.'

/** The empty state of a list narrowed by Type, Team or both. Null when neither is set. */
export function chatEmptyCopy({
	types,
	teams,
}: {
	types: readonly ChatType[]
	teams: readonly string[]
}): { title: string; body: string } | null {
	const team =
		teams.length === 0 ? '' : `the ${orJoin(teams)} ${teams.length === 1 ? 'team' : 'teams'}`
	if (types.length === 0) {
		return team ? { title: `No chats with ${team}`, body: TEAM_BODY } : null
	}
	const single = types.length === 1 ? types[0] : undefined
	if (!team) {
		return single
			? TYPE_EMPTY[single]
			: { title: 'No chats of these types', body: 'Nothing here yet.' }
	}
	return {
		title: single ? `No ${single} chats with ${team}` : `No chats of these types with ${team}`,
		body: TEAM_BODY,
	}
}
