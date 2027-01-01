import { EmptyState } from '@/components/shared/empty-state'
import {
	ListEmptyState,
	ListSearchError,
	SearchEverythingRow,
} from '@/components/shared/list-search/list-search-parts'
import { ListSkeleton } from '@/components/shared/loading-skeleton'
import { QueryStateError } from '@/components/shared/query-state'
import { StatusBadge } from '@/components/shared/status-badge'
import { Button } from '@/components/ui/button'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { GROUP_PAGE_SIZE } from '@/hooks/use-objects'
import type { ActorListItem, NotificationResponse, ObjectResponse } from '@/lib/api'
import type { BetProgress, BetStatusResult } from '@/lib/bet-status'
import { cn } from '@/lib/cn'
import { NO_VALUE_GROUP, getObjectGroupLabel, getObjectGroupValue } from '@/lib/objects-grouping'
import { useNavigate } from '@tanstack/react-router'
import type { GroupingState, RowSelectionState, VisibilityState } from '@tanstack/react-table'
import type { OnChangeFn } from '@tanstack/react-table'
import { ChevronRight, Layers } from 'lucide-react'
import {
	forwardRef,
	useCallback,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { ListRow } from './list-row'

/** Rows shown per group before "Show N more" reveals the rest — the mockup's
 *  own per-group cap (script 6748 `CAP = 40`). */
const LIST_GROUP_ROW_CAP = 40

// Imperative handle the Objects route uses to read the first-visible row at
// navigate-away time and to restore the scroll position on a POP landing.
// Mirrors DataTableHandle: the route only ever calls these two methods, so the
// scroll-anchor + capture plumbing is unchanged by the view swap.
export interface ListViewHandle {
	getFirstVisibleRowId(): string | null
	scrollToRowId(rowId: string): void
}

interface ListViewProps {
	data: ObjectResponse[]
	workspaceId: string
	actors?: ActorListItem[]
	rowSelection: RowSelectionState
	onRowSelectionChange: OnChangeFn<RowSelectionState>
	columnVisibility: VisibilityState
	grouping?: GroupingState
	betStatuses?: Map<string, BetStatusResult>
	/** betId -> done-of-total; present only with the work-state-roll-up flag on. */
	betProgress?: Map<string, BetProgress>
	showBetStatusIndicator?: boolean
	/** With a work-state chip pressed: what to say when nothing matches once every row is loaded. */
	workStateEmpty?: { title: string; description?: string; onClear: () => void }
	/** Announce the list narrowing to screen readers (the work-state chips are on). */
	live?: boolean
	/** Pending asks keyed by the object they target, threaded from the Objects
	 *  route. The row renders its ask line + pill from the entry for its id. */
	asksByObjectId?: Map<string, NotificationResponse>
	/** Total pending needs_input notifications per object id (including the
	 *  entry in `asksByObjectId`). The row uses this to render the D3
	 *  overflow suffix `+ N more` on multi-ask rows. Absent = 1 per row that
	 *  has an ask. */
	pendingAskCountByObjectId?: Map<string, number>
	/** Exact group headers from the server, in display order. When given, `data`
	 *  holds only the rows loaded so far: each header shows its server total and
	 *  "Show more" asks for that group's next page instead of revealing rows
	 *  already in hand. `value` is the server's spelling (`''` = no value). */
	groupTotals?: ReadonlyArray<{ value: string; total: number }>
	onLoadMoreInGroup?: (serverValue: string) => void
	loadingGroups?: ReadonlySet<string>
	hasNextPage?: boolean
	isFetchingNextPage?: boolean
	isError?: boolean
	error?: Error | null
	fetchNextPage?: () => void
	isLoading?: boolean
	// Controlled group-expansion state (the same contract DataTable exposed).
	// Keyed by react-table's grouped-row id (`<columnId>:<groupValue>`) so the
	// map round-trips with blobs persisted by the DataTable era of this route.
	expanded: Record<string, boolean>
	onExpandedChange: (next: Record<string, boolean>) => void
	// Fires synchronously right before a row-open navigate (see DataTable).
	onCaptureViewState?: () => void
	/** Filter-derived empty-state sentence, e.g. "No bets waiting on you in
	 *  Define right now." Falls back to the unfiltered copy when absent. */
	emptyTitle?: string
	/** True while any filter pill is active — swaps the empty state's copy and
	 *  surfaces the `Clear all filters` action (mockup 1021–1022). */
	hasActiveFilters?: boolean
	onClearFilters?: () => void
	/** Resolves a type key to the workspace's singular display name. Passed in
	 *  rather than read from `useWorkspace()` here so the list stays renderable
	 *  outside a workspace provider; rows fall back to the raw key without it. */
	objectTypeLabel?: (type: string) => string
	/** The list's own search. Words are marked in the titles, and a narrowed list ends with the
	 *  hand-off row, an empty one says what was searched, a failed one offers Try again. */
	search?: {
		words: string
		onSearchEverything: () => void
		onRetry: () => void
	}
}

interface ListGroup {
	key: string
	value: string
	rows: ObjectResponse[]
	/** Server total — set only when the headers come from the server. */
	total?: number
	serverValue?: string
}

export const ListView = forwardRef<ListViewHandle, ListViewProps>(function ListView(
	{
		data,
		workspaceId,
		actors,
		rowSelection,
		onRowSelectionChange,
		columnVisibility,
		grouping,
		betStatuses,
		betProgress,
		showBetStatusIndicator,
		workStateEmpty,
		live,
		asksByObjectId,
		pendingAskCountByObjectId,
		groupTotals,
		onLoadMoreInGroup,
		loadingGroups,
		hasNextPage,
		isFetchingNextPage,
		isError,
		error,
		fetchNextPage,
		isLoading,
		expanded,
		onExpandedChange,
		onCaptureViewState,
		emptyTitle,
		hasActiveFilters,
		onClearFilters,
		objectTypeLabel,
		search,
	},
	ref,
) {
	const { t } = useTranslation('objects')
	const navigate = useNavigate()
	// One read for the whole list: on, a bet row's work state is a button that opens a popover.
	const workStatePopover = useFeatureFlag('work-state-roll-up')
	const scrollRef = useRef<HTMLDivElement>(null)
	const sentinelRef = useRef<HTMLDivElement>(null)
	const groupBy = grouping?.[0]

	// Rows the user is blocking float to the top of the pool (mockup fixture
	// 6655's `nyOf`). A stable partition, so within each half the API's own
	// sort order is untouched — and there is no synthetic "Waiting on you"
	// group, which the mockup doesn't have either.
	const rows = useMemo(() => {
		if (!asksByObjectId || asksByObjectId.size === 0) return data
		const waiting: ObjectResponse[] = []
		const rest: ObjectResponse[] = []
		for (const object of data) {
			if (asksByObjectId.get(object.id)?.status === 'pending') waiting.push(object)
			else rest.push(object)
		}
		return waiting.length === 0 ? data : [...waiting, ...rest]
	}, [data, asksByObjectId])

	// Groups preserve first-occurrence order across the API-sorted data, so the
	// visible order follows the sort/order the shared filter model emitted.
	const groups = useMemo<ListGroup[] | null>(() => {
		if (!groupBy) return null
		if (groupTotals) {
			const rowsByValue = new Map<string, ObjectResponse[]>()
			for (const object of rows) {
				const value = getObjectGroupValue(object, groupBy)
				const bucket = rowsByValue.get(value)
				if (bucket) bucket.push(object)
				else rowsByValue.set(value, [object])
			}
			return groupTotals.map((group) => {
				const value = group.value === '' ? NO_VALUE_GROUP : group.value
				return {
					key: `${groupBy}:${value}`,
					value,
					rows: rowsByValue.get(value) ?? [],
					total: group.total,
					serverValue: group.value,
				}
			})
		}
		const byValue = new Map<string, ListGroup>()
		const order: ListGroup[] = []
		for (const object of rows) {
			const value = getObjectGroupValue(object, groupBy)
			const existing = byValue.get(value)
			if (existing) existing.rows.push(object)
			else {
				const group: ListGroup = { key: `${groupBy}:${value}`, value, rows: [object] }
				byValue.set(value, group)
				order.push(group)
			}
		}
		return order
	}, [rows, groupBy, groupTotals])

	// Per-group "Show N more" reveals are view-local and intentionally not
	// persisted — they are transient scrolling affordances, not view state.
	const [revealedGroups, setRevealedGroups] = useState<ReadonlySet<string>>(new Set())
	const revealGroup = useCallback((key: string) => {
		setRevealedGroups((prev) => new Set(prev).add(key))
	}, [])

	const selectedIdSet = useMemo(() => new Set(Object.keys(rowSelection)), [rowSelection])
	// Shift-click range anchor, kept per group so a range in one group never
	// anchors a selection in another (mirrors the board's selectionAnchorByStatus).
	const selectionAnchorRef = useRef<Record<string, string>>({})

	const setSelected = useCallback(
		(id: string, selected: boolean) => {
			onRowSelectionChange?.((prev) => {
				const next = { ...prev }
				if (selected) next[id] = true
				else delete next[id]
				return next
			})
		},
		[onRowSelectionChange],
	)

	// Any plain row select also re-anchors its group's shift-click range —
	// without this a shift-click right after a plain click reads a stale anchor
	// and collapses to a single-row select (mirrors the board's selectSingleCard
	// anchor write).
	const handleRowSelect = useCallback(
		(object: ObjectResponse, selected: boolean) => {
			const groupId = groupBy ? getObjectGroupValue(object, groupBy) : null
			selectionAnchorRef.current = { ...selectionAnchorRef.current, [groupId ?? '']: object.id }
			setSelected(object.id, selected)
		},
		[groupBy, setSelected],
	)

	const extendSelectionRange = useCallback(
		(groupId: string | null, targetId: string) => {
			const anchorKey = groupId ?? ''
			const anchorId = selectionAnchorRef.current[anchorKey]
			const orderedIds = groupBy
				? rows.filter((o) => getObjectGroupValue(o, groupBy) === groupId).map((o) => o.id)
				: rows.map((o) => o.id)
			if (Object.keys(rowSelection).length === 0 || !anchorId || !selectedIdSet.has(anchorId)) {
				setSelected(targetId, true)
				selectionAnchorRef.current = { ...selectionAnchorRef.current, [anchorKey]: targetId }
				return
			}
			const anchorIndex = orderedIds.indexOf(anchorId)
			const targetIndex = orderedIds.indexOf(targetId)
			if (anchorIndex < 0 || targetIndex < 0) {
				setSelected(targetId, true)
				selectionAnchorRef.current = { ...selectionAnchorRef.current, [anchorKey]: targetId }
				return
			}
			const start = Math.min(anchorIndex, targetIndex)
			const end = Math.max(anchorIndex, targetIndex)
			const range = orderedIds.slice(start, end + 1)
			onRowSelectionChange?.((prev) => {
				const next = { ...prev }
				for (const id of range) next[id] = true
				return next
			})
		},
		[groupBy, rows, rowSelection, selectedIdSet, setSelected, onRowSelectionChange],
	)

	const handleOpen = useCallback(
		(objectId: string) => {
			// Snapshot view state before pushing the detail route — the POP
			// landing back to this list reads it (same contract as DataTable).
			onCaptureViewState?.()
			navigate({
				to: '/$workspaceId/objects/$objectId',
				params: { workspaceId, objectId },
			})
		},
		[navigate, workspaceId, onCaptureViewState],
	)

	const toggleGroup = useCallback(
		(group: ListGroup) => {
			const open = expanded[group.key] !== false
			onExpandedChange({ ...expanded, [group.key]: !open })
		},
		[expanded, onExpandedChange],
	)

	// Refs mirror current props so the imperative handle stays identity-stable
	// (no dep array) while reading fresh values inside its methods — same
	// pattern DataTable uses for its virtualizer + row model.
	const expandedRef = useRef(expanded)
	expandedRef.current = expanded
	const onExpandedChangeRef = useRef(onExpandedChange)
	onExpandedChangeRef.current = onExpandedChange
	const dataRef = useRef(data)
	dataRef.current = data
	const groupByRef = useRef(groupBy)
	groupByRef.current = groupBy

	useImperativeHandle(
		ref,
		() => ({
			getFirstVisibleRowId: () => {
				const scroller = scrollRef.current
				if (!scroller) return null
				const scrollerTop = scroller.getBoundingClientRect().top
				const rows = scroller.querySelectorAll<HTMLElement>('[data-obj-id]')
				for (const el of rows) {
					if (el.getBoundingClientRect().bottom > scrollerTop + 1) {
						return el.dataset.objId ?? null
					}
				}
				return null
			},
			scrollToRowId: (rowId: string) => {
				const scroller = scrollRef.current
				if (!scroller) return
				// A collapsed group keeps its rows out of the DOM — reopen the
				// group that owns the target so it exists before we scroll.
				const groupByValue = groupByRef.current
				if (groupByValue) {
					const target = dataRef.current.find((o) => o.id === rowId)
					if (target) {
						const groupKey = `${groupByValue}:${getObjectGroupValue(target, groupByValue)}`
						if (expandedRef.current[groupKey] === false) {
							onExpandedChangeRef.current?.({
								...expandedRef.current,
								[groupKey]: true,
							})
						}
					}
				}
				requestAnimationFrame(() => {
					const nodes = scroller.querySelectorAll<HTMLElement>('[data-obj-id]')
					for (const el of nodes) {
						if (el.dataset.objId === rowId) {
							el.scrollIntoView({ block: 'start' })
							break
						}
					}
				})
			},
		}),
		[],
	)

	// Infinite scroll sentinel — mirror of DataTable's: gated on hasNextPage /
	// isFetchingNextPage / isError so a failure doesn't retry-loop. `isEmpty` is
	// a dep because the empty branch renders its own sentinel node: without it
	// the observer would keep watching the unmounted one and stall paging.
	const isEmpty = groupTotals ? groupTotals.length === 0 : data.length === 0
	// biome-ignore lint/correctness/useExhaustiveDependencies: `isEmpty` re-arms the observer when the empty branch swaps in its own sentinel node
	useEffect(() => {
		if (!sentinelRef.current || !hasNextPage || isFetchingNextPage || isError) return
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries[0]?.isIntersecting) fetchNextPage?.()
			},
			{ root: scrollRef.current, rootMargin: '200px' },
		)
		observer.observe(sentinelRef.current)
		return () => observer.disconnect()
	}, [hasNextPage, isFetchingNextPage, isError, fetchNextPage, isEmpty])

	const renderRows = (rows: ObjectResponse[]) =>
		rows.map((object) => (
			<ListRow
				key={object.id}
				object={object}
				workspaceId={workspaceId}
				actors={actors}
				isSelected={selectedIdSet.has(object.id)}
				onSelect={(selected) => handleRowSelect(object, selected)}
				onOpen={handleOpen}
				onShiftClick={(id) =>
					extendSelectionRange(groupBy ? getObjectGroupValue(object, groupBy) : null, id)
				}
				betStatus={betStatuses?.get(object.id)}
				betProgress={object.type === 'bet' ? betProgress?.get(object.id) : undefined}
				showBetStatusIndicator={showBetStatusIndicator}
				workStatePopover={workStatePopover}
				ask={asksByObjectId?.get(object.id)}
				pendingAskCount={pendingAskCountByObjectId?.get(object.id)}
				columnVisibility={columnVisibility}
				anySelected={selectedIdSet.size > 0}
				typeLabel={objectTypeLabel?.(object.type)}
				query={search?.words}
			/>
		))

	if (isLoading) {
		return <ListSkeleton />
	}

	if (isError && isEmpty && search) {
		return <ListSearchError onRetry={search.onRetry} />
	}

	if (isError && isEmpty) {
		return (
			<QueryStateError
				title={t('list.view.loadFailed')}
				error={error instanceof Error ? error : new Error(t('list.view.unknownError'))}
			/>
		)
	}

	if (isEmpty) {
		// A work-state chip narrows the rows already loaded, so "nothing matches" is only true once every
		// page is in. Until then keep the sentinel mounted and show the loading rows, never good news.
		if (workStateEmpty && (hasNextPage || isFetchingNextPage)) {
			return (
				<div
					ref={scrollRef}
					aria-live={live ? 'polite' : undefined}
					className={cn('min-h-0 flex-1 overflow-auto', 'touch-pan-y')}
				>
					<ListSkeleton rows={4} />
					<div ref={sentinelRef} className="h-1" />
				</div>
			)
		}
		if (workStateEmpty) {
			return (
				<div
					ref={scrollRef}
					aria-live={live ? 'polite' : undefined}
					className={cn('min-h-0 flex-1 overflow-auto', 'touch-pan-y')}
				>
					<EmptyState
						icon={<Layers size={24} aria-hidden="true" />}
						title={workStateEmpty.title}
						description={workStateEmpty.description}
						action={
							<Button variant="outline" size="sm" onClick={workStateEmpty.onClear}>
								{t('list.view.clearFilters')}
							</Button>
						}
					/>
					<div ref={sentinelRef} className="h-1" />
				</div>
			)
		}
		// The sentinel stays mounted even with nothing to show. Client-side
		// narrowing (the Attention axis) can empty the loaded pages while
		// matches remain unloaded — dropping the sentinel here would stop the
		// infinite query dead and report "none" over a partial fetch.
		return (
			<div ref={scrollRef} className={cn('min-h-0 flex-1 overflow-auto', 'touch-pan-y')}>
				{hasActiveFilters && search ? (
					<ListEmptyState
						noun={{ singular: t('list.view.itemOne'), plural: t('list.view.itemOther') }}
						words={search.words}
						hasPills
						onClearFilters={() => onClearFilters?.()}
						onSearchEverything={search.onSearchEverything}
					/>
				) : hasActiveFilters ? (
					<EmptyState
						icon={<Layers size={24} aria-hidden="true" />}
						title={emptyTitle ?? t('list.view.noMatch')}
						action={
							onClearFilters ? (
								<Button variant="outline" size="sm" onClick={onClearFilters}>
									{t('list.view.clearFilters')}
								</Button>
							) : undefined
						}
					/>
				) : (
					<EmptyState
						icon={<Layers size={24} aria-hidden="true" />}
						title={emptyTitle ?? t('list.view.noItems')}
						description={t('list.view.askAgentToCreate')}
					/>
				)}
				<div ref={sentinelRef} className="h-1" />
				{isFetchingNextPage && (
					<div className="py-2">
						<ListSkeleton rows={2} />
					</div>
				)}
			</div>
		)
	}

	return (
		<div
			ref={scrollRef}
			aria-live={live ? 'polite' : undefined}
			className={cn('min-h-0 flex-1 overflow-auto', 'touch-pan-y')}
		>
			<ul className="m-0 list-none p-0" aria-label={t('list.view.items')}>
				{groups === null
					? renderRows(rows)
					: groups.map((group) => {
							// Groups render open (mockup 995 `g.open` defaults true) — the
							// expanded map only ever records an explicit collapse.
							const open = expanded[group.key] !== false
							// Server-headed groups show every row in hand and page for more;
							// client-headed ones cap and reveal what is already loaded.
							const serverPaged = group.total !== undefined
							const capped =
								serverPaged || revealedGroups.has(group.key)
									? group.rows
									: group.rows.slice(0, LIST_GROUP_ROW_CAP)
							const hiddenCount = serverPaged
								? (group.total ?? 0) - group.rows.length
								: group.rows.length - LIST_GROUP_ROW_CAP
							const loadingMore = loadingGroups?.has(group.serverValue ?? group.value) ?? false
							return (
								<li key={group.key}>
									{/* Sticky so the group a row belongs to stays readable while
									    its rows scroll past (mockup 995). */}
									<div className="sticky top-0 z-[2] flex w-full items-center gap-2 bg-background px-2 pt-3.5 pb-1.5">
										<button
											type="button"
											onClick={() => toggleGroup(group)}
											aria-expanded={open}
											className="flex items-center gap-2 text-left text-[15px] font-semibold transition-opacity hover:opacity-75"
										>
											<ChevronRight
												size={13}
												aria-hidden="true"
												className={cn(
													'shrink-0 text-muted-foreground transition-transform',
													open && 'rotate-90',
												)}
											/>
											{/* The v3 group header: the status ring when grouped by status,
											    the label in the page's ink and the count in the muted colour,
											    plain sentence case — no rule. */}
											{groupBy === 'status' && group.value !== NO_VALUE_GROUP && (
												<StatusBadge status={group.value} variant="ring" />
											)}
											<span className="inline-block text-foreground first-letter:uppercase">
												{getObjectGroupLabel(groupBy, group.value, actors)}
											</span>
											<span className="font-medium tabular-nums text-muted-foreground">
												{group.total ?? group.rows.length}
											</span>
										</button>
									</div>
									{open && (
										<>
											{renderRows(capped)}
											{/* Rows still on their way: hold the space the group's total
											    already promises, so nothing shifts when they land. */}
											{serverPaged &&
												hiddenCount > 0 &&
												(group.rows.length === 0 || loadingMore) && (
													<div className="py-1">
														<ListSkeleton rows={Math.min(hiddenCount, 3)} />
													</div>
												)}
											{hiddenCount > 0 &&
												!(serverPaged
													? group.rows.length === 0 || loadingMore
													: revealedGroups.has(group.key)) && (
													<button
														type="button"
														onClick={() =>
															serverPaged
																? onLoadMoreInGroup?.(group.serverValue ?? '')
																: revealGroup(group.key)
														}
														className="ml-8 flex w-fit items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
													>
														{t('list.view.showMore', {
															count: serverPaged
																? Math.min(hiddenCount, GROUP_PAGE_SIZE)
																: hiddenCount,
														})}
														<ChevronRight size={12} aria-hidden="true" className="rotate-90" />
													</button>
												)}
										</>
									)}
								</li>
							)
						})}
			</ul>
			<div ref={sentinelRef} className="h-1" />
			{isFetchingNextPage && (
				<div className="py-2">
					<ListSkeleton rows={2} />
				</div>
			)}
			{search && hasActiveFilters && !hasNextPage ? (
				<SearchEverythingRow words={search.words} onClick={search.onSearchEverything} />
			) : null}
		</div>
	)
})
