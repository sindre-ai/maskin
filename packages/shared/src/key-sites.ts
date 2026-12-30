/**
 * Allowed sites for a saved key (bet "Keys stay outside the agent's box").
 *
 * With the hidden-saved-keys switch on, a session's box holds only a stand-in for a saved key.
 * The sandbox engine swaps the real value in on https calls to the sites listed here, and blocks
 * the stand-in everywhere else. The list lives on the saved key's own config row
 * (config.allowed_sites, config.site_substitution), so there is no new table.
 *
 * The allowed site still receives the real key. This list stops the key going anywhere else; it
 * does not stop misuse by a site the owner allowed.
 */

/** Most sites one key may list. */
export const KEY_SITES_MAX = 8

const HOST_MAX_LENGTH = 253

// A DNS name with at least one dot, optionally led by "*." for every subdomain. Lowercase, no
// port, no path. A bare IP never matches: the last label must be letters.
const HOST_RE = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/** A site a person typed, read into the form the engine and the screen use. */
export type ParsedKeySite =
	| { kind: 'https'; host: string; stored: string }
	| { kind: 'http'; host: string; stored: string }
	| { kind: 'invalid' }

/**
 * Reads one typed site: api.stripe.com, https://api.stripe.com/v1, *.example.com or
 * http://intranet.example.com. A scheme, a path, a query and a trailing dot are dropped; a port is
 * refused (the engine matches on host). A plain http site is kept, marked, because the engine
 * cannot swap a key into plain http: such a key stays as it is today and says why.
 */
export function parseKeySite(raw: string): ParsedKeySite {
	let text = raw.trim().toLowerCase()
	if (text.length === 0 || text.length > HOST_MAX_LENGTH + 8) return { kind: 'invalid' }
	let plain = false
	const scheme = /^([a-z][a-z0-9+.-]*):\/\//.exec(text)
	if (scheme) {
		if (scheme[1] === 'http') plain = true
		else if (scheme[1] !== 'https') return { kind: 'invalid' }
		text = text.slice(scheme[0].length)
	}
	// Everything after the host is dropped.
	const end = text.search(/[/?#]/)
	if (end >= 0) text = text.slice(0, end)
	if (text.endsWith('.')) text = text.slice(0, -1)
	if (text.length === 0 || text.length > HOST_MAX_LENGTH || !HOST_RE.test(text)) {
		return { kind: 'invalid' }
	}
	return plain
		? { kind: 'http', host: text, stored: `http://${text}` }
		: { kind: 'https', host: text, stored: text }
}

/**
 * Cleans a typed list: each entry read with {@link parseKeySite}, duplicates removed, order kept.
 * Entries that are not a site come back in `invalid`, as typed, so the screen can name them.
 */
export function normalizeKeySites(raw: readonly string[]): { sites: string[]; invalid: string[] } {
	const sites: string[] = []
	const invalid: string[] = []
	for (const entry of raw) {
		if (entry.trim().length === 0) continue
		const parsed = parseKeySite(entry)
		if (parsed.kind === 'invalid') {
			invalid.push(entry.trim())
			continue
		}
		if (!sites.includes(parsed.stored)) sites.push(parsed.stored)
	}
	return { sites, invalid }
}

/**
 * Sites for a key that belongs to a service the key scanner recognised when it was pasted in
 * chat. Keyed by the provider id stored on the saved key. A provider not listed here (a key pasted
 * in the Keychain, or an OpenAI-style key that could be OpenAI or another service) has no default
 * and is marked "needs sites" until the owner fills it in.
 */
export const DEFAULT_KEY_SITES: Readonly<Record<string, readonly string[]>> = {
	stripe: ['api.stripe.com'],
	cloudflare: ['api.cloudflare.com'],
	github: ['api.github.com', 'github.com'],
	slack: ['slack.com'],
}

/** What the owner set on the saved key's config row. Anything else in the row is ignored. */
export interface KeySitesConfig {
	allowed_sites?: unknown
	site_substitution?: unknown
}

/** Where a key is allowed to go, and how it is placed in the call. */
export type KeySiteStatus =
	| {
			status: 'sites'
			/** Host patterns the engine may swap the real key into, https only. */
			hosts: string[]
			source: 'owner' | 'default'
			query: boolean
			body: boolean
	  }
	| { status: 'needs_sites' }
	/** A site is plain http, which cannot be hidden: the key stays in the box as today. */
	| { status: 'plain_http'; sites: string[] }

function readSites(config: KeySitesConfig | null | undefined): string[] {
	const raw = config?.allowed_sites
	if (!Array.isArray(raw)) return []
	return normalizeKeySites(raw.filter((v): v is string => typeof v === 'string')).sites
}

function readSubstitution(config: KeySitesConfig | null | undefined): {
	query: boolean
	body: boolean
} {
	const raw = config?.site_substitution
	const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
	return { query: o.query === true, body: o.body === true }
}

/**
 * Where a saved key may go. The owner's list wins; with none, a key from a recognised service
 * gets that service's sites; otherwise it needs sites. One plain-http site is enough to leave the
 * key as it is today, because the engine would not swap it there.
 */
export function resolveKeySites(
	provider: string | null | undefined,
	config: KeySitesConfig | null | undefined,
): KeySiteStatus {
	const owner = readSites(config)
	const fallback = provider ? (DEFAULT_KEY_SITES[provider] ?? []) : []
	const source: 'owner' | 'default' = owner.length > 0 ? 'owner' : 'default'
	const sites = owner.length > 0 ? owner : [...fallback]
	if (sites.length === 0) return { status: 'needs_sites' }
	if (sites.some((s) => s.startsWith('http://'))) return { status: 'plain_http', sites }
	return { status: 'sites', hosts: sites, source, ...readSubstitution(config) }
}
