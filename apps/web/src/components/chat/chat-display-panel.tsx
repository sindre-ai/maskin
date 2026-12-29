import type { DisplayFilterSectionModel } from '@/components/objects/data-table/display-filter-section'
import {
	DisplayPanel,
	type DisplayPanelColumn,
} from '@/components/objects/data-table/display-panel'
import type { ChatListGroupBy } from '@/lib/analytics'
import {
	CHAT_TYPE_LABELS,
	displayCount,
	teamSummary,
	toggleItem,
	typeSummary,
} from '@/lib/chat-display'
import { CHAT_GROUP_BY } from '@/lib/chat-list-v2'
import { CHATS_FILTERS, type ChatsFilter, chatsFilterLabel } from '@/lib/chats-filter'
import { CHAT_TYPES, type ChatType } from '@maskin/shared'
import { useMemo } from 'react'

const GROUP_COLUMNS: DisplayPanelColumn[] = CHAT_GROUP_BY.map((g) => ({
	id: g.value,
	label: g.label,
	canHide: false,
}))

const NO_THREADS = 'Not available for threads'
const NO_THREADS_SHORT = 'Not for threads'
const NO_TEAMS_HINT = 'No teams yet. Open an agent and add a tag to group agents into teams.'

/**
 * The Chats screen's Display button: Group by, then Show, Type and Team under Filters. It is the
 * shared DisplayPanel, so the Agents, Objects and Chats screens read the same. Every choice is
 * held by the page (the URL), so the panel keeps no state of its own.
 */
export function ChatDisplayPanel({
	show,
	onShowChange,
	groupBy,
	onGroupByChange,
	types,
	onTypesChange,
	teams,
	onTeamsChange,
	teamOptions,
	onResetFilters,
	onResetAll,
	onSelectChats,
}: {
	show: ChatsFilter
	onShowChange: (next: ChatsFilter) => void
	groupBy: ChatListGroupBy
	onGroupByChange: (next: ChatListGroupBy) => void
	types: ChatType[]
	onTypesChange: (next: ChatType[]) => void
	teams: string[]
	onTeamsChange: (next: string[]) => void
	/** The teams the workspace's agents are on. */
	teamOptions: string[]
	onResetFilters: () => void
	onResetAll: () => void
	/** Starts select-several mode. Absent while the list is one that cannot select. */
	onSelectChats?: () => void
}) {
	// Threads list from their own endpoint, so nothing here applies to them.
	const threads = show === 'threads'
	const sections = useMemo<DisplayFilterSectionModel[]>(
		() => [
			{
				id: 'show',
				label: 'Show',
				summary: chatsFilterLabel(show),
				pinnable: false,
				options: CHATS_FILTERS.map((f) => ({
					id: f.value,
					label: f.label,
					active: show === f.value,
					onToggle: () => onShowChange(f.value),
				})),
			},
			{
				id: 'type',
				label: 'Type',
				summary: typeSummary(types),
				pinnable: false,
				disabledNote: threads ? NO_THREADS_SHORT : undefined,
				options: CHAT_TYPES.map((t) => ({
					id: t,
					label: CHAT_TYPE_LABELS[t],
					active: types.includes(t),
					onToggle: () => onTypesChange(CHAT_TYPES.filter((c) => toggleItem(types, t).includes(c))),
				})),
			},
			{
				id: 'team',
				label: 'Team',
				summary: teamSummary(teams),
				pinnable: false,
				disabledNote: threads ? NO_THREADS_SHORT : undefined,
				emptyHint: NO_TEAMS_HINT,
				options: teamOptions.map((team) => ({
					id: team,
					label: team,
					active: teams.some((t) => t.toLowerCase() === team.toLowerCase()),
					onToggle: () => onTeamsChange(toggleItem(teams, team)),
				})),
			},
		],
		[show, threads, types, teams, teamOptions, onShowChange, onTypesChange, onTeamsChange],
	)

	return (
		<DisplayPanel
			showView={false}
			columns={GROUP_COLUMNS}
			groupBy={groupBy}
			onGroupByChange={(id) => id && onGroupByChange(id as ChatListGroupBy)}
			showNoGrouping={false}
			groupingDisabledNote={threads ? NO_THREADS : undefined}
			filterSections={sections}
			activeFilterCount={displayCount({ show, types, teams })}
			resetFiltersLabel="Reset filters"
			onResetFilters={onResetFilters}
			onResetToDefault={onResetAll}
			resetHint={null}
			extraAction={onSelectChats ? { label: 'Select chats', onSelect: onSelectChats } : undefined}
		/>
	)
}
