import type { UiLanguage } from '@maskin/shared'

/** The BCP 47 tag the Intl formatters use for each language: Danish style for da, as before for en. */
function localeOf(language: UiLanguage, english: string): string {
	return language === 'da' ? 'da-DK' : english
}

function safeZone(timezone: string | null | undefined): string {
	if (!timezone) return 'UTC'
	try {
		new Intl.DateTimeFormat('en', { timeZone: timezone })
		return timezone
	} catch {
		return 'UTC'
	}
}

/** "09:12" (English) or "09.12" (Danish), 24 hour clock, optionally with a short weekday in front. */
export function formatClock(
	language: UiLanguage,
	at: Date,
	timezone: string | null | undefined,
	withWeekday = false,
): string {
	return new Intl.DateTimeFormat(localeOf(language, 'en-US'), {
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23',
		...(withWeekday ? { weekday: 'short' } : {}),
		timeZone: safeZone(timezone),
	})
		.format(at)
		.replace(',', '')
}

/** The calendar day in the person's timezone, as a sortable key (only used to compare days). */
export function dayKey(at: Date, timezone: string | null | undefined): string {
	return new Intl.DateTimeFormat('en-CA', { timeZone: safeZone(timezone) }).format(at)
}

/** "26 October 2026" / "26. oktober 2026": day first, month spelled out. */
export function formatLongDate(language: UiLanguage, at: Date, timezone = 'UTC'): string {
	return at.toLocaleDateString(localeOf(language, 'en-GB'), {
		day: 'numeric',
		month: 'long',
		year: 'numeric',
		timeZone: safeZone(timezone),
	})
}

/** "Mon 26 Oct 08:00 UTC" / "man. 26. okt. 08.00 UTC": the deadline line of a push. */
export function formatDeadline(
	language: UiLanguage,
	at: Date,
	timezone: string | null | undefined,
): string {
	return new Intl.DateTimeFormat(localeOf(language, 'en-GB'), {
		timeZone: safeZone(timezone),
		weekday: 'short',
		day: 'numeric',
		month: 'short',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23',
		timeZoneName: 'short',
	})
		.format(at)
		.replace(',', '')
}

function dateParts(
	language: UiLanguage,
	at: Date,
	timezone: string | null | undefined,
	options: Intl.DateTimeFormatOptions,
): Record<string, string> {
	return Object.fromEntries(
		new Intl.DateTimeFormat(localeOf(language, 'en-GB'), {
			...options,
			hourCycle: 'h23',
			timeZone: safeZone(timezone),
		})
			.formatToParts(at)
			.map((p) => [p.type, p.value]),
	) as Record<string, string>
}

/** "22 Dec" / "22. dec.": the day and short month in the person's timezone. */
export function formatDayMonth(
	language: UiLanguage,
	at: Date,
	timezone: string | null | undefined,
): string {
	const p = dateParts(language, at, timezone, { day: 'numeric', month: 'short' })
	return language === 'da' ? `${p.day}. ${p.month}` : `${p.day} ${p.month}`
}

/** "22 Dec 17:03" / "22. dec. 17.03": the day, short month and 24 hour clock. */
export function formatDayMonthTime(
	language: UiLanguage,
	at: Date,
	timezone: string | null | undefined,
): string {
	const p = dateParts(language, at, timezone, {
		day: 'numeric',
		month: 'short',
		hour: '2-digit',
		minute: '2-digit',
	})
	return language === 'da'
		? `${p.day}. ${p.month} ${p.hour}.${p.minute}`
		: `${p.day} ${p.month} ${p.hour}:${p.minute}`
}

/** "Thu 24 Dec" / "tor. 24. dec.": the short weekday with the day and month. */
export function formatWeekdayDayMonth(
	language: UiLanguage,
	at: Date,
	timezone: string | null | undefined,
): string {
	const p = dateParts(language, at, timezone, { weekday: 'short', day: 'numeric', month: 'short' })
	return language === 'da'
		? `${p.weekday} ${p.day}. ${p.month}`
		: `${p.weekday} ${p.day} ${p.month}`
}

/** A number with the language's own separators: 1,234.5 / 1.234,5. */
export function formatNumber(language: UiLanguage, value: number, maxFractionDigits = 1): string {
	return new Intl.NumberFormat(localeOf(language, 'en-US'), {
		maximumFractionDigits: maxFractionDigits,
	}).format(value)
}
