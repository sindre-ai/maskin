import { type FieldDefinition, FieldValueInput } from '@/components/objects/field-value-input'
import { Button } from '@/components/ui/button'
import {
	ResponsivePopover,
	ResponsivePopoverContent,
	ResponsivePopoverTrigger,
} from '@/components/ui/responsive-popover'
import { Skeleton } from '@/components/ui/skeleton'
import { useIsMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/cn'
import { compareLabels } from '@/lib/items-filter-bar'
import { Check, ChevronLeft, ChevronRight } from 'lucide-react'
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { type DisplayFilterOption, pinToken } from './display-filter-section'

/** One field the Filter menu can narrow by: an Item field (Status, Driver, Updated) or a
 *  custom field of the open type. The route builds these from the same models that drive
 *  the pinned chips, so a pin can never disagree with the menu row it came from. */
export interface FilterMenuField {
	/** Stable id and pin-token prefix (`status`, `metadata.business_type`). */
	id: string
	label: string
	group: 'item' | 'company'
	kind: 'options' | 'input'
	/** The current value as one phrase, shown beside a field that is in use. Empty when unused. */
	summary: string
	options: DisplayFilterOption[]
	/** Round check instead of a box: the field takes one value (Updated). */
	singleChoice?: boolean
	pinnable?: boolean
	/** Counts are still on their way: values show at once, counts pulse. */
	countsLoading?: boolean
	/** Counts could not be loaded. Other filters still work. */
	loadError?: boolean
	onRetry?: () => void
	/** For `kind: 'input'` (text, number, date). */
	fieldDef?: FieldDefinition
	inputValue?: string
	onInputChange?: (value: string | undefined) => void
	active: boolean
	onClear: () => void
}

interface FilterMenuProps {
	fields: FilterMenuField[]
	pinnedTokens: ReadonlySet<string>
	onTogglePin?: (token: string) => void
	open: boolean
	onOpenChange: (open: boolean) => void
	/** The control that opens the menu. Rendered as the popover trigger. */
	trigger: ReactNode
	/** Open straight on this field's values (a pill's value segment). */
	initialFieldId?: string
	/** The menu holds one field only: Esc closes instead of stepping back. */
	lockToField?: boolean
	/** A pill's field segment: picking another field removes this one first. */
	replaces?: FilterMenuField
	/** Which field's values are on screen, so the page can ask for counts. */
	onFieldView?: (fieldId: string | null) => void
	/** The menu closed after a field's values were changed. */
	onApplied?: (fieldId: string) => void
	/** Footer line on the All tab. */
	footerHint?: string
	companyGroupLabel?: string
	align?: 'start' | 'center' | 'end'
}

const ROW_CLS =
	'flex h-11 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[13px] font-medium text-foreground transition-colors md:h-9'
const VALUE_SEARCH_THRESHOLD = 6

/**
 * Command-style filter menu: a search box over a list. It opens on the fields (Item fields,
 * then the type's own fields); picking one drills into its values in the same menu. Built as
 * one component because the Filter button, a pill's field segment and a pill's value segment
 * are the same menu opened at different places.
 */
export function FilterMenu({
	fields,
	pinnedTokens,
	onTogglePin,
	open,
	onOpenChange,
	trigger,
	initialFieldId,
	lockToField,
	replaces,
	onFieldView,
	onApplied,
	footerHint,
	companyGroupLabel,
	align = 'end',
}: FilterMenuProps) {
	const { t } = useTranslation('objects')
	const isMobile = useIsMobile()
	const listId = useId()
	const inputRef = useRef<HTMLInputElement>(null)
	const [fieldId, setFieldId] = useState<string | null>(initialFieldId ?? null)
	const [search, setSearch] = useState('')
	const [highlight, setHighlight] = useState(0)
	const dirtyRef = useRef<string | null>(null)
	const wasOpenRef = useRef(false)
	const onAppliedRef = useRef(onApplied)
	onAppliedRef.current = onApplied
	const onFieldViewRef = useRef(onFieldView)
	onFieldViewRef.current = onFieldView

	// Every open starts from the same place; closing reports what changed.
	useEffect(() => {
		if (open && !wasOpenRef.current) {
			setFieldId(initialFieldId ?? null)
			setSearch('')
			setHighlight(0)
			dirtyRef.current = null
		}
		if (!open && wasOpenRef.current) {
			onFieldViewRef.current?.(null)
			if (dirtyRef.current) onAppliedRef.current?.(dirtyRef.current)
			dirtyRef.current = null
		}
		wasOpenRef.current = open
	}, [open, initialFieldId])

	useEffect(() => {
		if (open) onFieldViewRef.current?.(fieldId)
	}, [open, fieldId])

	const field = fieldId ? fields.find((f) => f.id === fieldId) : undefined
	const needle = search.trim().toLowerCase()

	const visibleFields = fields.filter((f) => !needle || f.label.toLowerCase().includes(needle))
	const visibleOptions = field
		? [...field.options]
				.sort((a, b) => compareLabels(a.label, b.label))
				.filter((o) => !needle || o.label.toLowerCase().includes(needle))
		: []
	const rowCount = field ? visibleOptions.length : visibleFields.length
	const showValueSearch = !!field && field.options.length > VALUE_SEARCH_THRESHOLD

	function goTo(next: string | null) {
		setFieldId(next)
		setSearch('')
		setHighlight(0)
		inputRef.current?.focus()
	}

	function pickField(next: FilterMenuField) {
		if (replaces && replaces.id !== next.id) replaces.onClear()
		goTo(next.id)
	}

	function toggleOption(current: FilterMenuField, option: DisplayFilterOption) {
		dirtyRef.current = current.id
		option.onToggle()
	}

	function clearField(current: FilterMenuField) {
		dirtyRef.current = current.id
		current.onClear()
	}

	function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault()
			if (rowCount === 0) return
			const step = event.key === 'ArrowDown' ? 1 : -1
			setHighlight((current) => (current + step + rowCount) % rowCount)
			return
		}
		if (event.key === 'Enter') {
			event.preventDefault()
			if (field) {
				const option = visibleOptions[highlight]
				if (option) toggleOption(field, option)
			} else {
				const next = visibleFields[highlight]
				if (next) pickField(next)
			}
			return
		}
		if (event.key === 'Backspace' && search === '' && field && !lockToField) {
			event.preventDefault()
			goTo(null)
		}
	}

	const optionDomId = (index: number) => `${listId}-opt-${index}`
	const activeDescendant = rowCount > 0 ? optionDomId(Math.min(highlight, rowCount - 1)) : undefined

	const itemFields = visibleFields.filter((f) => f.group === 'item')
	const companyFields = visibleFields.filter((f) => f.group === 'company')

	const fieldRow = (f: FilterMenuField) => {
		const index = visibleFields.indexOf(f)
		return (
			<button
				key={f.id}
				type="button"
				// biome-ignore lint/a11y/useSemanticElements: a combobox option row with its own pin control beside it
				role="option"
				id={optionDomId(index)}
				aria-selected={index === highlight}
				onClick={() => pickField(f)}
				onMouseEnter={() => setHighlight(index)}
				className={cn(ROW_CLS, 'hover:bg-muted', index === highlight && 'bg-muted')}
			>
				<span className="shrink-0">{f.label}</span>
				<span className="flex-1" />
				{f.summary && (
					<span className="min-w-0 truncate text-xs font-medium text-brand">{f.summary}</span>
				)}
				<ChevronRight size={12} aria-hidden="true" className="shrink-0 text-muted-foreground" />
			</button>
		)
	}

	return (
		<ResponsivePopover open={open} onOpenChange={onOpenChange}>
			<ResponsivePopoverTrigger asChild>{trigger}</ResponsivePopoverTrigger>
			<ResponsivePopoverContent
				align={align}
				accessibleTitle={t('list.filterMenu.title')}
				// The sheet has its own Done, so the corner close would sit on top of it.
				hideCloseButton
				// biome-ignore lint/a11y/useSemanticElements: the popover content is the dialog
				role="dialog"
				aria-label={t('list.filterMenu.title')}
				className="md:w-75 md:rounded-xl md:p-1.25 md:shadow-lg"
				onOpenAutoFocus={(event) => {
					event.preventDefault()
					inputRef.current?.focus()
				}}
				// Esc steps back from values to fields, then closes.
				onEscapeKeyDown={(event) => {
					if (field && !lockToField) {
						event.preventDefault()
						goTo(null)
					}
				}}
			>
				<div className="flex min-h-0 flex-col text-left md:max-h-105">
					{(isMobile || (field && !lockToField)) && (
						<div className="flex items-center gap-2 px-1 pb-1">
							{field && !lockToField && (
								<button
									type="button"
									aria-label={t('list.filterMenu.backToFields')}
									onClick={() => goTo(null)}
									className="inline-flex h-8 items-center gap-1 rounded-md px-1.5 text-[13px] font-semibold text-foreground hover:bg-muted"
								>
									<ChevronLeft size={14} aria-hidden="true" />
									{field.label}
								</button>
							)}
							<span className="flex-1" />
							{isMobile && (
								<Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
									{t('shared:action.done')}
								</Button>
							)}
						</div>
					)}

					{field?.kind === 'input' && field.fieldDef ? (
						<div className="px-2.5 py-2">
							<p className="pb-1.5 text-xs font-semibold text-muted-foreground">{field.label}</p>
							<FieldValueInput
								type={field.fieldDef.type}
								fieldDef={field.fieldDef}
								value={field.inputValue ?? ''}
								onChange={(value) => {
									dirtyRef.current = field.id
									field.onInputChange?.(value || undefined)
								}}
								placeholder={t('list.filterMenu.any')}
								autoFocus
							/>
						</div>
					) : (
						<>
							<input
								ref={inputRef}
								role="combobox"
								aria-expanded="true"
								aria-controls={listId}
								aria-activedescendant={activeDescendant}
								aria-label={
									field ? t('list.filterMenu.searchValues') : t('list.filterMenu.filterBy')
								}
								placeholder={
									field ? t('list.filterMenu.searchValues') : t('list.filterMenu.filterBy')
								}
								value={search}
								onChange={(event) => {
									setSearch(event.target.value)
									setHighlight(0)
								}}
								onKeyDown={onKeyDown}
								className={cn(
									'mx-1 mb-1 h-9 rounded-md bg-transparent px-2.5 text-[13px] outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring',
									field && !showValueSearch && 'sr-only',
								)}
							/>
							<div
								id={listId}
								// biome-ignore lint/a11y/useSemanticElements: options are rows with a pin control, not native select options
								role="listbox"
								tabIndex={-1}
								aria-multiselectable={field && !field.singleChoice ? true : undefined}
								aria-label={
									field
										? t('list.filterMenu.valuesOf', { field: field.label })
										: t('list.filterMenu.fields')
								}
								className="min-h-0 flex-1 overflow-y-auto"
							>
								{!field && (
									<>
										{itemFields.length > 0 && (
											<GroupHeading>{t('list.filterMenu.itemGroup')}</GroupHeading>
										)}
										{itemFields.map(fieldRow)}
										{companyFields.length > 0 && (
											<GroupHeading>
												{companyGroupLabel ?? t('list.filterMenu.companyFields')}
											</GroupHeading>
										)}
										{companyFields.map(fieldRow)}
										{visibleFields.length === 0 && (
											<p className="px-2.5 py-3 text-[13px] text-muted-foreground">
												{t('list.filterMenu.noField', { search: search.trim() })}
											</p>
										)}
									</>
								)}
								{field?.loadError && (
									<div className="flex items-center gap-2 px-2.5 py-3 text-[13px] text-muted-foreground">
										<span>{t('list.filterMenu.loadFailed')}</span>
										{field.onRetry && (
											<Button variant="ghost" size="sm" onClick={field.onRetry}>
												{t('shared:action.retry')}
											</Button>
										)}
									</div>
								)}
								{field &&
									visibleOptions.map((option, index) => {
										const token = pinToken(field.id, option.id)
										const pinned = pinnedTokens.has(token)
										return (
											<div
												key={option.id}
												className={cn(
													'group flex items-center gap-2 rounded-lg pr-2 transition-colors hover:bg-muted',
													index === highlight && 'bg-muted',
												)}
											>
												<button
													type="button"
													// biome-ignore lint/a11y/useSemanticElements: a combobox option row with its own pin control beside it
													role="option"
													id={optionDomId(index)}
													aria-selected={option.active}
													onClick={() => toggleOption(field, option)}
													onMouseEnter={() => setHighlight(index)}
													className="flex h-11 min-w-0 flex-1 items-center gap-2.5 pl-2.5 text-left text-[13px] text-foreground md:h-9"
												>
													<span
														aria-hidden="true"
														className={cn(
															'flex size-4 shrink-0 items-center justify-center border',
															field.singleChoice ? 'rounded-full' : 'rounded-sm',
															option.active
																? 'border-primary bg-primary text-primary-foreground'
																: 'border-border-strong',
														)}
													>
														{option.active && <Check size={11} />}
													</span>
													<span className="min-w-0 truncate">{option.label}</span>
													<span className="flex-1" />
													{field.countsLoading ? (
														<Skeleton className="h-3 w-6" />
													) : (
														option.count !== undefined && (
															<span className="text-[11px] tabular-nums text-muted-foreground/70">
																{option.count}
															</span>
														)
													)}
												</button>
												{field.pinnable !== false && onTogglePin && (
													<button
														type="button"
														aria-pressed={pinned}
														aria-label={t(
															pinned
																? 'list.filterSection.unpinLabel'
																: 'list.filterSection.pinLabel',
															{
																label: option.label,
															},
														)}
														onClick={() => onTogglePin(token)}
														className={cn(
															'shrink-0 rounded px-1 py-0.5 text-[10.5px] font-semibold transition-colors hover:bg-border hover:text-foreground focus-visible:opacity-100',
															pinned
																? 'text-brand'
																: 'text-muted-foreground opacity-0 group-hover:opacity-100 max-md:opacity-100',
														)}
													>
														{pinned ? t('list.filterMenu.pinned') : t('list.filterSection.pin')}
													</button>
												)}
											</div>
										)
									})}
								{field && !field.loadError && visibleOptions.length === 0 && (
									<p className="px-2.5 py-3 text-[13px] text-muted-foreground">
										{needle
											? t('list.filterMenu.noValue', { search: search.trim() })
											: t('list.filterMenu.noValues')}
									</p>
								)}
							</div>
						</>
					)}

					{field?.active && (
						<div className="flex justify-end border-t px-1 pt-1">
							<Button variant="ghost" size="sm" onClick={() => clearField(field)}>
								{t('list.filterMenu.clear')}
							</Button>
						</div>
					)}
					{!field && footerHint && (
						<p className="border-t px-2.5 py-2 text-xs text-muted-foreground">{footerHint}</p>
					)}
				</div>
			</ResponsivePopoverContent>
		</ResponsivePopover>
	)
}

function GroupHeading({ children }: { children: ReactNode }) {
	return (
		<p className="flex h-8 items-center px-2.5 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
			{children}
		</p>
	)
}
