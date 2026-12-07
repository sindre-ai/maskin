/**
 * Settings, all from the environment. Numbers are parsed strictly: anything that is not a
 * whole number inside its range falls back to the default instead of becoming NaN.
 */

import type { Site, SiteLimit } from './limiter.js'

export interface Config {
	/** The one secret every request must carry. Empty means the server refuses everything. */
	accessSecret: string
	/** Address of the search backend. Empty means search is not available yet. */
	searxngUrl: string
	/** Optional browser reader for script-heavy pages. Off when empty. */
	crawl4aiUrl: string
	/** Bearer token for the browser reader, when its server asks for one. */
	crawl4aiToken: string
	/** Extra host names or suffixes that read must refuse, on top of the built-in rules. */
	internalHosts: string[]
	socialLimits: Record<Site, SiteLimit>
	lockoutMs: number
	posthogKey: string
	posthogHost: string
}

type Env = Record<string, string | undefined>

export function intSetting(env: Env, name: string, fallback: number, min = 1, max = 100_000) {
	const raw = env[name]?.trim()
	if (!raw || !/^\d+$/.test(raw)) return fallback
	const value = Number.parseInt(raw, 10)
	return value >= min && value <= max ? value : fallback
}

function list(raw: string | undefined): string[] {
	return (raw ?? '')
		.split(',')
		.map((part) => part.trim().toLowerCase())
		.filter(Boolean)
}

export function loadConfig(env: Env = process.env): Config {
	return {
		accessSecret: env.ACCESS_SECRET?.trim() ?? '',
		searxngUrl: (env.SEARXNG_URL?.trim() ?? '').replace(/\/+$/, ''),
		crawl4aiUrl: (env.CRAWL4AI_URL?.trim() ?? '').replace(/\/+$/, ''),
		crawl4aiToken: env.CRAWL4AI_TOKEN?.trim() ?? '',
		internalHosts: list(env.INTERNAL_HOSTS),
		socialLimits: {
			linkedin: {
				perHour: intSetting(env, 'LINKEDIN_PER_HOUR', 10),
				perDay: intSetting(env, 'LINKEDIN_PER_DAY', 50),
			},
			facebook: {
				perHour: intSetting(env, 'FACEBOOK_PER_HOUR', 20),
				perDay: intSetting(env, 'FACEBOOK_PER_DAY', 200),
			},
		},
		lockoutMs: intSetting(env, 'SOCIAL_LOCKOUT_HOURS', 24, 1, 24 * 30) * 3_600_000,
		posthogKey: env.POSTHOG_API_KEY?.trim() ?? '',
		posthogHost: (env.POSTHOG_HOST?.trim() || 'https://eu.i.posthog.com').replace(/\/+$/, ''),
	}
}
