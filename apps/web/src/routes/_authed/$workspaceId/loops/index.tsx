import { usePlanPercentEnabled } from '@/components/billing/plan-percent-context'
import { PageHeader } from '@/components/layout/page-header'
import {
	type FailedAgent,
	buildFlowsBrief,
	failedAgentForLoop,
} from '@/components/loops/loop-brief'
import { LoopCard } from '@/components/loops/loop-card'
import { isLiveLoopPill } from '@/components/loops/loop-pill'
import { LoopRow } from '@/components/loops/loop-row'
import type { DisplayFilterSectionModel } from '@/components/objects/data-table/display-filter-section'
import { DisplayPanel } from '@/components/objects/data-table/display-panel'
import { CreatePicker, isCreateShortcut } from '@/components/shared/create-picker'
import { EmptyState } from '@/components/shared/empty-state'
import { FilterTabs } from '@/components/shared/filter-tabs'
import {
	ListCountLine,
	ListEmptyState,
	SearchEverythingRow,
} from '@/components/shared/list-search/list-search-parts'
import { ListSkeleton } from '@/components/shared/loading-skeleton'
import { PageSearchInput } from '@/components/shared/page-search-input'
import { QueryStateError } from '@/components/shared/query-state'
import { RouteError } from '@/components/shared/route-error'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { TriggerRow } from '@/components/triggers/trigger-row'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { useActors } from '@/hooks/use-actors'
import { useBillingUsage } from '@/hooks/use-billing'
import { useCanWrite } from '@/hooks/use-can-write'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useLoops } from '@/hooks/use-loops'
import { useIsMobile } from '@/hooks/use-mobile'
import { sortByRank, usePageSearchRank } from '@/hooks/use-page-search-rank'
import { usePlanUsage } from '@/hooks/use-plan-usage'
import { useSearchEverything } from '@/hooks/use-search-everything'
import { useWorkspaceSessions } from '@/hooks/use-sessions'
import { useTriggerSummaries } from '@/hooks/use-triggers'
import { useUpdateTrigger } from '@/hooks/use-triggers'
import {
	useUpdateUserDisplaySettings,
	useUserDisplaySettings,
} from '@/hooks/use-user-display-settings'
import { getActiveAgentSessions } from '@/lib/agent-status'
import type { DisplaySettingsBody, LoopSummary } from '@/lib/api'
import { type ListSection, sectionsFromDisplay } from '@/lib/list-search'
import { uiLocale } from '@/lib/ui-language'
import { useWorkspace } from '@/lib/workspace-context'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { ChevronRight, LayoutList, Plus, RefreshCw, Rows3 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

// Display settings are keyed by object type; `loop` is a real object type, so
// the loops list persists its ordering in the same store Objects uses.
const LOOP_SETTINGS_KEY = 'loop'
const DEFAULT_SORT = 'updatedAt'
const DEFAULT_ORDER: 'asc' | 'desc' = 'desc'

// Below md the label gives way to the plus alone, so the title still fits beside search,
// Display and New chat at phone width.
const NEW_FLOW_BUTTON_CLASS = 'max-md:w-9 max-md:gap-0 max-md:px-0'

type FlowsView = 'cards' | 'list'
const VIEW_STORAGE_KEY = 'maskin-flows-view'

/** The saved view choice; null when the person never chose one (Cards then). */
function readSavedView(): FlowsView | null {
	try {
		const saved = window.localStorage.getItem(VIEW_STORAGE_KEY)
		return saved === 'cards' || saved === 'list' ? saved : null
	} catch {
		return null
	}
}

type LoopTab = 'all' | 'to-decide' | 'running'

const NO_AREA = '__none'

/** Every typed word must appear in the flow's name, description or tags. */
function matchesQuery(loop: LoopSummary, words: string[]): boolean {
	if (words.length === 0) return true
	const haystack = [loop.name ?? '', loop.content ?? '', ...loop.tags].join(' ').toLowerCase()
	return words.every((word) => haystack.includes(word))
}

function matchesTab(loop: LoopSummary, tab: LoopTab): boolean {
	if (tab === 'to-decide') return loop.pill === 'waiting_on_you'
	if (tab === 'running') return isLiveLoopPill(loop.pill)
	return true
}

function compareLoops(a: LoopSummary, b: LoopSummary, sort: string): number {
	if (sort === 'name') return (a.name ?? '').localeCompare(b.name ?? '', uiLocale())
	if (sort === 'inProgressCount') return a.inProgressCount - b.inProgressCount
	return new Date(a.updatedAt ?? 0).getTime() - new Date(b.updatedAt ?? 0).getTime()
}

export const Route = createFileRoute('/_authed/$workspaceId/loops/')({
	component: LoopsRoute,
	errorComponent: ({ error, reset }) => <RouteError error={error} reset={reset} />,
})

function LoopsRoute() {
	const { t } = useTranslation('agents')
	const isMobile = useIsMobile()
	useDocumentTitle(t('flow.index.title'))
	const { workspaceId } = useWorkspace()
	const canWrite = useCanWrite()
	const {
		data: loops,
		isLoading: loopsLoading,
		isError: isLoopsError,
		error: loopsError,
		refetch: refetchLoops,
	} = useLoops(workspaceId)
	const { data: triggers } = useTriggerSummaries(workspaceId)
	const { data: actors } = useActors(workspaceId)
	const { data: sessions } = useWorkspaceSessions(workspaceId)
	const updateTrigger = useUpdateTrigger(workspaceId)
	const noTeamLabel = t('flow.index.noTeam')
	const allLabel = t('flow.index.all')
	const needsYouLabel = t('flow.index.needsYou')
	const runningLabel = t('flow.index.running')
	const areaLabel = useCallback(
		(key: string) => (key === NO_AREA ? noTeamLabel : key),
		[noTeamLabel],
	)
	const tabLabel = useCallback(
		(id: Exclude<LoopTab, 'all'>) => (id === 'to-decide' ? needsYouLabel : runningLabel),
		[needsYouLabel, runningLabel],
	)
	const orderColumns = useMemo(
		() => [
			{ id: 'updatedAt', label: t('flow.index.sortLastActivity'), canHide: false },
			{ id: 'name', label: t('flow.index.sortName'), canHide: false },
			{ id: 'inProgressCount', label: t('flow.index.sortOpen'), canHide: false },
		],
		[t],
	)
	const [createPickerOpen, setCreatePickerOpen] = useState(false)
	// Collapsed by default: the automations are background plumbing, not what the page is for.
	const [automationsOpen, setAutomationsOpen] = useState(false)
	const [tab, setTab] = useState<LoopTab>('all')
	const [areaFilter, setAreaFilter] = useState<string | undefined>(undefined)
	const [query, setQuery] = useState('')
	const [savedView, setSavedView] = useState<FlowsView | null>(readSavedView)
	const view: FlowsView = savedView ?? 'cards'
	const chooseView = useCallback((next: FlowsView | null) => {
		setSavedView(next)
		try {
			if (next) window.localStorage.setItem(VIEW_STORAGE_KEY, next)
			else window.localStorage.removeItem(VIEW_STORAGE_KEY)
		} catch {
			// Storage unavailable: the choice holds for this visit only.
		}
	}, [])

	const { data: billingUsage } = useBillingUsage(workspaceId)
	// Top-up is closed: the pill says Upgrade and opens Billing to pick a plan. With
	// the percent display on it follows the 100% rule.
	const planPercentOn = usePlanPercentEnabled()
	const { state: planUsage } = usePlanUsage(workspaceId)
	const navigate = useNavigate()
	const showNoCreditsPill = planPercentOn
		? planUsage?.paused === true
		: typeof billingUsage?.credit_balance_cents === 'number'
			? billingUsage.credit_balance_cents <= 0
			: false

	const settingsQuery = useUserDisplaySettings(workspaceId, LOOP_SETTINGS_KEY)
	const upsertSettings = useUpdateUserDisplaySettings(workspaceId)
	const persistedSettings = settingsQuery.data?.settings
	const sort = persistedSettings?.sort ?? DEFAULT_SORT
	const order = persistedSettings?.order ?? DEFAULT_ORDER

	const writeSettings = useCallback(
		(patch: DisplaySettingsBody | null) => {
			upsertSettings.mutate({
				objectType: LOOP_SETTINGS_KEY,
				settings: patch === null ? {} : { ...(persistedSettings ?? {}), ...patch },
			})
		},
		[upsertSettings, persistedSettings],
	)

	useEffect(() => {
		function onKeydown(event: KeyboardEvent) {
			if (!isCreateShortcut(event)) return
			event.preventDefault()
			setCreatePickerOpen(true)
		}
		window.addEventListener('keydown', onKeydown)
		return () => window.removeEventListener('keydown', onKeydown)
	}, [])

	const sortedLoops = useMemo(() => {
		const list = [...(loops ?? [])]
		list.sort((a, b) => (order === 'asc' ? 1 : -1) * compareLoops(a, b, sort))
		return list
	}, [loops, sort, order])

	// `LoopSummary.triggerIds` is the canonical membership field — a trigger is
	// standalone iff no loop names it. (The previous target-actor heuristic hid
	// any standalone trigger that happened to share an agent with a loop.)
	const standaloneTriggers = useMemo(() => {
		if (!triggers) return []
		const tied = new Set((loops ?? []).flatMap((l) => l.triggerIds))
		return triggers.filter((t) => !tied.has(t.id))
	}, [loops, triggers])

	// Agents with a live session right now — colours the loop rows' busy line.
	const workingAgentIds = useMemo(
		() => new Set(getActiveAgentSessions(sessions ?? []).map((s) => s.actorId)),
		[sessions],
	)

	// A flow's newest failed agent, from the sessions already loaded for this page.
	const failedByLoopId = useMemo(() => {
		const map = new Map<string, FailedAgent>()
		for (const loop of loops ?? []) {
			const failed = failedAgentForLoop(loop, sessions, actors)
			if (failed) map.set(loop.id, failed)
		}
		return map
	}, [loops, sessions, actors])
	const brief = useMemo(() => buildFlowsBrief(loops ?? [], failedByLoopId), [loops, failedByLoopId])

	const hasLoops = sortedLoops.length > 0
	const words = useMemo(() => query.trim().toLowerCase().split(/\s+/).filter(Boolean), [query])
	// While words are typed the server's order wins over the Display sort, across sections too.
	const rank = usePageSearchRank(workspaceId, query, 'loop')
	const visibleLoops = useMemo(
		() =>
			sortByRank(
				sortedLoops.filter(
					(loop) =>
						matchesTab(loop, tab) &&
						(areaFilter === undefined || (loop.tags[0] ?? NO_AREA) === areaFilter) &&
						matchesQuery(loop, words),
				),
				rank,
				(loop) => loop.id,
			),
		[sortedLoops, tab, areaFilter, words, rank],
	)

	// Per-tag flow counts and the tag order (A to Z, untagged last), shared by the
	// Display menu's Area rows and the pill row above the list. Counts come off the
	// unfiltered list so a number stays put while it is the active filter.
	const { areaCounts, areas } = useMemo(() => {
		const counts = new Map<string, number>()
		for (const loop of sortedLoops) {
			const key = loop.tags[0] ?? NO_AREA
			counts.set(key, (counts.get(key) ?? 0) + 1)
		}
		const ordered = [...counts.keys()].sort((a, b) => {
			if (a === NO_AREA || b === NO_AREA) return a === NO_AREA ? 1 : -1
			return a.localeCompare(b, uiLocale(), { sensitivity: 'base', numeric: true })
		})
		return { areaCounts: counts, areas: ordered }
	}, [sortedLoops])
	// Areas only exist once some flow carries a tag.
	const hasAreas = areas.some((key) => key !== NO_AREA)
	const areaTabs = useMemo(
		() => [
			{
				label: allLabel,
				value: undefined as string | undefined,
				count: sortedLoops.length,
			},
			...areas.map((key) => ({
				label: areaLabel(key),
				value: key as string | undefined,
				count: areaCounts.get(key),
			})),
		],
		[areas, areaCounts, sortedLoops.length, allLabel, areaLabel],
	)

	// The Display menu's Show and Area rows.
	const filterSections = useMemo<DisplayFilterSectionModel[]>(() => {
		const sections: DisplayFilterSectionModel[] = [
			{
				id: 'show',
				label: t('flow.index.show'),
				summary: tab === 'all' ? allLabel : tabLabel(tab),
				pinnable: false,
				options: (['to-decide', 'running'] as const).map((id) => ({
					id,
					label: tabLabel(id),
					count: sortedLoops.filter((l) => matchesTab(l, id)).length,
					active: tab === id,
					onToggle: () => setTab(tab === id ? 'all' : id),
				})),
			},
		]
		if (hasAreas) {
			sections.push({
				id: 'area',
				label: t('flow.index.area'),
				summary: areaFilter === undefined ? allLabel : areaLabel(areaFilter),
				pinnable: false,
				options: areas.map((key) => ({
					id: key,
					label: areaLabel(key),
					count: areaCounts.get(key),
					active: areaFilter === key,
					onToggle: () => setAreaFilter(areaFilter === key ? undefined : key),
				})),
			})
		}
		return sections
	}, [sortedLoops, tab, areaFilter, areas, areaCounts, hasAreas, t, allLabel, tabLabel, areaLabel])
	const activeFilterCount = (tab !== 'all' ? 1 : 0) + (areaFilter !== undefined ? 1 : 0)
	// The @ menu: Show and Area, built from the same models as the Display menu and the chips, so a
	// pill and a chip are one filter.
	const searchSections = useMemo<ListSection[]>(
		() => sectionsFromDisplay(filterSections, [{ id: 'show' }, { id: 'area' }]),
		[filterSections],
	)
	const searchEverything = useSearchEverything(workspaceId)
	const narrowed = words.length > 0 || activeFilterCount > 0
	// Sections follow the loops' first free-form tag (`metadata.tags`: team,
	// business unit, ...), A to Z, untagged last. With no tags anywhere the list
	// stays one flat run with no headers.
	const loopGroups = useMemo(() => {
		if (rank) return [{ label: '', items: visibleLoops }]
		const byTag = new Map<string, LoopSummary[]>()
		for (const loop of visibleLoops) {
			const key = loop.tags[0] ?? ''
			byTag.set(key, [...(byTag.get(key) ?? []), loop])
		}
		return [...byTag.entries()]
			.sort(([a], [b]) => {
				if (!a || !b) return a ? -1 : b ? 1 : 0
				return a.localeCompare(b, uiLocale(), { sensitivity: 'base', numeric: true })
			})
			.map(([label, items]) => ({ label, items }))
	}, [visibleLoops, rank])
	const hasTaggedLoops = loopGroups.some((g) => g.label)

	return (
		<div>
			<PageHeader
				title={t('flow.index.title')}
				actions={
					<>
						<PageSearchInput
							value={query}
							onChange={setQuery}
							label={t('flow.index.search')}
							sections={searchSections}
						/>
						<DisplayPanel
							viewChoices={[
								{
									id: 'cards',
									label: t('flow.index.viewCards'),
									icon: <LayoutList size={15} aria-hidden="true" />,
								},
								{
									id: 'list',
									label: t('flow.index.viewList'),
									icon: <Rows3 size={15} aria-hidden="true" />,
								},
							]}
							viewChoice={view}
							onViewChoiceChange={(id) => chooseView(id === 'list' ? 'list' : 'cards')}
							filterSections={filterSections}
							activeFilterCount={activeFilterCount}
							filtersLabel={t('flow.index.filters')}
							resetFiltersLabel={t('flow.index.resetFilters')}
							resetLabel={t('flow.index.resetDisplay')}
							onResetFilters={() => {
								setTab('all')
								setAreaFilter(undefined)
							}}
							columns={orderColumns}
							sort={sort}
							order={order}
							onSortChange={(value) => writeSettings({ sort: value })}
							onOrderChange={(value) => writeSettings({ order: value })}
							onResetToDefault={() => {
								writeSettings(null)
								chooseView(null)
								setTab('all')
								setAreaFilter(undefined)
							}}
						/>
						{canWrite ? (
							<Button size="sm" variant="outline" className={NEW_FLOW_BUTTON_CLASS} asChild>
								<Link
									to="/$workspaceId/loops/new"
									params={{ workspaceId }}
									title={t('flow.index.newFlow')}
								>
									<Plus size={14} aria-hidden />
									<span className="max-md:sr-only">{t('flow.index.newFlow')}</span>
								</Link>
							</Button>
						) : (
							<ViewerTooltip>
								<Button size="sm" variant="outline" className={NEW_FLOW_BUTTON_CLASS} disabled>
									<Plus size={14} aria-hidden />
									<span className="max-md:sr-only">{t('flow.index.newFlow')}</span>
								</Button>
							</ViewerTooltip>
						)}
					</>
				}
			/>
			{hasLoops && !loopsLoading && (
				<p
					data-testid="flows-brief"
					className="mb-6 max-w-[64ch] text-base md:-mt-1.5 leading-[1.55] text-muted-foreground"
				>
					<strong className="font-bold text-foreground">{brief.lead}</strong>
				</p>
			)}
			{hasAreas && !loopsLoading && (
				// Same chips as the team row on Agents. Scrolls sideways on touch widths
				// rather than wrapping.
				<div className="mb-6 flex min-h-8 flex-nowrap items-center gap-2 overflow-x-auto md:flex-wrap md:overflow-visible">
					<FilterTabs
						variant="chip-outline"
						aria-label={t('flow.index.filterByTag')}
						className="shrink-0 md:shrink md:flex-wrap md:overflow-visible"
						tabs={areaTabs}
						value={areaFilter}
						onChange={(area) => setAreaFilter(area === areaFilter ? undefined : area)}
					/>
				</div>
			)}
			{hasLoops && !loopsLoading && (
				<ListCountLine
					noun={{ singular: t('flow.index.nounSingular'), plural: t('flow.index.nounPlural') }}
					shown={visibleLoops.length}
					total={sortedLoops.length}
					narrowed={narrowed}
					className="mb-4"
				/>
			)}
			{loopsLoading ? (
				<ListSkeleton />
			) : isLoopsError && !loops ? (
				// A failed fetch must not fall through to "No loops running here
				// yet" — that would claim the workspace is empty when it isn't.
				<QueryStateError
					title={t('flow.index.loadError')}
					error={loopsError ?? new Error(t('flow.index.wentWrong'))}
					onRetry={() => refetchLoops()}
				/>
			) : (
				<div className="space-y-10">
					<section className="flex flex-col">
						{hasLoops && visibleLoops.length === 0 ? (
							<ListEmptyState
								noun={{
									singular: t('flow.index.nounSingular'),
									plural: t('flow.index.nounPlural'),
								}}
								words={query}
								hasPills={activeFilterCount > 0}
								onClearFilters={() => {
									setTab('all')
									setAreaFilter(undefined)
								}}
								onSearchEverything={() => searchEverything(query.trim())}
							/>
						) : hasLoops ? (
							<>
								{loopGroups.map((group) => (
									<div key={group.label || 'untagged'} className="flex flex-col">
										{hasTaggedLoops && (
											<h2 className="px-1 pt-3.5 pb-3 text-[15px] font-semibold text-foreground">
												{group.label || noTeamLabel}
											</h2>
										)}
										{view === 'cards' ? (
											<div className="grid grid-cols-1 gap-3 pb-6.5 md:grid-cols-2">
												{group.items.map((loop) => {
													const failed = failedByLoopId.get(loop.id) ?? null
													return (
														<LoopCard
															key={loop.id}
															loop={loop}
															failed={failed}
															needsYou={loop.pill === 'waiting_on_you' || failed !== null}
															query={query}
														/>
													)
												})}
											</div>
										) : (
											group.items.map((loop) => (
												<LoopRow
													key={loop.id}
													loop={loop}
													actors={actors}
													busyAgentCount={
														loop.agentIds.filter((id) => workingAgentIds.has(id)).length
													}
													query={query}
													showNoCreditsPill={showNoCreditsPill}
													onNoCreditsClick={() =>
														navigate({
															to: '/$workspaceId/settings/billing',
															params: { workspaceId },
														})
													}
												/>
											))
										)}
									</div>
								))}
								{narrowed && (
									<SearchEverythingRow
										words={query}
										onClick={() => searchEverything(query.trim())}
									/>
								)}
							</>
						) : (
							<EmptyState
								icon={<RefreshCw size={22} aria-hidden="true" />}
								title={t('flow.index.emptyTitle')}
								description={t('flow.index.emptyDescription')}
								action={
									<div className="flex items-center gap-2">
										{canWrite ? (
											<Button size="sm" asChild>
												<Link to="/$workspaceId/loops/new" params={{ workspaceId }}>
													{t('flow.index.startFlow')}
												</Link>
											</Button>
										) : (
											<ViewerTooltip>
												<Button size="sm" disabled>
													{t('flow.index.startFlow')}
												</Button>
											</ViewerTooltip>
										)}
										<Button size="sm" variant="outline" asChild>
											<Link to="/$workspaceId/marketplace" params={{ workspaceId }}>
												{t('flow.index.browseMarketplace')}
											</Link>
										</Button>
									</div>
								}
							/>
						)}
					</section>

					<Collapsible asChild open={automationsOpen} onOpenChange={setAutomationsOpen}>
						<section>
							<header className="flex items-center gap-2.5 px-1">
								<h2 className="text-sm font-bold text-foreground">
									<CollapsibleTrigger className="group flex items-center gap-1.5 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
										<ChevronRight
											aria-hidden="true"
											className="size-3.5 text-muted-foreground transition-transform group-data-[state=open]:rotate-90"
										/>
										{t('flow.index.notTied')}
									</CollapsibleTrigger>
								</h2>
								<p className="text-[11px] text-muted-foreground">{t('flow.index.notTiedHint')}</p>
								<span aria-hidden="true" className="h-px flex-1 bg-border" />
							</header>
							<CollapsibleContent>
								{standaloneTriggers.length === 0 ? (
									<EmptyState
										title={t('flow.index.noAutomationsTitle')}
										description={t('flow.index.noAutomationsDescription')}
									/>
								) : (
									<div className="flex flex-col pt-3">
										{standaloneTriggers.map((trigger) => {
											const agent = actors?.find((a) => a.id === trigger.targetActorId)
											return (
												<TriggerRow
													key={trigger.id}
													trigger={trigger}
													workspaceId={workspaceId}
													agentId={agent?.id}
													agentType={agent?.type}
													agentName={agent?.name ?? t('flow.index.unknownAgent')}
													isToggling={updateTrigger.isPending}
													onToggleEnabled={(next) => {
														if (!canWrite) return
														updateTrigger.mutate({ id: trigger.id, data: { enabled: next } })
													}}
													v4Polish
												/>
											)
										})}
									</div>
								)}
							</CollapsibleContent>
						</section>
					</Collapsible>
				</div>
			)}
			<CreatePicker open={createPickerOpen} onOpenChange={setCreatePickerOpen} defaultType="loop" />
		</div>
	)
}
