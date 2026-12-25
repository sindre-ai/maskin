import i18n from '@/lib/i18n'

/** Renders a millisecond duration as a compact "12d" / "3h" / "9m" / "45s"
 * string, or null when there's nothing to show yet. Distinct from
 * `formatDurationMs` in `format-duration.ts` (which formats elapsed session
 * time as "3m 45s") — loop median-close durations round to a single unit. */
export function formatLoopDurationMs(ms: number | null): string | null {
	if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return null
	const seconds = ms / 1000
	const minutes = seconds / 60
	const hours = minutes / 60
	const days = hours / 24
	if (days >= 1) return i18n.t('agents:flow.duration.days', { n: Math.round(days) })
	if (hours >= 1) return i18n.t('agents:flow.duration.hours', { n: Math.round(hours) })
	if (minutes >= 1) return i18n.t('agents:flow.duration.minutes', { n: Math.round(minutes) })
	return i18n.t('agents:flow.duration.seconds', { n: Math.round(seconds) })
}

/** Same as {@link formatLoopDurationMs} with a trailing " median" label, for
 * inline row copy like "128 closed · 12d median". */
export function formatLoopMedianMs(ms: number | null): string | null {
	const duration = formatLoopDurationMs(ms)
	return duration ? i18n.t('agents:flow.duration.median', { duration }) : null
}
