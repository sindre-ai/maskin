/**
 * Rate caps for the two social sites, and the 24 hour closing after any block. Kept in memory:
 * this server stores nothing, so a restart reopens a closed site. The numbers are settings.
 */

export type Site = 'linkedin' | 'facebook'

export interface SiteLimit {
	perHour: number
	perDay: number
}

export type Acquire =
	| { ok: true }
	| { ok: false; reason: 'site_closed' | 'hourly_cap' | 'daily_cap'; retryAfterSeconds: number }

const HOUR = 3_600_000
const DAY = 24 * HOUR

export class SiteLimiter {
	private reads = new Map<Site, number[]>()
	private closedUntil = new Map<Site, number>()

	constructor(
		private readonly limits: Record<Site, SiteLimit>,
		private readonly lockoutMs: number,
		private readonly now: () => number = Date.now,
	) {}

	/** Counts the read when it is allowed. A refused read is not counted. */
	acquire(site: Site): Acquire {
		const now = this.now()
		const closed = this.closedUntil.get(site) ?? 0
		if (closed > now) return refuse('site_closed', closed - now)

		const recent = (this.reads.get(site) ?? []).filter((at) => now - at < DAY)
		this.reads.set(site, recent)
		const limit = this.limits[site]
		const lastHour = recent.filter((at) => now - at < HOUR)
		if (lastHour.length >= limit.perHour) {
			return refuse('hourly_cap', (lastHour[0] as number) + HOUR - now)
		}
		if (recent.length >= limit.perDay) {
			return refuse('daily_cap', (recent[0] as number) + DAY - now)
		}
		recent.push(now)
		return { ok: true }
	}

	/** Closes the site after a login wall, captcha or block. */
	markBlocked(site: Site): void {
		this.closedUntil.set(site, this.now() + this.lockoutMs)
	}
}

function refuse(reason: 'site_closed' | 'hourly_cap' | 'daily_cap', waitMs: number): Acquire {
	return { ok: false, reason, retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) }
}
