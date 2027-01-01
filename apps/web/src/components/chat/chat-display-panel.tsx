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
import { useTranslation } from 'react-i18next'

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
	const { t: tr } = useTranslation('leftovers')
	// Read at render, not at import, so the labels follow the language shown.
	// biome-ignore lint/correctness/useExhaustiveDependencies: tr changes with the language
	const columns = useMemo<DisplayPanelColumn[]>(
		() => CHAT_GROUP_BY.map((g) => ({ id: g.value, label: g.label, canHide: false })),
		[tr],
	)
	// Threads list from their own endpoint, so nothing here applies to them.
	const threads = show === 'threads'
	const sections = useMemo<DisplayFilterSectionModel[]>(
		() => [
			{
				id: 'show',
				label: tr('mergechat.show'),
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
				label: tr('mergechat.chipType'),
				summary: typeSummary(types),
				pinnable: false,
				disabledNote: threads ? tr('mergechat.notForThreads') : undefined,
				options: CHAT_TYPES.map((t) => ({
					id: t,
					label: CHAT_TYPE_LABELS[t],
					active: types.includes(t),
					onToggle: () => onTypesChange(CHAT_TYPES.filter((c) => toggleItem(types, t).includes(c))),
				})),
			},
			{
				id: 'team',
				label: tr('mergechat.chipTeam'),
				summary: teamSummary(teams),
				pinnable: false,
				disabledNote: threads ? tr('mergechat.notForThreads') : undefined,
				emptyHint: tr('mergechat.noTeamsHint'),
				options: teamOptions.map((team) => ({
					id: team,
					label: team,
					active: teams.some((t) => t.toLowerCase() === team.toLowerCase()),
					onToggle: () => onTeamsChange(toggleItem(teams, team)),
				})),
			},
		],
		[show, threads, types, teams, teamOptions, onShowChange, onTypesChange, onTeamsChange, tr],
	)

	return (
		<DisplayPanel
			showView={false}
			columns={columns}
			groupBy={groupBy}
			onGroupByChange={(id) => id && onGroupByChange(id as ChatListGroupBy)}
			showNoGrouping={false}
			groupingDisabledNote={threads ? tr('mergechat.notAvailableForThreads') : undefined}
			filterSections={sections}
			activeFilterCount={displayCount({ show, types, teams })}
			resetFiltersLabel={tr('mergechat.resetFilters')}
			onResetFilters={onResetFilters}
			onResetToDefault={onResetAll}
			resetHint={null}
			extraAction={
				onSelectChats ? { label: tr('mergechat.selectChats'), onSelect: onSelectChats } : undefined
			}
		/>
	)
}
