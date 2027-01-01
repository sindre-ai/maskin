import { Button } from '@/components/ui/button'
import { Calendar } from '@/components/ui/calendar'
import {
	ResponsivePopover,
	ResponsivePopoverContent,
	ResponsivePopoverTrigger,
} from '@/components/ui/responsive-popover'
import { useIsMobile } from '@/hooks/use-mobile'
import { uiLocale } from '@/lib/ui-language'
import { CalendarIcon } from 'lucide-react'
import { useState } from 'react'
import type { DateRange } from 'react-day-picker'
import { useTranslation } from 'react-i18next'

export type DateRangeValue = { from: Date; to: Date }

// "Jan 5, 2026" in English, "5. jan. 2026" in Danish; the year is left off the start of a range.
function formatDay(date: Date, withYear: boolean): string {
	return date.toLocaleDateString(uiLocale('en-US'), {
		month: 'short',
		day: 'numeric',
		year: withYear ? 'numeric' : undefined,
	})
}

export function DateRangePicker({
	value,
	onChange,
	maxDays,
	className,
}: {
	value: DateRangeValue
	onChange: (range: DateRangeValue) => void
	maxDays?: number
	className?: string
}) {
	const { t } = useTranslation('leftovers')
	const [open, setOpen] = useState(false)
	const isMobile = useIsMobile()
	const label =
		value.from.toDateString() === value.to.toDateString()
			? formatDay(value.from, true)
			: `${formatDay(value.from, false)} – ${formatDay(value.to, true)}`

	const handleSelect = (range: DateRange | undefined) => {
		if (!range?.from || !range?.to) return
		onChange({ from: range.from, to: range.to })
		setOpen(false)
	}

	return (
		<ResponsivePopover open={open} onOpenChange={setOpen}>
			<ResponsivePopoverTrigger asChild>
				<Button variant="outline" size="sm" className={className}>
					<CalendarIcon size={14} />
					<span className="ml-1.5">{label}</span>
				</Button>
			</ResponsivePopoverTrigger>
			<ResponsivePopoverContent
				align="end"
				accessibleTitle={t('shared.dateRange.title')}
				className="md:w-auto md:p-0"
			>
				<Calendar
					mode="range"
					numberOfMonths={isMobile ? 1 : 2}
					defaultMonth={value.from}
					selected={value}
					onSelect={handleSelect}
					classNames={{
						root: 'max-md:w-full md:w-fit',
						weekdays: 'flex w-full',
						nav: 'absolute inset-x-0 top-0 flex w-full items-center justify-between gap-1 max-md:pr-8',
					}}
					disabled={
						maxDays
							? (date) => {
									const diff = Math.abs(date.getTime() - value.from.getTime()) / 86_400_000
									return diff > maxDays
								}
							: undefined
					}
				/>
			</ResponsivePopoverContent>
		</ResponsivePopover>
	)
}
