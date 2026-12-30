import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
	ResponsivePopover,
	ResponsivePopoverContent,
	ResponsivePopoverTrigger,
} from '@/components/ui/responsive-popover'
import { Separator } from '@/components/ui/separator'
import { trackEvent } from '@/lib/analytics'
import type { ActorListItem } from '@/lib/api'
import { cn } from '@/lib/cn'
import { statusPhrase, typeKeyLabel } from '@/lib/items-filter-bar'
import type { VisibilityState } from '@tanstack/react-table'
import { ArrowDown, ArrowUp, Settings2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'

export interface ColumnInfo {
	id: string
	label: string
	canHide: boolean
}

interface DataTableControlsProps {
	// Column visibility
	columns?: ColumnInfo[]
	columnVisibility?: VisibilityState
	onColumnVisibilityChange?: (columnId: string, visible: boolean) => void
	// Filters
	statusFilter?: string
	onStatusFilterChange?: (value: string | undefined) => void
	statusesByType?: Record<string, string[]>
	driverFilter?: string
	onDriverFilterChange?: (value: string | undefined) => void
	actors?: ActorListItem[]
	typeFilter?: string
	onTypeFilterChange?: (value: string | undefined) => void
	typeCounts?: Record<string, number>
	// Sort
	sort?: string
	onSortChange?: (value: string) => void
	order?: 'asc' | 'desc'
	onOrderChange?: (value: 'asc' | 'desc') => void
	// Grouping
	groupBy?: string
	onGroupByChange?: (value: string | undefined) => void
	// Trigger appearance
	iconOnly?: boolean
	// Analytics — when set, control changes emit a tracked event tagged with this source
	analyticsSource?: string
}

export function DataTableControls({
	columns = [],
	columnVisibility,
	onColumnVisibilityChange,
	statusFilter,
	onStatusFilterChange,
	statusesByType = {},
	driverFilter,
	onDriverFilterChange,
	actors,
	typeFilter,
	onTypeFilterChange,
	typeCounts,
	sort,
	onSortChange,
	order,
	onOrderChange,
	groupBy,
	onGroupByChange,
	iconOnly = false,
	analyticsSource,
}: DataTableControlsProps) {
	const { t } = useTranslation('objects')
	const track = (control: string, value: string | undefined) => {
		if (!analyticsSource) return
		trackEvent('objects_control_changed', {
			source: analyticsSource,
			control,
			value: value ?? null,
		})
	}

	const hasActiveFilters = !!statusFilter || !!driverFilter || !!typeFilter
	const activeFilterCount = (statusFilter ? 1 : 0) + (driverFilter ? 1 : 0) + (typeFilter ? 1 : 0)
	const showTypeFilter = !!onTypeFilterChange && !!typeCounts && Object.keys(typeCounts).length > 0
	const showSort = !!sort && !!order && !!onSortChange && !!onOrderChange && columns.length > 0
	const showGroupBy = !!onGroupByChange && columns.length > 0
	const hideableColumns = columns.filter((col) => col.canHide)
	const showColumns = !!onColumnVisibilityChange && hideableColumns.length > 0

	return (
		<ResponsivePopover>
			<ResponsivePopoverTrigger asChild>
				{iconOnly ? (
					<Button
						variant="ghost"
						size="icon"
						className="h-8 w-8 relative"
						title={t('list.controls.title')}
						aria-label={t('list.controls.title')}
					>
						<Settings2 size={14} />
						{hasActiveFilters && (
							<span className="absolute -top-0.5 -right-0.5 rounded-full bg-primary text-primary-foreground text-[10px] leading-none px-1 py-0.5 min-w-[14px] text-center">
								{activeFilterCount}
							</span>
						)}
					</Button>
				) : (
					<Button variant="outline" size="sm" className="gap-1.5">
						<Settings2 size={14} />
						{t('list.controls.title')}
						{hasActiveFilters && (
							<span className="ml-1 rounded-full bg-primary text-primary-foreground text-xs px-1.5 py-0.5">
								{activeFilterCount}
							</span>
						)}
					</Button>
				)}
			</ResponsivePopoverTrigger>
			<ResponsivePopoverContent
				align="end"
				accessibleTitle={t('list.controls.title')}
				className="md:w-64 md:p-0"
			>
				<div className="max-h-[420px] overflow-y-auto text-left">
					{/* Filter by Type */}
					{showTypeFilter && (
						<>
							<div className="p-3">
								<p className="text-xs font-medium text-muted-foreground mb-2">
									{t('list.controls.filterType')}
								</p>
								<div className="space-y-1">
									{Object.entries(typeCounts).map(([type, count]) => (
										<div
											key={type}
											className="flex items-center gap-2 py-1 px-1 rounded hover:bg-muted/50 cursor-pointer text-sm capitalize"
										>
											<Checkbox
												checked={typeFilter === type}
												onCheckedChange={(checked) => {
													const next = checked ? type : undefined
													track('type_filter', next)
													onTypeFilterChange?.(next)
												}}
											/>
											<span className="flex-1">{typeKeyLabel(type)}</span>
											<span className="text-xs text-muted-foreground tabular-nums">{count}</span>
										</div>
									))}
								</div>
							</div>
							<Separator />
						</>
					)}

					{/* Filter by Status */}
					{Object.keys(statusesByType).length > 0 && onStatusFilterChange && (
						<>
							<div className="p-3">
								<p className="text-xs font-medium text-muted-foreground mb-2">
									{t('list.controls.filterStatus')}
								</p>
								<div className="space-y-1">
									{Object.entries(statusesByType).map(([type, statuses]) => {
										const showTypeHeader = Object.keys(statusesByType).length > 1
										return (
											<div key={type}>
												{showTypeHeader && (
													<p className="text-xs font-medium text-muted-foreground mt-2 mb-1 capitalize">
														{typeKeyLabel(type)}
													</p>
												)}
												{statuses.map((s) => (
													<div
														key={s}
														className="flex items-center gap-2 py-1 px-1 rounded hover:bg-muted/50 cursor-pointer text-sm"
													>
														<Checkbox
															checked={statusFilter === s}
															onCheckedChange={(checked) => {
																const next = checked ? s : undefined
																track('status_filter', next)
																onStatusFilterChange?.(next)
															}}
														/>
														{statusPhrase(s)}
													</div>
												))}
											</div>
										)
									})}
								</div>
							</div>
							<Separator />
						</>
					)}

					{/* Filter by Driver */}
					{actors && actors.length > 0 && onDriverFilterChange && (
						<>
							<div className="p-3">
								<p className="text-xs font-medium text-muted-foreground mb-2">
									{t('list.controls.filterDriver')}
								</p>
								<div className="space-y-1">
									{actors.map((a) => (
										<div
											key={a.id}
											className="flex items-center gap-2 py-1 px-1 rounded hover:bg-muted/50 cursor-pointer text-sm"
										>
											<Checkbox
												checked={driverFilter === a.id}
												onCheckedChange={(checked) => {
													const next = checked ? a.id : undefined
													track('driver_filter', next)
													onDriverFilterChange(next)
												}}
											/>
											{a.name}
										</div>
									))}
								</div>
							</div>
							<Separator />
						</>
					)}

					{/* Sort */}
					{showSort && (
						<>
							<div className="p-3">
								<div className="flex items-center justify-between mb-2">
									<p className="text-xs font-medium text-muted-foreground">
										{t('list.controls.sortBy')}
									</p>
									<button
										type="button"
										className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
										onClick={() => {
											const next = order === 'asc' ? 'desc' : 'asc'
											track('sort_order', next)
											onOrderChange?.(next)
										}}
									>
										{order === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />}
										{order === 'asc' ? t('list.controls.ascending') : t('list.controls.descending')}
									</button>
								</div>
								<div className="space-y-1">
									{columns.map((col) => (
										<button
											key={col.id}
											type="button"
											className={cn(
												'w-full text-left py-1 px-2 rounded text-sm transition-colors capitalize',
												sort === col.id
													? 'bg-muted text-foreground font-medium'
													: 'text-muted-foreground hover:text-foreground hover:bg-muted/50',
											)}
											onClick={() => {
												track('sort_by', col.id)
												onSortChange?.(col.id)
											}}
										>
											{col.label}
										</button>
									))}
								</div>
							</div>
							<Separator />
						</>
					)}

					{/* Group by */}
					{showGroupBy && (
						<>
							<div className="p-3">
								<p className="text-xs font-medium text-muted-foreground mb-2">
									{t('list.controls.groupBy')}
								</p>
								<div className="space-y-1">
									<button
										type="button"
										className={cn(
											'w-full text-left py-1 px-2 rounded text-sm transition-colors',
											!groupBy
												? 'bg-muted text-foreground font-medium'
												: 'text-muted-foreground hover:text-foreground hover:bg-muted/50',
										)}
										onClick={() => {
											track('group_by', undefined)
											onGroupByChange?.(undefined)
										}}
									>
										{t('list.controls.none')}
									</button>
									{columns.map((col) => (
										<button
											key={col.id}
											type="button"
											className={cn(
												'w-full text-left py-1 px-2 rounded text-sm transition-colors capitalize',
												groupBy === col.id
													? 'bg-muted text-foreground font-medium'
													: 'text-muted-foreground hover:text-foreground hover:bg-muted/50',
											)}
											onClick={() => {
												track('group_by', col.id)
												onGroupByChange?.(col.id)
											}}
										>
											{col.label}
										</button>
									))}
								</div>
							</div>
							<Separator />
						</>
					)}

					{/* Column visibility */}
					{showColumns && (
						<div className="p-3">
							<p className="text-xs font-medium text-muted-foreground mb-2">
								{t('list.controls.columns')}
							</p>
							<div className="space-y-1">
								{hideableColumns.map((col) => {
									const isVisible = columnVisibility?.[col.id] !== false
									return (
										<div
											key={col.id}
											className="flex items-center gap-2 py-1 px-1 rounded hover:bg-muted/50 cursor-pointer text-sm"
										>
											<Checkbox
												checked={isVisible}
												onCheckedChange={(value) => {
													const visible = !!value
													track('column_visibility', `${col.id}:${visible ? 'show' : 'hide'}`)
													onColumnVisibilityChange?.(col.id, visible)
												}}
											/>
											{col.label}
										</div>
									)
								})}
							</div>
						</div>
					)}
				</div>
			</ResponsivePopoverContent>
		</ResponsivePopover>
	)
}
