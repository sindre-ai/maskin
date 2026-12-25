import { Button } from '@/components/ui/button'
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/cn'
import { type FilterOperator, operatorLabel } from '@/lib/items-filter-bar'
import { Plus, SlidersHorizontal, X } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FilterMenu, type FilterMenuField } from './filter-menu'

const SEGMENT_CLS =
	'inline-flex h-8 shrink-0 items-center whitespace-nowrap px-2.5 transition-colors hover:bg-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

/** What the menus around a pill share: every field, the pins, the page's hooks. */
export interface FilterMenuShared {
	fields: FilterMenuField[]
	pinnedTokens: ReadonlySet<string>
	onTogglePin?: (token: string) => void
	onFieldView?: (fieldId: string | null) => void
	onApplied?: (fieldId: string, surface: 'filter_menu' | 'pill') => void
	footerHint?: string
	companyGroupLabel?: string
}

export interface FilterPillModel {
	/** The field this pill narrows by. */
	field: FilterMenuField
	operator: FilterOperator
	/** Reads "Manufacturing industrial" or "Manufacturing industrial +1". */
	valueLabel: string
	/** Marks a pill whose field belongs to one type while the All tab is open ("Companies"). */
	tag?: string
	/** Only fields the backend can negate offer "is not". */
	supportsNegate: boolean
	onOperatorChange?: (operator: FilterOperator) => void
	onRemove: () => void
}

/**
 * One active filter as a sentence you can edit in place: field, operator, value, remove.
 * Each segment is its own control, so changing "is any of" to "is not" or ticking one more
 * value never means reopening a panel and finding the field again.
 */
export function FilterPill({ pill, shared }: { pill: FilterPillModel; shared: FilterMenuShared }) {
	const { t } = useTranslation('objects')
	const [fieldOpen, setFieldOpen] = useState(false)
	const [valueOpen, setValueOpen] = useState(false)
	const { field } = pill
	const menu = {
		fields: shared.fields,
		pinnedTokens: shared.pinnedTokens,
		onTogglePin: shared.onTogglePin,
		onFieldView: shared.onFieldView,
		onApplied: (id: string) => shared.onApplied?.(id, 'pill'),
		footerHint: shared.footerHint,
		companyGroupLabel: shared.companyGroupLabel,
		align: 'start' as const,
	}
	return (
		<span
			// biome-ignore lint/a11y/useSemanticElements: a pill of separate controls, not a form fieldset
			role="group"
			aria-label={t('list.pill.filter', { field: field.label })}
			className="inline-flex h-8 shrink-0 items-stretch overflow-hidden rounded-full bg-muted text-xs font-medium text-foreground"
		>
			<FilterMenu
				{...menu}
				open={fieldOpen}
				onOpenChange={setFieldOpen}
				replaces={field}
				trigger={
					<button
						type="button"
						aria-label={t('list.pill.changeField', { field: field.label })}
						className={cn(SEGMENT_CLS, 'pl-3 text-muted-foreground hover:text-foreground')}
					>
						{field.label}
					</button>
				}
			/>
			{pill.supportsNegate && pill.onOperatorChange ? (
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<button
							type="button"
							aria-label={t('list.pill.operator', {
								field: field.label,
								operator: operatorLabel(pill.operator),
							})}
							className={cn(SEGMENT_CLS, 'text-muted-foreground hover:text-foreground')}
						>
							{operatorLabel(pill.operator)}
						</button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="start">
						<DropdownMenuRadioGroup
							value={pill.operator}
							onValueChange={(next) => pill.onOperatorChange?.(next as FilterOperator)}
						>
							<DropdownMenuRadioItem value="is">{operatorLabel('is')}</DropdownMenuRadioItem>
							<DropdownMenuRadioItem value="is_any_of">
								{operatorLabel('is_any_of')}
							</DropdownMenuRadioItem>
							<DropdownMenuRadioItem value="is_not">
								{operatorLabel('is_not')}
							</DropdownMenuRadioItem>
						</DropdownMenuRadioGroup>
					</DropdownMenuContent>
				</DropdownMenu>
			) : (
				<span className="inline-flex h-8 shrink-0 items-center px-2.5 text-muted-foreground">
					{operatorLabel(pill.operator)}
				</span>
			)}
			<FilterMenu
				{...menu}
				open={valueOpen}
				onOpenChange={setValueOpen}
				initialFieldId={field.id}
				lockToField
				trigger={
					<button
						type="button"
						aria-label={t('list.pill.value', { field: field.label, value: pill.valueLabel })}
						className={cn(SEGMENT_CLS, 'max-w-56')}
					>
						<span className="truncate">{pill.valueLabel}</span>
					</button>
				}
			/>
			{pill.tag && (
				<span className="inline-flex h-8 shrink-0 items-center px-2 text-[11px] font-semibold text-muted-foreground">
					{pill.tag}
				</span>
			)}
			<button
				type="button"
				aria-label={t('list.pill.remove', { field: field.label })}
				title={t('list.pill.remove', { field: field.label })}
				onClick={pill.onRemove}
				className={cn(SEGMENT_CLS, 'px-2 text-muted-foreground hover:text-foreground')}
			>
				<X size={12} aria-hidden="true" />
			</button>
		</span>
	)
}

/** The Filter control of the page header: icon and count badge on a phone, the word on desktop. */
export function FilterButton({
	shared,
	open,
	onOpenChange,
	activeCount,
}: {
	shared: FilterMenuShared
	open: boolean
	onOpenChange: (open: boolean) => void
	activeCount: number
}) {
	const { t } = useTranslation('objects')
	return (
		<FilterMenu
			fields={shared.fields}
			pinnedTokens={shared.pinnedTokens}
			onTogglePin={shared.onTogglePin}
			onFieldView={shared.onFieldView}
			onApplied={(id) => shared.onApplied?.(id, 'filter_menu')}
			footerHint={shared.footerHint}
			companyGroupLabel={shared.companyGroupLabel}
			open={open}
			onOpenChange={onOpenChange}
			trigger={
				<Button
					variant="ghost"
					className="relative h-8 shrink-0 gap-1.5 rounded-full border border-border bg-background px-2.5 text-[13px] font-medium text-foreground hover:bg-accent max-md:w-8 max-md:px-0"
					title={t('list.pill.filterShortcut')}
					aria-label={t('list.pill.filterButton')}
					aria-keyshortcuts="F"
				>
					<SlidersHorizontal size={14} aria-hidden="true" />
					<span className="max-md:hidden">{t('list.pill.filterButton')}</span>
					{activeCount > 0 && (
						<span className="min-w-3.5 rounded-full bg-primary px-1 py-0.5 text-center text-[10px] leading-none text-primary-foreground max-md:absolute max-md:-right-0.5 max-md:-top-0.5">
							{activeCount}
						</span>
					)}
				</Button>
			}
		/>
	)
}

/** "+ Filter" at the end of the pill row: the same menu, opened on the fields. */
export function AddFilterButton({ shared }: { shared: FilterMenuShared }) {
	const { t } = useTranslation('objects')
	const [open, setOpen] = useState(false)
	return (
		<FilterMenu
			fields={shared.fields}
			pinnedTokens={shared.pinnedTokens}
			onTogglePin={shared.onTogglePin}
			onFieldView={shared.onFieldView}
			onApplied={(id) => shared.onApplied?.(id, 'filter_menu')}
			footerHint={shared.footerHint}
			companyGroupLabel={shared.companyGroupLabel}
			open={open}
			onOpenChange={setOpen}
			align="start"
			trigger={
				<Button
					variant="ghost"
					size="sm"
					className="h-8 shrink-0 gap-1 rounded-full px-2.5 text-xs font-medium text-muted-foreground hover:text-foreground"
				>
					<Plus size={12} aria-hidden="true" />
					{t('list.pill.filterButton')}
				</Button>
			}
		/>
	)
}
