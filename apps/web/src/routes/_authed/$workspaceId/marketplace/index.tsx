import { PageHeader } from '@/components/layout/page-header'
import { LoopGrid } from '@/components/marketplace/loop-grid'
import { MarketplaceHeaderIdentity } from '@/components/marketplace/marketplace-header'
import { EmptyState } from '@/components/shared/empty-state'
import { FilterTabs } from '@/components/shared/filter-tabs'
import { ListSkeleton } from '@/components/shared/loading-skeleton'
import { QueryStateError } from '@/components/shared/query-state'
import { RouteError } from '@/components/shared/route-error'
import { Button } from '@/components/ui/button'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useInstalledLoops } from '@/hooks/use-installed-loops'
import { useInstalledMarketplaceItems, useMarketplaceLoops } from '@/hooks/use-marketplace-loops'
import type {
	InstalledLoopRow,
	MarketplaceItemInstalledEntry,
	MarketplaceItemType,
	MarketplaceLoopCounts,
	MarketplaceLoopItem,
	MarketplaceLoopSummary,
} from '@/lib/api'
import { api } from '@/lib/api'
import { focusField, usePageSearchShortcut } from '@/lib/page-search-shortcut'
import { queryKeys } from '@/lib/query-keys'
import { useWorkspace } from '@/lib/workspace-context'
import { useQueries } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { Search } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

export const Route = createFileRoute('/_authed/$workspaceId/marketplace/')({
	component: MarketplaceRoute,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

type TypeFilter = 'all' | 'loops' | MarketplaceItemType
type FilterValue = TypeFilter | string

interface FilterItem {
	value: FilterValue
	label: string
	/** Set when the label is a wording key; a use-case name is data and has none. */
	labelKey?: string
}

const TYPE_VALUES = new Set<FilterValue>(['loops', 'actor', 'trigger', 'skill', 'integration'])

const TYPE_ITEMS: FilterItem[] = [
	{ value: 'actor', label: 'Agents', labelKey: 'marketplace.section.actor' },
	{ value: 'integration', label: 'Integrations', labelKey: 'marketplace.section.integration' },
	{ value: 'loops', label: 'Flows', labelKey: 'marketplace.section.flows' },
	{ value: 'skill', label: 'Skills', labelKey: 'marketplace.section.skill' },
	{ value: 'trigger', label: 'Triggers', labelKey: 'marketplace.section.trigger' },
]

function buildUseCaseItems(counts: MarketplaceLoopCounts | undefined): FilterItem[] {
	if (!counts) return []
	return Object.keys(counts.by_use_case)
		.sort()
		.map((key) => ({ value: key, label: key }))
}

function MarketplaceRoute() {
	const { t } = useTranslation('leftovers')
	useDocumentTitle(t('marketplace.title'))
	const { workspaceId } = useWorkspace()
	const [activeFilter, setActiveFilter] = useState<FilterValue>('all')
	const [query, setQuery] = useState('')
	const filterInputRef = useRef<HTMLInputElement>(null)
	usePageSearchShortcut(() => focusField(filterInputRef.current))
	const trimmedQuery = query.trim()

	const { data, isLoading, isError, error, refetch } = useMarketplaceLoops()
	const counts = data?.counts
	const loops = data?.loops ?? []
	const useCaseItems = useMemo(() => buildUseCaseItems(counts), [counts])

	// Fetch individual items for multi-type loops (bundles) so they can be
	// shown independently in the Agents / Triggers / etc. sections.
	const multiTypeLoopIds = useMemo(
		() => loops.filter((l) => l.item_types.length > 1).map((l) => l.id),
		[loops],
	)
	const detailQueries = useQueries({
		queries: multiTypeLoopIds.map((id) => ({
			queryKey: queryKeys.marketplaceLoops.detail(id),
			queryFn: () => api.marketplaceLoops.get(id),
		})),
	})
	const allItems = useMemo(() => detailQueries.flatMap((q) => q.data?.items ?? []), [detailQueries])
	// Per-loop item fetches feed the type counts and the item sections. Until
	// they settle, `allItems` is empty for a reason that is not "no matches" —
	// treating that as an empty result renders "nothing matches those filters"
	// over data that is still arriving.
	const itemsLoading = detailQueries.some((q) => q.isLoading)
	const itemsFailed = detailQueries.some((q) => q.isError)

	// Item-level type counts for the sidebar (prefer item granularity once loaded).
	const itemCountsByType = useMemo(() => {
		const c: Partial<Record<MarketplaceItemType, number>> = {}
		for (const item of allItems) {
			const t = item.item_type as MarketplaceItemType
			c[t] = (c[t] ?? 0) + 1
		}
		return c
	}, [allItems])

	// Total catalog size shown in the header — must match the "All" chip's count.
	const allCount = useMemo(
		() => countForFilter('all', counts, itemCountsByType),
		[counts, itemCountsByType],
	)

	// Hide chips with a known zero count — "All" always stays since it's the reset action.
	const filterItems = useMemo(() => {
		const dynamicItems = [...TYPE_ITEMS, ...useCaseItems].filter((item) => {
			const count = countForFilter(item.value, counts, itemCountsByType)
			return count === undefined || count > 0
		})
		return [{ value: 'all', label: 'All', labelKey: 'marketplace.filter.all' }, ...dynamicItems]
	}, [useCaseItems, counts, itemCountsByType])

	// A selected filter is either a type ('loops' / 'actor' / ...) or a use-case
	// label — only one can be active at a time, so derive both from the same value.
	const typeFilter: TypeFilter = TYPE_VALUES.has(activeFilter)
		? (activeFilter as TypeFilter)
		: 'all'
	const useCaseFilter =
		TYPE_VALUES.has(activeFilter) || activeFilter === 'all' ? 'all' : activeFilter

	// Loop lookup for use-case filtering of items.
	const loopById = useMemo(() => {
		const m = new Map<string, MarketplaceLoopSummary>()
		for (const loop of loops) m.set(loop.id, loop)
		return m
	}, [loops])

	const filteredLoops = useMemo(
		() =>
			loops
				.filter((loop) => useCaseFilter === 'all' || loop.use_case === useCaseFilter)
				.filter((loop) => matchesLoopQuery(loop, trimmedQuery)),
		[loops, useCaseFilter, trimmedQuery],
	)

	const filteredItems = useMemo(
		() =>
			allItems
				.filter(
					(item) =>
						useCaseFilter === 'all' || loopById.get(item.loop_id)?.use_case === useCaseFilter,
				)
				.filter((item) => matchesItemQuery(item, trimmedQuery)),
		[allItems, useCaseFilter, loopById, trimmedQuery],
	)

	const { data: installsData } = useInstalledLoops(workspaceId)
	const installsByLoop = useMemo(() => {
		const map = new Map<string, InstalledLoopRow>()
		for (const row of installsData?.installs ?? []) {
			map.set(row.sourceLoopId, row)
		}
		return map
	}, [installsData])

	const { data: installedItemsData } = useInstalledMarketplaceItems(workspaceId)
	const installedItemsById = useMemo(() => {
		const map = new Map<string, MarketplaceItemInstalledEntry>()
		for (const entry of installedItemsData?.items ?? []) {
			map.set(entry.marketplace_item_id, entry)
		}
		return map
	}, [installedItemsData])

	const isMarketplaceEmpty = !isLoading && !isError && loops.length === 0
	const hasResults = filteredLoops.length > 0 || filteredItems.length > 0
	const isFilterEmpty =
		!isLoading && !isError && !itemsLoading && !isMarketplaceEmpty && !hasResults

	return (
		<div className="flex flex-col h-full min-h-0">
			<PageHeader
				stickyIdentity={
					<MarketplaceHeaderIdentity
						count={data && loops.length > 0 && !itemsLoading && !itemsFailed ? allCount : undefined}
					/>
				}
			/>

			<nav
				aria-label={t('marketplace.filter.navAria')}
				className="mb-3 flex flex-col gap-2 lg:flex-row lg:items-start"
			>
				<div className="min-w-0 flex-1" data-testid="marketplace-filter-chips">
					<ChipStrip
						items={filterItems}
						active={activeFilter}
						onSelect={setActiveFilter}
						counts={counts}
						itemCounts={itemCountsByType}
					/>
				</div>
				<label className="flex h-8 w-full shrink-0 items-center gap-2 rounded-full bg-secondary px-3 text-muted-foreground md:w-72">
					<Search size={14} aria-hidden className="shrink-0" />
					<input
						ref={filterInputRef}
						type="search"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t('marketplace.filter.placeholder')}
						aria-label={t('marketplace.filter.inputAria')}
						className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
					/>
				</label>
			</nav>

			<div className="flex-1 min-w-0">
				{/* The catalogue loaded but some loops' items didn't, so the type
				    chips and counts below understate what's actually available. */}
				{!isError && itemsFailed ? (
					<p className="mb-3 text-[11.5px] text-muted-foreground">
						{t('marketplace.error.itemsIncomplete')}
					</p>
				) : null}
				{isError ? (
					<QueryStateError
						title={t('marketplace.error.loadFailed')}
						error={error ?? new Error(t('marketplace.error.tryRefreshing'))}
						onRetry={refetch ? () => refetch() : undefined}
					/>
				) : isLoading ? (
					<ListSkeleton rows={8} />
				) : isMarketplaceEmpty ? (
					<EmptyState
						title={t('marketplace.empty.title')}
						description={t('marketplace.empty.description')}
					/>
				) : isFilterEmpty ? (
					<EmptyState
						title={t('marketplace.empty.noMatch')}
						action={
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() => {
									setQuery('')
									setActiveFilter('all')
								}}
							>
								{t('marketplace.filter.clear')}
							</Button>
						}
					/>
				) : (
					<LoopGrid
						loops={filteredLoops}
						items={filteredItems}
						typeFilter={typeFilter}
						workspaceId={workspaceId}
						installLookup={(id) => installsByLoop.get(id)}
						installedItemLookup={(id) => installedItemsById.get(id)}
					/>
				)}
			</div>
		</div>
	)
}

function ChipStrip({
	items,
	active,
	onSelect,
	counts,
	itemCounts,
}: {
	items: FilterItem[]
	active: string
	onSelect: (value: string) => void
	counts: MarketplaceLoopCounts | undefined
	itemCounts: Partial<Record<MarketplaceItemType, number>>
}) {
	const { t } = useTranslation('leftovers')
	const tabs = items.map((item) => ({
		label: item.labelKey ? t(item.labelKey) : item.label,
		value: item.value,
		count: countForFilter(item.value, counts, itemCounts),
	}))
	return (
		<FilterTabs
			aria-label={t('marketplace.filter.chipsAria')}
			variant="chip"
			tabs={tabs}
			value={active}
			onChange={(value) => onSelect(value)}
			// v16 wraps the chips onto further lines; below md they stay one
			// scrollable strip so the list is not pushed down the phone screen.
			className="pb-1 md:flex-wrap md:overflow-x-visible md:pb-0 max-md:[&>button]:min-h-11"
		/>
	)
}

const ATOM_TYPES: MarketplaceItemType[] = ['actor', 'trigger', 'skill', 'integration']

function countForType(
	type: MarketplaceItemType,
	counts: MarketplaceLoopCounts,
	itemCounts: Partial<Record<MarketplaceItemType, number>>,
): number {
	// Use item-level count once loaded; fall back to loop-level count.
	return itemCounts[type] ?? counts.by_type[type] ?? 0
}

function countForFilter(
	value: FilterValue,
	counts: MarketplaceLoopCounts | undefined,
	itemCounts: Partial<Record<MarketplaceItemType, number>>,
): number | undefined {
	if (!counts) return undefined
	if (value === 'loops') return counts.total
	if (value === 'all') {
		// Total catalog size across every installable type — not the loop count.
		return ATOM_TYPES.reduce((sum, type) => sum + countForType(type, counts, itemCounts), 0)
	}
	if (TYPE_VALUES.has(value)) {
		return countForType(value as MarketplaceItemType, counts, itemCounts)
	}
	return counts.by_use_case[value] ?? 0
}

function matchesLoopQuery(loop: MarketplaceLoopSummary, query: string): boolean {
	if (!query) return true
	const needle = query.toLowerCase()
	return (
		loop.name.toLowerCase().includes(needle) ||
		loop.description.toLowerCase().includes(needle) ||
		(loop.use_case?.toLowerCase().includes(needle) ?? false)
	)
}

function matchesItemQuery(item: MarketplaceLoopItem, query: string): boolean {
	if (!query) return true
	const needle = query.toLowerCase()
	const snapshot = item.item_snapshot as { name?: unknown; description?: unknown } | null
	const name = typeof snapshot?.name === 'string' ? snapshot.name : ''
	const description = typeof snapshot?.description === 'string' ? snapshot.description : ''
	return name.toLowerCase().includes(needle) || description.toLowerCase().includes(needle)
}
