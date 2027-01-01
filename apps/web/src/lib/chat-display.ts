// Pure rules for the Chats Display panel: the Type and Team filters that live in the URL as comma
// lists, the chips above the list, the count on the button and the empty copy. No React here.

import { NO_TEAM, buildTeamByAgentId, buildTeamChips } from '@/lib/agents-index-filters'
import type { ChatsFilter } from '@/lib/chats-filter'
import i18n from '@/lib/i18n'
import { CHAT_TYPES, type ChatType } from '@maskin/shared'

const tr = (key: string, options: Record<string, unknown> = {}) =>
	i18n.t(`leftovers:mergechat.${key}`, options)

export const CHAT_TYPE_LABELS: Record<ChatType, string> = {
	get direct() {
		return i18n.t('chats:chatListV2.typeDirect')
	},
	get topic() {
		return i18n.t('chats:chatListV2.typeTopic')
	},
	get group() {
		return i18n.t('chats:chatListV2.typeGroup')
	},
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
	return types.length === 0
		? i18n.t('chats:chatsFilterMenu.all')
		: types.map((t) => CHAT_TYPE_LABELS[t]).join(', ')
}

export function teamSummary(teams: readonly string[]): string {
	return teams.length === 0 ? i18n.t('chats:chatsFilterMenu.all') : teams.join(', ')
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
	label: string
	value: string
	/** The muted line beside the Team chip. */
	explainer?: string
	clearLabel: string
}

function orJoin(items: readonly string[]): string {
	return items.join(` ${tr('or')} `)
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
			label: tr('chipType'),
			value: typeSummary(types),
			clearLabel: tr('clearTypeFilter'),
		})
	}
	if (teams.length > 0) {
		chips.push({
			id: 'team',
			label: tr('chipTeam'),
			value: teams.join(', '),
			explainer: tr('teamExplainer', { teams: orJoin(teams) }),
			clearLabel: tr('clearTeamFilter'),
		})
	}
	return chips
}

function typeEmpty(type: ChatType): { title: string; body: string } {
	return { title: tr(`empty.${type}.title`), body: tr(`empty.${type}.body`) }
}

/** The empty state of a list narrowed by Type, Team or both. Null when neither is set. */
export function chatEmptyCopy({
	types,
	teams,
}: {
	types: readonly ChatType[]
	teams: readonly string[]
}): { title: string; body: string } | null {
	const team =
		teams.length === 0
			? ''
			: tr(teams.length === 1 ? 'teamOne' : 'teamMany', { names: orJoin(teams) })
	const teamBody = tr('teamBody')
	if (types.length === 0) {
		return team ? { title: tr('noChatsWithTeam', { team }), body: teamBody } : null
	}
	const single = types.length === 1 ? types[0] : undefined
	if (!team) {
		return single
			? typeEmpty(single)
			: { title: tr('noChatsTheseTypes'), body: tr('nothingHereYet') }
	}
	return {
		title: single
			? tr(`noTypeWithTeam.${single}`, { team })
			: tr('noChatsTheseTypesWithTeam', { team }),
		body: teamBody,
	}
}
