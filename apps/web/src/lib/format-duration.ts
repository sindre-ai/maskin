import i18n from '@/lib/i18n'

/** Format a millisecond duration into a human-readable string. */
export function formatDurationMs(ms: number): string {
	const seconds = Math.floor(ms / 1000)
	if (seconds < 60) return i18n.t('shared.duration.seconds', { ns: 'leftovers', seconds })
	const minutes = Math.floor(seconds / 60)
	const remainingSeconds = seconds % 60
	if (minutes < 60) {
		return i18n.t('shared.duration.minutesSeconds', {
			ns: 'leftovers',
			minutes,
			seconds: remainingSeconds,
		})
	}
	const hours = Math.floor(minutes / 60)
	const remainingMinutes = minutes % 60
	return i18n.t('shared.duration.hoursMinutes', {
		ns: 'leftovers',
		hours,
		minutes: remainingMinutes,
	})
}

/** Format a duration between two ISO date strings. Falls back to now if no end date. */
export function formatDurationBetween(
	startedAt: string | null,
	completedAt: string | null,
): string | null {
	if (!startedAt) return null
	const start = new Date(startedAt).getTime()
	const end = completedAt ? new Date(completedAt).getTime() : Date.now()
	return formatDurationMs(end - start)
}

/** A duration in whole minutes ("under a min", "12 min", "1 h 19 min"), the v3 rows' wording. */
export function formatDurationCoarse(ms: number): string {
	const minutes = Math.floor(ms / 60000)
	if (minutes < 1) return i18n.t('shared.duration.underMinute', { ns: 'leftovers' })
	if (minutes < 60) return i18n.t('shared.duration.coarseMinutes', { ns: 'leftovers', minutes })
	const hours = Math.floor(minutes / 60)
	const rest = minutes % 60
	return rest === 0
		? i18n.t('shared.duration.coarseHours', { ns: 'leftovers', hours })
		: i18n.t('shared.duration.coarseHoursMinutes', { ns: 'leftovers', hours, minutes: rest })
}
