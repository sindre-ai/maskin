import { AgentCallButton } from '@/components/agents/agent-call-button'
import { LiveCapsule } from '@/components/agents/live-call-surface'
import { DisplayPanel } from '@/components/objects/data-table/display-panel'
import { useDefaultChatAgent } from '@/hooks/use-actors'
import { typeLabel } from '@/lib/constants'
import { FEED_KIND_LABEL, type FeedKind, feedKindLabel } from '@/lib/foryou-feed'
import i18n from '@/lib/i18n'
import { useVoiceCallView } from '@/lib/voice-call-view'
import { LayoutList, Rows3 } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

export type FeedMode = 'cards' | 'list'

export interface ForYouTypeOption {
	value: string | undefined
	label: string
	count: number
}

/**
 * "Everything" plus one row per kind of card that has unread cards: Decisions, Drafts,
 * Updates, in that order (the prototype's filters). A key that is not a card kind falls
 * back to the item-type name.
 */
export function forYouTypeOptions(
	unreadCount: number,
	typeCounts: Map<string, number>,
	activeKind?: string,
): ForYouTypeOption[] {
	const kinds = Object.keys(FEED_KIND_LABEL)
	const rank = (key: string) => (kinds.includes(key) ? kinds.indexOf(key) : kinds.length)
	// The kind that is on stays listed at 0, so reading its last card never makes the
	// menu say "Everything" while the feed is still filtered.
	const entries = Array.from(typeCounts.entries())
	if (activeKind && !typeCounts.has(activeKind)) entries.push([activeKind, 0])
	return [
		{ value: undefined, label: i18n.t('objects:foryou.display.everything'), count: unreadCount },
		...entries
			.filter(([key, count]) => count > 0 || key === activeKind)
			.sort(([a], [b]) => rank(a) - rank(b))
			.map(([key, count]) => ({
				value: key,
				label: Object.hasOwn(FEED_KIND_LABEL, key)
					? feedKindLabel(key as FeedKind)
					: i18n.t('objects:foryou.display.typePlural', { type: typeLabel(key) }),
				count,
			})),
	]
}

interface ForYouDisplayProps {
	mode: FeedMode
	onModeChange: (mode: FeedMode) => void
	typeFilter: string | undefined
	onTypeFilterChange: (value: string | undefined) => void
	unreadCount: number
	typeCounts: Map<string, number>
	filterPills: boolean
	onFilterPillsChange: (value: boolean) => void
}

/**
 * For you's Display menu: the shared DisplayPanel with a Cards | List View rail
 * and a "Show" block (what the feed lists). There is no sort (the Chief of
 * Staff sets the order) and no grouping.
 */
export function ForYouDisplay({
	mode,
	onModeChange,
	typeFilter,
	onTypeFilterChange,
	unreadCount,
	typeCounts,
	filterPills,
	onFilterPillsChange,
}: ForYouDisplayProps) {
	const { t } = useTranslation('objects')
	const typeOptions = useMemo(
		() => forYouTypeOptions(unreadCount, typeCounts, typeFilter),
		[unreadCount, typeCounts, typeFilter],
	)
	const activeLabel = typeOptions.find((option) => option.value === typeFilter)?.label

	return (
		<DisplayPanel
			viewChoices={[
				{
					id: 'cards',
					label: t('foryou.display.cards'),
					icon: <LayoutList size={15} aria-hidden="true" />,
				},
				{
					id: 'list',
					label: t('foryou.display.list'),
					icon: <Rows3 size={15} aria-hidden="true" />,
				},
			]}
			viewChoice={mode}
			onViewChoiceChange={(id) => onModeChange(id === 'list' ? 'list' : 'cards')}
			filtersLabel={t('foryou.display.show')}
			resetFiltersLabel={t('foryou.display.resetFilters')}
			resetLabel={t('foryou.display.resetDisplay')}
			activeFilterCount={typeFilter ? 1 : 0}
			filterSections={[
				{
					id: 'type',
					label: t('foryou.display.kind'),
					summary: activeLabel ?? t('foryou.display.everything'),
					pinnable: false,
					defaultExpanded: true,
					options: typeOptions.map((option) => ({
						id: option.value ?? 'all',
						label: option.label,
						count: option.count,
						active: typeFilter === option.value,
						onToggle: () =>
							onTypeFilterChange(typeFilter === option.value ? undefined : option.value),
					})),
				},
				{
					id: 'bar',
					label: t('foryou.display.filterBar'),
					summary: filterPills ? t('foryou.display.on') : t('foryou.display.off'),
					pinnable: false,
					options: [
						{
							id: 'under-header',
							label: t('foryou.display.showUnderHeader'),
							active: filterPills,
							onToggle: () => onFilterPillsChange(!filterPills),
						},
					],
				},
			]}
			onResetFilters={() => onTypeFilterChange(undefined)}
			onResetToDefault={() => {
				onModeChange('cards')
				onTypeFilterChange(undefined)
				onFilterPillsChange(false)
			}}
		/>
	)
}

/**
 * Live in the For you title row: a call with the workspace's default agent
 * (the Chief of Staff). Hidden until that agent resolves; while a call is on
 * it is the same capsule every other page shows.
 */
export function ForYouLive() {
	const { t } = useTranslation('objects')
	const agent = useDefaultChatAgent()
	const liveCall = useVoiceCallView()
	if (liveCall) return <LiveCapsule />
	if (!agent) return null
	return (
		<AgentCallButton
			agent={{ id: agent.id, name: agent.name, type: 'agent' }}
			variant="detail"
			label={t('foryou.display.live')}
			shortcut={false}
		/>
	)
}
