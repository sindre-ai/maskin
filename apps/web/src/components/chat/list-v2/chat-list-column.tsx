import { ChatDisplayPanel } from '@/components/chat/chat-display-panel'
import { ChatFilterChips } from '@/components/chat/chat-filter-chips'
import { ConversationList } from '@/components/chat/conversation-list'
import { useActors } from '@/hooks/use-actors'
import { useSearchEverything } from '@/hooks/use-search-everything'
import {
	type ChatListGroupBy,
	trackChatsTeamFilterUsed,
	trackChatsTypeFilterUsed,
} from '@/lib/analytics'
import { teamOptions as buildTeamOptions } from '@/lib/chat-display'
import { CHAT_PILLS, type ChatPill } from '@/lib/chat-list-v2'
import { splitChatQuery } from '@/lib/chat-search-pills'
import type { ChatsFilter } from '@/lib/chats-filter'
import { type ListSection, wordsWithoutMention } from '@/lib/list-search'
import type { ChatType } from '@maskin/shared'
import { type ReactNode, useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChatListV2 } from './chat-list'
import { ChatListHeader } from './chat-list-header'

// Key per pill value, resolved with t() at render time (the labels live in lib/chat-list-v2).
const PILL_LABEL_KEY: Partial<Record<ChatPill, string>> = {
	direct: 'chatListColumn.pillDirect',
	unread: 'chatListColumn.pillUnread',
	working: 'chatListColumn.pillWorking',
	later: 'chatListColumn.pillLater',
}

const GROUP_BY_KEY = 'chat-list-group-by'
const GROUP_BY_VALUES: ChatListGroupBy[] = ['date', 'status', 'agent', 'tag', 'type', 'none']

/** Group by sticks between visits, like the other list display choices. Date is the default. */
export function usePersistedGroupBy(): [ChatListGroupBy, (next: ChatListGroupBy) => void] {
	const [groupBy, setGroupBy] = useState<ChatListGroupBy>(() => {
		try {
			const stored = localStorage.getItem(GROUP_BY_KEY)
			return GROUP_BY_VALUES.find((v) => v === stored) ?? 'date'
		} catch {
			return 'date'
		}
	})
	const update = useCallback((next: ChatListGroupBy) => {
		setGroupBy(next)
		try {
			localStorage.setItem(GROUP_BY_KEY, next)
		} catch {
			// A browser that refuses storage still groups for this visit.
		}
	}, [])
	return [groupBy, update]
}

/**
 * The new chat list's whole column: head, pills and list. Archived, Threads and Pinned stay on the
 * lists they have today (they are not pills), so the column hands those to the existing list.
 */
export function ChatListColumn({
	workspaceId,
	filter,
	onFilterChange,
	pill,
	onPillChange,
	query,
	onQueryChange,
	titled,
	pageTitle,
	hideStartLink,
	belowHeader,
	listOverride,
	group,
	onGroupChange,
	types,
	onTypesChange,
	teams,
	onTeamsChange,
	onResetFilters,
	onClearTypeTeam,
	onResetAll,
}: {
	workspaceId: string
	filter: ChatsFilter
	onFilterChange: (next: ChatsFilter) => void
	pill: ChatPill
	onPillChange: (next: ChatPill) => void
	query: string
	onQueryChange: (next: string) => void
	titled: boolean
	pageTitle?: boolean
	hideStartLink?: boolean
	/** Sits between the list head and the list: the External pill. */
	belowHeader?: ReactNode
	/** Replaces the list while set: the External list. */
	listOverride?: ReactNode
	/** Group by from the URL. Absent falls back to the one this browser remembers, else Date. */
	group?: ChatListGroupBy
	onGroupChange: (next: ChatListGroupBy | undefined) => void
	types: ChatType[]
	onTypesChange: (next: ChatType[]) => void
	teams: string[]
	onTeamsChange: (next: string[]) => void
	/** Clears Show, Type and Team. */
	onResetFilters: () => void
	/** Clears Type and Team only: the empty state's "View all chats". */
	onClearTypeTeam: () => void
	/** Clears those and Group by. */
	onResetAll: () => void
}) {
	const { t } = useTranslation('chats')
	const [selecting, setSelecting] = useState(false)
	const [remembered, remember] = usePersistedGroupBy()
	const groupBy = group ?? remembered
	const setGroupBy = (next: ChatListGroupBy) => {
		remember(next)
		onGroupChange(next === 'date' ? undefined : next)
	}
	// A link that still says ?filter=unread lands on the Unread pill.
	const activePill: ChatPill = filter === 'unread' ? 'unread' : pill
	const legacyList = filter === 'archived' || filter === 'threads' || filter === 'pinned'

	// The Show filter of the @ menu. It reads and writes the same state as the pills under the
	// search box, so a pill and a pill-button are one filter.
	const showSection = useMemo<ListSection>(
		() => ({
			id: 'show',
			heading: t('chatListColumn.show'),
			options: [
				...CHAT_PILLS.filter((p) => p.value !== 'all').map((p) => {
					const labelKey = PILL_LABEL_KEY[p.value]
					return { id: p.value, label: labelKey ? t(labelKey) : p.label }
				}),
				{ id: 'archived', label: t('chatListColumn.archived') },
			],
			selected: filter === 'archived' ? ['archived'] : activePill !== 'all' ? [activePill] : [],
			onSelect: (id) =>
				id === 'archived' ? onFilterChange('archived') : onPillChange(id as ChatPill),
			onRemove: (id) => (id === 'archived' ? onFilterChange('all') : onPillChange('all')),
		}),
		[filter, activePill, onFilterChange, onPillChange, t],
	)

	// What is narrowing the list besides the words: the Show pill and the with: and team: pills.
	// A trailing @word belongs to the menu and is not searched while it is typed.
	const searchQuery = wordsWithoutMention(query)
	const { pills: tokenPills, text: words } = useMemo(
		() => splitChatQuery(searchQuery),
		[searchQuery],
	)
	const showOn = filter === 'archived' || activePill !== 'all'
	const hasFilters = showOn || tokenPills.length > 0
	const { data: actors } = useActors(workspaceId)
	const searchEverything = useSearchEverything(workspaceId)
	const teamOptions = useMemo(() => buildTeamOptions(actors ?? []), [actors])
	const show: ChatsFilter =
		filter === 'archived' || filter === 'pinned' || filter === 'threads'
			? filter
			: activePill === 'unread'
				? 'unread'
				: 'all'
	// All and Unread are the list's own pills; the rest are lists of their own.
	const onShowChange = (next: ChatsFilter) => {
		if (next === 'all' || next === 'unread') onPillChange(next)
		else onFilterChange(next)
	}
	const display = (
		<ChatDisplayPanel
			show={show}
			onShowChange={onShowChange}
			groupBy={groupBy}
			onGroupByChange={setGroupBy}
			types={types}
			onTypesChange={(next) => {
				onTypesChange(next)
				trackChatsTypeFilterUsed({ selected_count: next.length })
			}}
			teams={teams}
			onTeamsChange={(next) => {
				onTeamsChange(next)
				trackChatsTeamFilterUsed({ selected_count: next.length })
			}}
			teamOptions={teamOptions}
			onResetFilters={onResetFilters}
			onResetAll={() => {
				remember('date')
				onResetAll()
			}}
			onSelectChats={legacyList ? undefined : () => setSelecting(true)}
		/>
	)
	const handOver = () => {
		const names = tokenPills.filter((p) => p.operator === 'with').map((p) => p.value.toLowerCase())
		searchEverything(words.trim(), {
			types: ['chat'],
			participants: (actors ?? [])
				.filter((a) => names.includes(a.name.toLowerCase()))
				.map((a) => a.id),
		})
	}
	// A pill change also drops the legacy filter, so one call clears the Show filter.
	const clearFilters = () => {
		onPillChange('all')
		onQueryChange(words)
	}
	return (
		<>
			<ChatListHeader
				workspaceId={workspaceId}
				titled={titled}
				pageTitle={pageTitle}
				display={display}
				query={query}
				onQueryChange={onQueryChange}
				showSection={showSection}
			/>
			{belowHeader}
			{listOverride || show === 'threads' ? null : (
				<ChatFilterChips
					types={types}
					teams={teams}
					onClearTypes={() => onTypesChange([])}
					onClearTeams={() => onTeamsChange([])}
				/>
			)}
			{listOverride ? (
				listOverride
			) : legacyList ? (
				<ConversationList
					workspaceId={workspaceId}
					filter={filter}
					query={searchQuery}
					hideStartLink={hideStartLink}
					types={types}
					teams={teams}
					onClearDisplayFilters={onClearTypeTeam}
				/>
			) : (
				<ChatListV2
					workspaceId={workspaceId}
					pill={activePill}
					onPillChange={onPillChange}
					groupBy={groupBy}
					types={types}
					teams={teams}
					onClearDisplayFilters={onClearTypeTeam}
					query={searchQuery}
					hideStartLink={hideStartLink}
					selecting={selecting}
					onSelectingChange={setSelecting}
					listSearch={{
						words,
						hasFilters,
						onClearFilters: clearFilters,
						onSearchEverything: handOver,
					}}
				/>
			)}
		</>
	)
}
