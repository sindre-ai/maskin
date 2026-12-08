/**
 * The two social sites, read logged out and nothing more. LinkedIn gives name, headline,
 * location and first job. Facebook gives Page name, likes and followers. Whole pages are never
 * returned. Parsers read what a public page shows, so they need a repair when the sites change.
 */

import { parseHTML } from 'linkedom'
import type { Doc } from './dom.js'
import type { Site } from './limiter.js'

export function socialSite(url: URL): Site | null {
	const host = url.hostname.toLowerCase()
	if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) return 'linkedin'
	if (host === 'facebook.com' || host.endsWith('.facebook.com') || host === 'fb.com') {
		return 'facebook'
	}
	return null
}

const FACEBOOK_NOT_PAGES = new Set([
	'login',
	'login.php',
	'groups',
	'events',
	'marketplace',
	'watch',
	'photo',
	'photo.php',
	'photos',
	'share',
	'sharer',
	'sharer.php',
	'story.php',
	'permalink.php',
	'reel',
	'reels',
	'hashtag',
	'search',
	'stories',
	'dialog',
	'plugins',
	'profile.php',
	'friends',
	'gaming',
	'help',
	'policies',
])

/** Returns why the address is out of scope, or null when it is a public profile or Page. */
export function socialScopeProblem(site: Site, url: URL): string | null {
	const segments = url.pathname.split('/').filter(Boolean)
	if (site === 'linkedin') {
		const ok = (segments[0] === 'in' || segments[0] === 'company') && segments.length >= 2
		return ok
			? null
			: 'Only public LinkedIn profile (/in/) and company (/company/) pages can be read'
	}
	const first = (segments[0] ?? '').toLowerCase()
	const single = segments.length === 1 && !FACEBOOK_NOT_PAGES.has(first)
	const about = segments.length === 2 && segments[1] === 'about' && !FACEBOOK_NOT_PAGES.has(first)
	const pages = first === 'pages' && segments.length >= 2
	return single || about || pages
		? null
		: 'Only public Facebook Page addresses can be read, not posts, groups, events or people'
}

export interface LinkedInFields {
	name: string | null
	headline: string | null
	location: string | null
	first_job: string | null
}

export interface FacebookFields {
	name: string | null
	likes: number | null
	followers: number | null
}

export type SocialFields = LinkedInFields | FacebookFields

function metaContent(doc: Doc, key: string): string {
	const el =
		doc.querySelector(`meta[property="${key}"]`) ?? doc.querySelector(`meta[name="${key}"]`)
	return (el?.getAttribute('content') ?? '').trim()
}

function jsonLdObjects(doc: Doc): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = []
	const visit = (node: unknown) => {
		if (Array.isArray(node)) return node.forEach(visit)
		if (node && typeof node === 'object') {
			out.push(node as Record<string, unknown>)
			visit((node as Record<string, unknown>)['@graph'])
		}
	}
	for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
		try {
			visit(JSON.parse(script.textContent ?? ''))
		} catch {
			// A broken block is skipped.
		}
	}
	return out
}

function text(value: unknown): string | null {
	if (typeof value === 'string') return value.trim() || null
	if (Array.isArray(value)) return text(value[0])
	if (value && typeof value === 'object') return text((value as Record<string, unknown>).name)
	return null
}

function clip(value: string | null, max = 200): string | null {
	return value ? value.slice(0, max) : null
}

export function parseLinkedIn(html: string): LinkedInFields | null {
	const { document: doc } = parseHTML(html)
	const person = jsonLdObjects(doc).find((o) => /Person|Organization/.test(String(o['@type'])))
	const ogTitle = metaContent(doc, 'og:title').replace(/\s*\|\s*LinkedIn\s*$/i, '')
	const [titleName, ...titleRest] = ogTitle.split(/\s+-\s+/)
	const description = metaContent(doc, 'og:description') || metaContent(doc, 'description')

	const name = text(person?.name) ?? (titleName?.trim() || null)
	if (!name || /^(sign up|sign in|log ?in|linkedin|join linkedin)/i.test(name)) return null

	const jobTitle = text(person?.jobTitle)
	const employer = text(person?.worksFor)
	const address = person?.address as Record<string, unknown> | string | undefined
	const location =
		(typeof address === 'string' ? address : text(address?.addressLocality)) ??
		description.match(/Location:\s*([^·|]+)/i)?.[1]?.trim() ??
		null
	const experience = description.match(/Experience:\s*([^·|]+)/i)?.[1]?.trim() ?? null
	const headline = titleRest.join(' - ').trim() || jobTitle
	const firstJob = jobTitle && employer ? `${jobTitle} at ${employer}` : (experience ?? jobTitle)

	return {
		name: clip(name),
		headline: clip(headline || null),
		location: clip(location),
		first_job: clip(firstJob),
	}
}

export function parseCount(raw: string): number | null {
	const match = raw.trim().match(/^([\d][\d.,\s]*)\s*([KkMm])?$/)
	if (!match) return null
	const digits = (match[1] as string).trim()
	const suffix = match[2]?.toLowerCase()
	if (suffix) {
		const value = Number.parseFloat(digits.replace(',', '.'))
		return Number.isNaN(value) ? null : Math.round(value * (suffix === 'k' ? 1_000 : 1_000_000))
	}
	const value = Number.parseInt(digits.replace(/[.,\s]/g, ''), 10)
	return Number.isNaN(value) ? null : value
}

export function parseFacebook(html: string): FacebookFields | null {
	const { document: doc } = parseHTML(html)
	const name = metaContent(doc, 'og:title')
		.replace(/\s*[|-]\s*Facebook\s*$/i, '')
		.replace(/\s*[-|]\s*Home\s*$/i, '')
		.trim()
	if (!name || /^(log in|facebook|log into facebook|sign up)/i.test(name)) return null
	const description = metaContent(doc, 'og:description') || metaContent(doc, 'description')
	const likes = description.match(/([\d][\d.,]*\s*[KkMm]?)\s+likes?/i)?.[1]
	const followers = description.match(/([\d][\d.,]*\s*[KkMm]?)\s+followers?/i)?.[1]
	return {
		name: clip(name),
		likes: likes ? parseCount(likes) : null,
		followers: followers ? parseCount(followers) : null,
	}
}

export function parseSocial(site: Site, html: string): SocialFields | null {
	return site === 'linkedin' ? parseLinkedIn(html) : parseFacebook(html)
}

const WALL_PATHS = /\/(authwall|login|signin|checkpoint|uas\/login|recover)\b|login\.php/i

/** A sign-in wall, captcha or block for a social address. Returns the reason or null. */
export function socialWallReason(status: number, finalUrl: URL): string | null {
	if (status === 401 || status === 403 || status === 429 || status === 999) {
		return `The site answered ${status} to a logged out read`
	}
	if (WALL_PATHS.test(finalUrl.pathname)) return 'The site sent the reader to a sign-in page'
	return null
}
