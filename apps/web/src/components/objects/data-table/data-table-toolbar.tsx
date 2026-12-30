import type { FieldDefinition } from '@/components/objects/field-value-input'
import { FilterChip } from '@/components/shared/filter-chip'
import { Button } from '@/components/ui/button'
import type { ActorListItem } from '@/lib/api'
import { cn } from '@/lib/cn'
import type { VisibilityState } from '@tanstack/react-table'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { ColumnInfo } from './data-table-controls'
import type { DisplayFilterSectionModel } from './display-filter-section'
import { DisplayPanel, type DisplayPanelView } from './display-panel'
import {
	AddFilterButton,
	type FilterMenuShared,
	FilterPill,
	type FilterPillModel,
} from './filter-pill'

/** A filter the user pinned out of the Display panel — a one-click toggle in
 *  the control row (mockup 659–662). */
export interface ToolbarQuickChip {
	id: string
	label: string
	active: boolean
	onToggle: () => void
}

/** One removable filter pill in the control row (mockup 914–918). */
export interface ToolbarFilterPill {
	id: string
	label: string
	value: string
	onRemove: () => void
}

/** The Filter button's pill row, under the tab row. Set only while the Items filter bar is on. */
export interface ToolbarFilterBar {
	shared: FilterMenuShared
	/** Editable pills for field filters (Status, Driver, Updated, custom fields). */
	fieldPills: FilterPillModel[]
}

export interface DataTableToolbarProps {
	// Replaces the one-segment pills in the tab row with a pill row of its own.
	filterBar?: ToolbarFilterBar
	// Rendered first in the row — the type chips, so the type tabs and the pinned
	// quick filters (Starred, New last 7 days) read as one chip row (mockup 2290).
	leading?: ReactNode
	// The Display control lives in the page's title row instead of at the end of
	// this row; the caller renders <DisplayPanel> there with the same props.
	hideDisplay?: boolean
	// Column visibility
	columns: ColumnInfo[]
	columnVisibility: VisibilityState
	onColumnVisibilityChange: (columnId: string, visible: boolean) => void
	// Filters the user pinned out of the Display panel, in pin order.
	quickChips?: ToolbarQuickChip[]
	// Removable pills for every active filter, plus the Clear all escape hatch.
	filterPills?: ToolbarFilterPill[]
	onClearAllFilters?: () => void
	// Collapsible FILTERS sections rendered inside the Display panel. Built by
	// the caller so the same models drive both the panel rows and `quickChips`.
	filterSections?: DisplayFilterSectionModel[]
	pinnedFilters?: string[]
	onTogglePinnedFilter?: (token: string) => void
	// Display panel props
	statusFilter?: string
	onStatusFilterChange: (value: string | undefined) => void
	statusesByType: Record<string, string[]>
	driverFilter?: string
	onDriverFilterChange: (value: string | undefined) => void
	actors?: ActorListItem[]
	fieldDefinitions?: FieldDefinition[]
	metadataFilters?: Record<string, string>
	onMetadataFilterChange?: (field: string, value: string | undefined) => void
	onResetFilters?: () => void
	sort: string
	onSortChange: (value: string) => void
	order: 'asc' | 'desc'
	onOrderChange: (value: 'asc' | 'desc') => void
	groupBy?: string
	onGroupByChange: (value: string | undefined) => void
	// Show — per-view visibility flags. Only surfaced when the caller opts in.
	includeArchived?: boolean
	onIncludeArchivedChange?: (value: boolean) => void
	archivedCount?: number
	// Reset every display axis to defaults. Only surfaced when the caller opts in.
	onResetToDefault?: () => void
	// View switcher
	view?: DisplayPanelView
	onViewChange?: (view: DisplayPanelView) => void
	boardSupported?: boolean
}

export function DataTableToolbar({
	filterBar,
	leading,
	hideDisplay,
	columns,
	columnVisibility,
	onColumnVisibilityChange,
	quickChips = [],
	filterPills = [],
	onClearAllFilters,
	filterSections,
	pinnedFilters,
	onTogglePinnedFilter,
	statusFilter,
	onStatusFilterChange,
	statusesByType,
	driverFilter,
	onDriverFilterChange,
	actors,
	fieldDefinitions,
	metadataFilters,
	onMetadataFilterChange,
	onResetFilters,
	sort,
	onSortChange,
	order,
	onOrderChange,
	groupBy,
	onGroupByChange,
	includeArchived,
	onIncludeArchivedChange,
	archivedCount,
	onResetToDefault,
	view,
	onViewChange,
	boardSupported,
}: DataTableToolbarProps) {
	const { t } = useTranslation('objects')
	// "Clear all" only earns its place once more than one pill is active —
	// with a single pill its own × already does the job (mockup 920).
	const showClearAll = !!onClearAllFilters && filterPills.length > 1
	const pillCount = filterPills.length + (filterBar?.fieldPills.length ?? 0)

	const tabRow = (
		// One control row: pinned chips, then a pill per active filter, then the
		// Display panel pushed to the right edge (mockup 658–673). Wraps rather
		// than scrolls — a chip that scrolled out of view would read as absent,
		// and "absent filter" is the one thing this row exists to disprove.
		<div className="flex min-h-8 flex-none flex-nowrap items-center gap-2 overflow-x-auto md:flex-wrap md:overflow-visible pb-3">
			{leading}
			{quickChips.map((chip) => (
				<button
					key={chip.id}
					type="button"
					aria-pressed={chip.active}
					onClick={chip.onToggle}
					className={cn(
						'inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3.5',
						'text-[13px] font-semibold transition-colors',
						chip.active
							? 'border-primary bg-primary text-primary-foreground'
							: 'border-border text-muted-foreground hover:border-border-hover hover:text-foreground',
					)}
				>
					{chip.label}
				</button>
			))}

			{!filterBar &&
				filterPills.map((pill) => (
					<FilterChip
						key={pill.id}
						label={pill.label}
						value={pill.value}
						onRemove={pill.onRemove}
						className="shrink-0"
					/>
				))}

			{!filterBar && showClearAll && (
				<Button
					variant="ghost"
					size="sm"
					title={t('list.toolbar.clearAllFilters')}
					className="h-[26px] shrink-0 px-1 text-[11.5px] font-semibold text-muted-foreground hover:text-foreground"
					onClick={onClearAllFilters}
				>
					{t('list.toolbar.clearAll')}
				</Button>
			)}

			{!hideDisplay && <span className="ml-auto" />}

			{!hideDisplay && (
				<DisplayPanel
					view={view}
					onViewChange={onViewChange}
					boardSupported={boardSupported}
					columns={columns}
					columnVisibility={columnVisibility}
					onColumnVisibilityChange={onColumnVisibilityChange}
					statusFilter={statusFilter}
					onStatusFilterChange={onStatusFilterChange}
					statusesByType={statusesByType}
					driverFilter={driverFilter}
					onDriverFilterChange={onDriverFilterChange}
					actors={actors}
					fieldDefinitions={fieldDefinitions}
					metadataFilters={metadataFilters}
					onMetadataFilterChange={onMetadataFilterChange}
					onResetFilters={onResetFilters}
					sort={sort}
					onSortChange={onSortChange}
					order={order}
					onOrderChange={onOrderChange}
					groupBy={groupBy}
					onGroupByChange={onGroupByChange}
					includeArchived={includeArchived}
					onIncludeArchivedChange={onIncludeArchivedChange}
					archivedCount={archivedCount}
					onResetToDefault={onResetToDefault}
					filterSections={filterSections}
					pinnedFilters={pinnedFilters}
					onTogglePinnedFilter={onTogglePinnedFilter}
				/>
			)}
		</div>
	)

	if (!filterBar) return tabRow
	return (
		<>
			{tabRow}
			{pillCount > 0 && (
				<div className="flex min-h-8 flex-none flex-nowrap items-center gap-2 overflow-x-auto pb-3">
					{filterBar.fieldPills.map((pill) => (
						<FilterPill key={pill.field.id} pill={pill} shared={filterBar.shared} />
					))}
					{filterPills.map((pill) => (
						<FilterChip
							key={pill.id}
							label={pill.label}
							value={pill.value}
							onRemove={pill.onRemove}
							className="shrink-0"
						/>
					))}
					<AddFilterButton shared={filterBar.shared} />
					{onClearAllFilters && (
						<Button
							variant="ghost"
							size="sm"
							title={t('list.toolbar.clearAllFilters')}
							className="h-8 shrink-0 px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
							onClick={onClearAllFilters}
						>
							{t('list.toolbar.clearAll')}
						</Button>
					)}
				</div>
			)}
		</>
	)
}
