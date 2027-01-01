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

/** A whole number with the thousands separator of the language: 1,234,567 or 1.234.567. */
export function formatNumber(language: UiLanguage, value: number): string {
	return value.toLocaleString(localeOf(language, 'en-US'))
}
