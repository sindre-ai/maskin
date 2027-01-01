import { Button } from '@/components/ui/button'
import { Calendar } from '@/components/ui/calendar'
import { Input } from '@/components/ui/input'
import {
	ResponsivePopover,
	ResponsivePopoverContent,
	ResponsivePopoverTrigger,
} from '@/components/ui/responsive-popover'
import { useIsMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/cn'
import {
	type DayRange,
	FLOW_TIME_ZONE,
	type FlowPeriod,
	PERIOD_IDS,
	type PeriodId,
	customRangeProblem,
	formatRange,
	isDay,
	resolvePeriod,
	samePeriod,
	todayIn,
} from '@/lib/flow-period'
import { CalendarIcon, Check, ChevronDown, ChevronLeft } from 'lucide-react'
import { useId, useMemo, useState } from 'react'
import type { DateRange } from 'react-day-picker'
import { useTranslation } from 'react-i18next'

/** The list is grouped: days, weeks, months, then the custom range. */
const GROUPS: PeriodId[][] = [
	['today', 'yesterday'],
	['this_week', 'last_week', 'last_7_days'],
	['this_month', 'last_month', 'last_30_days'],
	['custom'],
]

/** A calendar day (YYYY-MM-DD) as a local Date at midnight, which is what the calendar draws. */
function dayToDate(day: string): Date {
	return new Date(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)))
}

function dateToDay(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, '0')
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * One period button for a flow page: Today, Yesterday, This week, Last week, Last 7 days, This month,
 * Last month, Last 30 days and Custom range. A popover on a desktop and a bottom sheet on a phone.
 * Picking a preset closes it; a custom range is chosen with two clicks on the calendar and Apply.
 * It only reports a choice; the page keeps the period in its address.
 */
export function PeriodPicker({
	value,
	onChange,
	className,
	now,
}: {
	value: FlowPeriod
	onChange: (period: FlowPeriod) => void
	className?: string
	/** For tests. */
	now?: Date
}) {
	const { t } = useTranslation('agents')
	const isMobile = useIsMobile()
	const fieldId = useId()
	const [open, setOpen] = useState(false)
	const [custom, setCustom] = useState(false)
	const [draft, setDraft] = useState<{ from?: string; to?: string }>({})

	const periodLabel = (id: PeriodId) => t(`flow.period.label.${id}`)
	const range = resolvePeriod(value, now)
	const today = todayIn(now ?? new Date())
	const dates = range ? formatRange(range) : ''
	const tooltip = range
		? t('flow.period.tooltip', {
				from: range.from,
				to: range.to,
				zone: FLOW_TIME_ZONE.replace('_', ' '),
			})
		: undefined

	const rangeOf = (id: PeriodId): DayRange | null => resolvePeriod({ id }, now)

	function openChange(next: boolean) {
		setOpen(next)
		if (next) {
			setCustom(false)
			setDraft(value.id === 'custom' ? { from: value.from, to: value.to } : {})
		}
	}

	function pick(id: PeriodId) {
		if (id === 'custom') {
			setCustom(true)
			return
		}
		setOpen(false)
		if (!samePeriod(value, { id })) onChange({ id })
	}

	const problem = draft.from && draft.to ? customRangeProblem(draft.from, draft.to, now) : null
	const canApply = Boolean(draft.from && draft.to) && problem === null

	const selected: DateRange | undefined = useMemo(
		() =>
			draft.from
				? { from: dayToDate(draft.from), to: draft.to ? dayToDate(draft.to) : undefined }
				: undefined,
		[draft.from, draft.to],
	)

	function apply() {
		if (!canApply || !draft.from || !draft.to) return
		const next: FlowPeriod = { id: 'custom', from: draft.from, to: draft.to }
		setOpen(false)
		if (!samePeriod(value, next)) onChange(next)
	}

	return (
		<ResponsivePopover open={open} onOpenChange={openChange}>
			<ResponsivePopoverTrigger asChild>
				<Button
					variant="outline"
					size="sm"
					className={cn('h-8 gap-2 rounded-[10px] px-2.5', className)}
					aria-haspopup="dialog"
					aria-expanded={open}
					aria-label={t('flow.period.aria', { period: periodLabel(value.id), dates })}
					title={tooltip}
					data-testid="period-picker-trigger"
				>
					<CalendarIcon size={14} aria-hidden="true" />
					<span className={cn('text-[13px] font-semibold', isMobile && 'sr-only')}>
						{periodLabel(value.id)}
					</span>
					<span className="text-[13px] text-muted-foreground">{dates}</span>
					<ChevronDown size={14} aria-hidden="true" className="text-muted-foreground" />
				</Button>
			</ResponsivePopoverTrigger>
			<ResponsivePopoverContent
				align="end"
				accessibleTitle={t('flow.period.choose')}
				className="md:w-auto md:p-0"
			>
				<div className="flex flex-col md:flex-row">
					{(!custom || !isMobile) && (
						<div
							aria-label={t('flow.period.periods')}
							className="flex flex-col py-1 md:w-[264px]"
							data-testid="period-list"
						>
							{GROUPS.map((group, index) => (
								<div
									key={group.join('-')}
									className={cn(index > 0 && 'mt-1 border-t border-border pt-1')}
								>
									{group.map((id) => {
										const dayRange = id === 'custom' ? null : rangeOf(id)
										const isSelected = value.id === id
										return (
											<button
												key={id}
												type="button"
												aria-pressed={isSelected}
												onClick={() => pick(id)}
												className={cn(
													'flex min-h-[44px] w-full items-center gap-2 px-3 text-left text-[13px] md:min-h-8',
													'hover:bg-accent focus-visible:bg-accent focus-visible:outline-none',
													isSelected && 'font-semibold',
												)}
											>
												<span className="flex w-4 justify-center" aria-hidden="true">
													{isSelected && <Check size={14} />}
												</span>
												<span className="flex-1">{periodLabel(id)}</span>
												{dayRange && (
													<span className="text-[12px] text-muted-foreground">
														{formatRange(dayRange)}
													</span>
												)}
											</button>
										)
									})}
								</div>
							))}
						</div>
					)}
					{custom && (
						<div className="border-border md:w-[292px] md:border-l" data-testid="period-custom">
							{isMobile && (
								<Button
									variant="ghost"
									size="sm"
									className="m-1 gap-1"
									onClick={() => setCustom(false)}
								>
									<ChevronLeft size={14} aria-hidden="true" /> {t('flow.period.periods')}
								</Button>
							)}
							<Calendar
								mode="range"
								numberOfMonths={1}
								weekStartsOn={1}
								defaultMonth={dayToDate(draft.to ?? draft.from ?? today)}
								selected={selected}
								onSelect={(next) =>
									setDraft({
										from: next?.from ? dateToDay(next.from) : undefined,
										to: next?.to ? dateToDay(next.to) : undefined,
									})
								}
								disabled={{ after: dayToDate(today) }}
								today={dayToDate(today)}
							/>
							<div className="flex gap-2 px-3 pb-2">
								<label
									htmlFor={`${fieldId}-from`}
									className="flex flex-1 flex-col gap-1 text-[12px] text-muted-foreground"
								>
									{t('flow.period.from')}
									<Input
										id={`${fieldId}-from`}
										type="date"
										value={draft.from ?? ''}
										max={today}
										onChange={(e) =>
											setDraft((d) => ({
												...d,
												from: isDay(e.target.value) ? e.target.value : undefined,
											}))
										}
									/>
								</label>
								<label
									htmlFor={`${fieldId}-to`}
									className="flex flex-1 flex-col gap-1 text-[12px] text-muted-foreground"
								>
									{t('flow.period.to')}
									<Input
										id={`${fieldId}-to`}
										type="date"
										value={draft.to ?? ''}
										max={today}
										onChange={(e) =>
											setDraft((d) => ({
												...d,
												to: isDay(e.target.value) ? e.target.value : undefined,
											}))
										}
									/>
								</label>
							</div>
							{problem && (
								<p role="alert" className="px-3 pb-2 text-[12px] text-error">
									{problem}
								</p>
							)}
							<div className="flex justify-end gap-2 px-3 pb-3">
								<Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
									{t('flow.period.cancel')}
								</Button>
								<Button size="sm" disabled={!canApply} onClick={apply}>
									{t('flow.period.apply')}
								</Button>
							</div>
						</div>
					)}
				</div>
			</ResponsivePopoverContent>
		</ResponsivePopover>
	)
}
