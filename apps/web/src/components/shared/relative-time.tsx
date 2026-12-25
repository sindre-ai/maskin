import { startOfDay } from '@/lib/conversation-groups'
import i18n from '@/lib/i18n'
import { uiLocale } from '@/lib/ui-language'
import { useEffect, useState } from 'react'

// Compact form — the mockup's list rows carry a 30px right-aligned age column
// ("2h", "1d", "4d"), so the unit stands alone with no "ago" suffix and dates
// older than a month collapse to a day/month token ("Jan 15") rather than a
// full locale date that would never fit.
export function formatCompact(date: Date, dayLimit: number): string {
	const diff = Date.now() - date.getTime()
	const minutes = Math.floor(diff / 60_000)
	const hours = Math.floor(minutes / 60)
	const days = Math.floor(hours / 24)

	if (minutes < 1) return i18n.t('shared.time.now', { ns: 'leftovers' })
	if (minutes < 60) return i18n.t('shared.time.minutesShort', { ns: 'leftovers', count: minutes })
	if (hours < 24) return i18n.t('shared.time.hoursShort', { ns: 'leftovers', count: hours })
	if (days < dayLimit) return i18n.t('shared.time.daysShort', { ns: 'leftovers', count: days })
	return date.toLocaleDateString(uiLocale(), { day: 'numeric', month: 'short' })
}

// Clock form — a chat surface is read as a timeline, so v2 stamps both the
// list rows and the message bubbles with a wall-clock time rather than an age
// ("08:44", not "2h ago"): the reader is placing events relative to each
// other and to their own day, not asking how stale each one is. Beyond today
// the weekday (and beyond a week, the date) carries the same job.
function formatClock(date: Date): string {
	const now = new Date()
	const time = date.toLocaleTimeString(uiLocale(), {
		hour: '2-digit',
		minute: '2-digit',
		hour12: false,
	})
	const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000)
	if (days <= 0) return time
	if (days <= 6) {
		return `${date.toLocaleDateString(uiLocale(), { weekday: 'short' }).toUpperCase()} ${time}`
	}
	return date.toLocaleDateString(uiLocale(), { month: 'short', day: 'numeric' }).toUpperCase()
}

export function formatRelative(date: Date): string {
	const now = Date.now()
	const diff = now - date.getTime()
	const seconds = Math.floor(diff / 1000)
	const minutes = Math.floor(seconds / 60)
	const hours = Math.floor(minutes / 60)
	const days = Math.floor(hours / 24)

	if (seconds < 10) return i18n.t('shared.time.now', { ns: 'leftovers' })
	if (seconds < 60) return i18n.t('shared.time.secondsAgo', { ns: 'leftovers', count: seconds })
	if (minutes < 60) return i18n.t('shared.time.minutesAgo', { ns: 'leftovers', count: minutes })
	if (hours < 24) return i18n.t('shared.time.hoursAgo', { ns: 'leftovers', count: hours })
	if (days < 30) return i18n.t('shared.time.daysAgo', { ns: 'leftovers', count: days })
	return date.toLocaleDateString(uiLocale())
}

export function RelativeTime({
	date,
	className,
	compact = false,
	format = compact ? 'compact' : 'relative',
	compactDayLimit = 30,
}: {
	date: string | null
	className?: string
	/** Age-column form: "2h" instead of "2h ago". Shorthand for `format="compact"`. */
	compact?: boolean
	/** `relative` "2h ago" · `compact` "2h" · `clock` "08:44" / "MON 14:12" / "JUN 24". */
	format?: 'relative' | 'compact' | 'clock'
	/**
	 * How many days the compact form counts before collapsing to a date token.
	 * The For You feed cuts over at a week; the default suits list rows.
	 */
	compactDayLimit?: number
}) {
	const [, setTick] = useState(0)

	useEffect(() => {
		const interval = setInterval(() => setTick((t) => t + 1), 60_000)
		return () => clearInterval(interval)
	}, [])

	if (!date) return null

	return (
		<time className={className} dateTime={date} title={new Date(date).toLocaleString(uiLocale())}>
			{format === 'clock'
				? formatClock(new Date(date))
				: format === 'compact'
					? formatCompact(new Date(date), compactDayLimit)
					: formatRelative(new Date(date))}
		</time>
	)
}
