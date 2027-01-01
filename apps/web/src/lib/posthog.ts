import { featureAreaForEvent } from '@maskin/shared'
import posthog, { type CaptureOptions } from 'posthog-js'
import { getUiLanguage } from './ui-language'

const DEFAULT_HOST = 'https://eu.i.posthog.com'

let initialized = false

const AUTHORIZE_PATH = '/oauth/authorize'

function scrubUrl(raw: unknown): unknown {
	if (typeof raw !== 'string') return raw
	try {
		const url = new URL(raw)
		if (url.pathname === AUTHORIZE_PATH) return `${url.origin}${url.pathname}`
		// The login detour carries the whole authorize address in its redirect parameter.
		if (url.searchParams.get('redirect')?.startsWith(AUTHORIZE_PATH)) {
			url.searchParams.delete('redirect')
			return url.toString()
		}
	} catch {
		// Not a URL: leave it.
	}
	return raw
}

// Every place posthog-js puts a page address or referrer: the page view itself, the session entry
// (`$session_entry_*`), and the first-visit and session-entry person properties in `$set` / `$set_once`.
const URL_KEYS = [
	'$current_url',
	'$referrer',
	'$session_entry_url',
	'$session_entry_referrer',
	'$initial_current_url',
	'$initial_referrer',
]

function scrubBag(bag: unknown): void {
	if (!bag || typeof bag !== 'object') return
	const record = bag as Record<string, unknown>
	for (const key of URL_KEYS) {
		if (key in record) record[key] = scrubUrl(record[key])
	}
}

/**
 * The consent page's address holds the sign-in request (state, code challenge, return address), which must
 * not leave the browser. Drops the query string from every page URL and referrer an event carries when it is
 * the consent page, or the login detour to it.
 */
export function scrubAuthorizeUrls<
	T extends {
		properties?: Record<string, unknown>
		$set?: Record<string, unknown>
		$set_once?: Record<string, unknown>
	} | null,
>(event: T): T {
	if (!event) return event
	const props = event.properties
	scrubBag(props)
	scrubBag(props?.$set)
	scrubBag(props?.$set_once)
	scrubBag(event.$set)
	scrubBag(event.$set_once)
	return event
}

// Which half of maskin.io an event came from: the public pages (home, docs, marketplace, sign-in and
// sign-up) or the signed-in app. They share one host and one PostHog project, so the path decides.
// The app is a workspace id first (/<workspace id>/chats and so on) or one of the signed-in routes
// below. Everything else is public, including login and signup. Dashboards derive the same split
// from $pathname for events captured before this property existed (see the tracking plan page).
export type SiteArea = 'landing' | 'app'

const WORKSPACE_PATH = /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\/|$)/i
const APP_PATH = /^\/(workspaces|start-trial|invite|oauth|connect|tv|prototypes)(\/|$)/

export function siteAreaForPath(pathname: string): SiteArea {
	return WORKSPACE_PATH.test(pathname) || APP_PATH.test(pathname) ? 'app' : 'landing'
}

// The path the event happened on: the one posthog-js stamped on it, else the page's own.
function eventPathname(properties: Record<string, unknown>): string {
	const stamped = properties.$pathname
	if (typeof stamped === 'string') return stamped
	return typeof window === 'undefined' ? '/' : window.location.pathname
}

// Every web event says where it came from and who acted. The web is only ever
// used by a signed-in or signing-up person, so an event with no actor_type yet
// (pageviews before the workspace mounts, sign-up events) is a human's. The
// workspace mount registers the real actor_type, which wins. The same goes for
// internal (the workspace is one of ours) and paying (it has an active paid
// plan): plain booleans that read false until the workspace mount registers them.
// Every event carries ui_language, the language the interface showed.
//
// An event that belongs to a product area also carries feature_area (the shared
// list in @maskin/shared, the same one the server and the iPhone app use). A value
// the caller set wins.
export function withSharedProperties<
	T extends { event?: string; properties?: Record<string, unknown> },
>(event: T | null): T | null {
	if (!event) return event
	const properties = event.properties ?? {}
	const area = event.event ? featureAreaForEvent(event.event) : undefined
	return {
		...event,
		properties: {
			actor_type: 'human',
			internal: false,
			paying: false,
			// Which language the person saw ('da' or 'en'); a caller that already set it wins.
			ui_language: getUiLanguage(),
			...(area ? { feature_area: area } : {}),
			...properties,
			// Always the browser, except an answer that came from a link in the daily mail, which
			// says so (see cameFromEmail in analytics.ts). No other value gets through.
			surface: properties.surface === 'email' ? 'email' : 'web',
			site_area: siteAreaForPath(eventPathname(properties)),
		},
	} as T
}

// What posthog-js runs on every event before it leaves the browser.
export function beforeSend<
	T extends {
		properties?: Record<string, unknown>
		$set?: Record<string, unknown>
		$set_once?: Record<string, unknown>
	},
>(event: T | null): T | null {
	return scrubAuthorizeUrls(withSharedProperties(event))
}

export function initPosthog(): void {
	if (initialized) return
	const key = import.meta.env.VITE_POSTHOG_KEY
	if (!key) return
	try {
		posthog.init(key, {
			api_host: import.meta.env.VITE_POSTHOG_HOST ?? DEFAULT_HOST,
			person_profiles: 'identified_only',
			capture_pageview: true,
			// Page-leave events were a share of the browser volume with no question
			// behind them. Web vitals (LCP and INP only) are back on purpose for the
			// app redesign speed check; network timing stays off.
			capture_pageleave: false,
			capture_performance: {
				network_timing: false,
				web_vitals: true,
				web_vitals_allowed_metrics: ['LCP', 'INP'],
			},
			autocapture: false,
			// Unhandled errors and rejections reach PostHog error tracking as $exception. The SDK
			// default is off, which is why none ever arrived. Console errors stay off: they are
			// noisy and Faro and Sentry already cover the browser's JS errors.
			capture_exceptions: {
				capture_unhandled_errors: true,
				capture_unhandled_rejections: true,
				capture_console_errors: false,
			},
			before_send: beforeSend,
		})
		initialized = true
	} catch {
		// Analytics must never break the UI.
	}
}

export function isPosthogReady(): boolean {
	return initialized
}

// Always attempt posthog.capture — do not gate on the module-local `initialized`
// flag. posthog-js safely handles a capture() called before init (it queues the
// event and flushes on init), and gating on our own flag has been the source of
// silent event drops in production: if `initPosthog()` runs but the flag isn't
// yet visible to a caller in another module realm (HMR reload, dev-server race,
// lazy re-import), the event goes to `console.info` and never reaches PostHog.
// The `try/catch` still keeps analytics from breaking the UI.
export function capture(
	name: string,
	props: Record<string, unknown>,
	options?: CaptureOptions,
): void {
	try {
		// Only pass the third arg when set — passing an explicit `undefined`
		// keeps the arity visible to `toHaveBeenCalledWith` matchers in the
		// tests, breaking every capture spec that predates options support.
		if (options) {
			posthog.capture(name, props, options)
		} else {
			posthog.capture(name, props)
		}
	} catch (err) {
		console.error('[posthog] capture failed', name, err)
	}
}

export interface WorkspaceSuperProperties {
	workspace_id: string
	actor_id: string
	actor_type: string
	// True when the person is on our own team. A plain boolean, never a name or email.
	is_team: boolean
	// True when the workspace is one of ours, and when it has an active paid plan.
	internal: boolean
	paying: boolean
}

// Pins the Synthesizer's join keys onto every subsequent capture call —
// see Magnus's property-contract addition to the bet's ADR.
export function registerWorkspaceProperties(props: WorkspaceSuperProperties): void {
	if (!initialized) return
	try {
		posthog.register(props)
	} catch {
		// Analytics must never break the UI.
	}
}

// Ties every event from this browser to one `workspace` group, so per-workspace
// funnels and retention read off a single group instead of the workspace_id
// super property. Only the id and created date go up: the workspace name is
// never sent, so the anonymise setting needs no branch here. Call it after
// setCapturingEnabled so an opted-out workspace sends nothing.
export function setWorkspaceGroup(workspaceId: string, createdAt?: string | null): void {
	if (!initialized) return
	try {
		const properties: Record<string, string> = { workspace_id: workspaceId }
		if (createdAt) properties.created_at = createdAt
		posthog.group('workspace', workspaceId, properties)
	} catch {
		// Analytics must never break the UI.
	}
}

// Mirrors the Privacy & data toggle. When users turn share-usage off we
// route through PostHog's opt_out so the queued events never leave the
// browser; turning it back on flushes the standard opt_in path.
export function setCapturingEnabled(enabled: boolean): void {
	if (!initialized) return
	try {
		if (enabled) {
			posthog.opt_in_capturing()
		} else {
			posthog.opt_out_capturing()
		}
	} catch {
		// Analytics must never break the UI.
	}
}

// SHA-256 hash used when the workspace is anonymised. Returns the raw actor id
// when Web Crypto isn't available (legacy browsers, jsdom without `subtle`) so
// the caller still produces a usable distinct_id — better than silently
// dropping identification.
export async function hashDistinctId(value: string): Promise<string> {
	const subtle = globalThis.crypto?.subtle
	if (!subtle) return value
	const bytes = new TextEncoder().encode(value)
	const digest = await subtle.digest('SHA-256', bytes)
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('')
}

export interface IdentifiedPerson {
	name?: string | null
	email?: string | null
	// Where the person came from, set once on sign-up. A channel label, not an identifier.
	signupSource?: string | null
}

// What posthog-js stored in the browser on the person's first visit: the campaign tag and the site
// that sent them. The marketing site and the app share a host and a project key, so a visit that began
// on the home page is still here when the person reaches the sign-up page.
export interface FirstTouch {
	utmSource?: unknown
	referringDomain?: unknown
}

export function firstTouchFromPosthog(): FirstTouch {
	try {
		const initial = posthog.persistence?.get_initial_props() ?? {}
		return {
			utmSource: initial.$initial_utm_source,
			referringDomain: initial.$initial_referring_domain,
		}
	} catch {
		return {}
	}
}

function cleanSourceTag(value: unknown): string {
	return (typeof value === 'string' ? value : '')
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]/g, '')
		.slice(0, 60)
}

// The campaign tag (one lower-case name per marketplace, or linkedin, internal, outbound) a visit came in
// with: the utm_source on this page, else the one saved from the first visit. Empty when there is none.
export function utmSourceFrom(search: string, firstTouch: FirstTouch = {}): string {
	return (
		cleanSourceTag(new URLSearchParams(search).get('utm_source') ?? '') ||
		cleanSourceTag(firstTouch.utmSource)
	)
}

// The utm_source property for the sign-up events. Left out when the visit had no tag, never an empty
// string, so an untagged sign-up reads the same as before.
export function utmSourceProps(): { utm_source?: string } {
	const utmSource = utmSourceFrom(window.location.search, firstTouchFromPosthog())
	return utmSource ? { utm_source: utmSource } : {}
}

// The channel a sign-up came from: the utm_source on the page, else the one from the first visit, else
// the site that sent the person (this page's referrer, then the first visit's), else direct. Lower case,
// short, and only letters, digits and . _ - so a crafted link cannot put free text on a person.
export function signupSourceFrom(
	search: string,
	referrer: string,
	ownHost: string,
	firstTouch: FirstTouch = {},
): string {
	const clean = cleanSourceTag
	const own = clean(ownHost.replace(/^www\./, ''))
	const outside = (host: unknown) => {
		const value = clean(typeof host === 'string' ? host.replace(/^www\./, '') : '')
		return value && value !== own ? value : ''
	}
	const utm = utmSourceFrom(search, firstTouch)
	if (utm) return utm
	let pageHost = ''
	try {
		pageHost = new URL(referrer).hostname
	} catch {
		// No referrer, or one that is not a URL.
	}
	// PostHog writes $direct when the first visit had no referrer: that is not a site.
	return outside(pageHost) || outside(firstTouch.referringDomain) || 'direct'
}

// Identify the actor for analytics, applying the workspace's anonymise pref.
// When anonymised, the distinct_id sent to PostHog is SHA-256(actor.id) so the
// raw actor id never leaves the browser; the Synthesizer's joins still resolve
// because they key off `actor_id` registered as a super property, not
// `$distinct_id` (per the bet's property-contract decision). The optional
// `person` name/email become PostHog person properties so people show up as
// themselves instead of an id — dropped when anonymised, for the same reason
// the id is hashed.
export async function identifyForWorkspace(
	actorId: string,
	anonymize: boolean,
	person?: IdentifiedPerson,
): Promise<void> {
	if (!initialized) return
	try {
		const distinctId = anonymize ? await hashDistinctId(actorId) : actorId
		const properties: Record<string, string> = {}
		if (!anonymize) {
			if (person?.email) properties.email = person.email
			if (person?.name) properties.name = person.name
		}
		// Only pass the second arg when there is something to set — keeps the
		// single-arg call shape the existing identify specs assert on.
		if (person?.signupSource) {
			posthog.identify(distinctId, properties, { signup_source: person.signupSource })
		} else if (Object.keys(properties).length > 0) {
			posthog.identify(distinctId, properties)
		} else {
			posthog.identify(distinctId)
		}
	} catch {
		// Analytics must never break the UI.
	}
}

// Called on sign-out so the next person on this browser starts from a fresh
// anonymous id instead of inheriting the previous user's identity.
export function resetPosthogIdentity(): void {
	if (!initialized) return
	try {
		posthog.reset()
	} catch {
		// Analytics must never break the UI.
	}
}

// Test-only — lets the analytics test suite simulate the post-init state.
export function __setInitializedForTesting(value: boolean): void {
	initialized = value
}
