import type { ErrorEvent } from '@sentry/node'

// The shared Sentry quota (5,000 events a month across maskin-dev, maskin-web, maskin-ios and the
// agent server) ran out on 21 Nov 2026 and the plan has no per-key rate limit, so each app caps itself.
//
// Monthly budget (Dec 2026): agent server 1,440 (2 an hour), dev 720 (1 an hour), web about 800,
// which leaves about 2,000 for the iOS crash reports the quota mostly exists for.
// Same shape as apps/dev/src/lib/sentry-hourly-cap.ts. To remove the cap, delete the
// createSentryHourlyCap() step from beforeSend in sentry.ts (and this file).
export const HOURLY_EVENT_CAP = 2
// Warnings and below get no slot: with two slots an hour, errors and fatals must never be
// crowded out by a low-severity event.
export const LOW_SEVERITY_CAP = 0
export const HOURLY_CAP_WINDOW_MS = 60 * 60 * 1000

/**
 * beforeSend step: lets at most HOURLY_EVENT_CAP events through in any rolling hour and drops the
 * rest. Errors and fatals (and events with no level, which Sentry treats as errors) may use the
 * whole budget; lower levels stop at LOW_SEVERITY_CAP. Dropped events do not count.
 */
export function createSentryHourlyCap(
	cap = HOURLY_EVENT_CAP,
	lowSeverityCap = LOW_SEVERITY_CAP,
	windowMs = HOURLY_CAP_WINDOW_MS,
	now: () => number = Date.now,
) {
	let sent: number[] = []
	return function limit(event: ErrorEvent): ErrorEvent | null {
		const at = now()
		sent = sent.filter((t) => at - t < windowMs)
		const severe = event.level === undefined || event.level === 'error' || event.level === 'fatal'
		if (sent.length >= (severe ? cap : lowSeverityCap)) return null
		sent.push(at)
		return event
	}
}
