/**
 * The browser reader (Crawl4AI), used only for script-heavy pages. What we ask of it is fixed
 * here and nothing from a tool call is copied in. Stealth mode and proxy rotation are never
 * asked for (the server refuses proxy settings in a request, and its own browser settings must
 * keep them off), and robots.txt is always checked. It follows redirects on its own, so the
 * address it ended on is checked by the caller before anything it returned is used.
 */

export interface CrawlRequest {
	urls: string[]
	crawler_config: {
		type: 'CrawlerRunConfig'
		params: { cache_mode: 'bypass'; check_robots_txt: true; stream: false }
	}
}

export function buildCrawlRequest(url: string): CrawlRequest {
	return {
		urls: [url],
		crawler_config: {
			type: 'CrawlerRunConfig',
			params: { cache_mode: 'bypass', check_robots_txt: true, stream: false },
		},
	}
}

export interface Rendered {
	html: string
	markdown: string
	/** Every address the browser reports having reached, to be checked before use. */
	seen: string[]
}

const MAX_HTML = 5_000_000

/** Reads the first result of a crawl answer. A failed crawl, or one robots.txt stopped, is null. */
export function parseCrawlResponse(data: unknown): Rendered | null {
	const root = data as { results?: unknown[] } | null
	const first = (Array.isArray(root?.results) ? root.results[0] : root) as {
		success?: boolean
		url?: string
		redirected_url?: string
		html?: string
		markdown?: string | { fit_markdown?: string; raw_markdown?: string }
	} | null
	if (!first || first.success === false) return null
	const md =
		typeof first.markdown === 'string'
			? first.markdown
			: first.markdown?.fit_markdown || first.markdown?.raw_markdown || ''
	const html = typeof first.html === 'string' ? first.html.slice(0, MAX_HTML) : ''
	if (!md && !html) return null
	const seen = [first.redirected_url, first.url].filter(
		(u): u is string => typeof u === 'string' && u.length > 0,
	)
	return { html, markdown: md, seen }
}
