import assert from 'node:assert/strict'
import { test } from 'node:test'
import { eventProperties } from '../events.js'
import { RefusedError } from '../guard.js'
import { FACEBOOK_PAGE, LINKEDIN_PAGE, PDF, WALL_PAGE, html, redirect, rig } from './helpers.js'

type Result = Record<string, unknown> & { fields?: Record<string, unknown>[] }
const asResult = (value: unknown) => value as Result

const SNAPSHOT = '20251105120000'
const archiveLookup = (original: string) =>
	`https://archive.org/wayback/available?url=${encodeURIComponent(original)}`
const snapshotRoutes = (original: string, page: ReturnType<typeof html>) => ({
	[archiveLookup(original)]: {
		status: 200,
		headers: { 'content-type': 'application/json' },
		body: new TextEncoder().encode(
			JSON.stringify({
				archived_snapshots: {
					closest: {
						available: true,
						status: '200',
						timestamp: SNAPSHOT,
						url: `http://web.archive.org/web/${SNAPSHOT}/${original}`,
					},
				},
			}),
		),
	},
	[`https://web.archive.org/web/${SNAPSHOT}/${original}`]: page,
})

test('search returns title, link, snippet, engine and fetched_on', async () => {
	const seenUrls: string[] = []
	const r = rig(
		{},
		{
			env: { SEARXNG_URL: 'http://searxng:8080' },
			http: (async (url: string) => {
				seenUrls.push(String(url))
				return Response.json({
					results: [
						{ title: 'A', url: 'https://a.example/', content: 'about a', engine: 'duckduckgo' },
						{ title: 'B', url: 'javascript:alert(1)', content: 'bad' },
						{ title: 'D', url: 'http:///go/v1/abc', content: 'no host' },
						{
							title: 'C',
							url: 'https://c.example/',
							content: 'about c',
							engines: ['bing', 'brave'],
						},
					],
				})
			}) as typeof fetch,
		},
	)
	const { result, outcome } = await r.web.search({ query: 'acme denmark' })
	const out = asResult(result) as unknown as {
		results: Record<string, string>[]
		fetched_on: string
	}
	assert.equal(out.results.length, 2)
	assert.deepEqual(out.results[0], {
		title: 'A',
		link: 'https://a.example/',
		snippet: 'about a',
		engine: 'duckduckgo',
		fetched_on: '2026-12-01T10:00:00.000Z',
	})
	assert.equal(out.results[1]?.engine, 'bing, brave')
	assert.match(seenUrls[0] ?? '', /\/search\?q=acme\+denmark&format=json$/)
	assert.deepEqual(outcome, { call: 'search', kind: 'search', ok: true, blocked: false })
})

const searxRig = (
	results: Record<string, unknown>[],
	seenUrls: string[] = [],
): ReturnType<typeof rig> =>
	rig(
		{},
		{
			env: { SEARXNG_URL: 'http://searxng:8080' },
			http: (async (url: string) => {
				seenUrls.push(String(url))
				return Response.json({ results })
			}) as typeof fetch,
		},
	)

test('search without the new inputs sends the same request and returns the same shape', async () => {
	const seenUrls: string[] = []
	const r = searxRig(
		[
			{
				title: 'A',
				url: 'https://a.example/',
				content: 'x',
				engine: 'bing',
				publishedDate: '2026-11-30',
			},
		],
		seenUrls,
	)
	const { result } = await r.web.search({ query: 'acme' })
	const out = asResult(result)
	assert.deepEqual(Object.keys(out).sort(), ['count', 'fetched_on', 'query', 'results'])
	assert.deepEqual(Object.keys((out.results as object[])[0] ?? {}).sort(), [
		'engine',
		'fetched_on',
		'link',
		'snippet',
		'title',
	])
	assert.match(seenUrls[0] ?? '', /\/search\?q=acme&format=json$/)
})

test('search passes time_range to the search backend and shows published dates', async () => {
	const seenUrls: string[] = []
	const r = searxRig(
		[
			{
				title: 'A',
				url: 'https://a.example/',
				content: 'x',
				engine: 'bing',
				publishedDate: '2026-11-30',
			},
			{ title: 'B', url: 'https://b.example/', content: 'y', engine: 'brave' },
		],
		seenUrls,
	)
	const { result } = await r.web.search({ query: 'acme', time_range: 'week' })
	const out = asResult(result) as unknown as {
		time_range: string
		results: Record<string, string>[]
	}
	assert.match(seenUrls[0] ?? '', /\/search\?q=acme&format=json&time_range=week$/)
	assert.equal(out.time_range, 'week')
	assert.equal(out.results[0]?.published_on, '2026-11-30')
	assert.equal('published_on' in (out.results[1] ?? {}), false)
})

test('search refuses a time_range outside day, week, month, year before any request', async () => {
	const r = searxRig([])
	await assert.rejects(
		() => r.web.search({ query: 'acme', time_range: 'decade' }),
		/time_range must be one of/,
	)
	assert.equal(r.httpCalls.length, 0)
})

test('search with sites asks for those sites and drops results from anywhere else', async () => {
	const seenUrls: string[] = []
	const r = searxRig(
		[
			{ title: 'A', url: 'https://www.gov.uk/a', content: '', engine: 'bing' },
			{ title: 'B', url: 'https://evil-gov.uk/b', content: '', engine: 'bing' },
			{ title: 'C', url: 'https://news.bbc.co.uk/c', content: '', engine: 'bing' },
			{ title: 'D', url: 'https://other.example/d', content: '', engine: 'bing' },
		],
		seenUrls,
	)
	const { result } = await r.web.search({
		query: 'tax rules',
		sites: ['GOV.uk', 'www.bbc.co.uk', 'gov.uk'],
	})
	const out = asResult(result) as unknown as { sites: string[]; results: Record<string, string>[] }
	const q = new URL(seenUrls[0] ?? '').searchParams.get('q')
	assert.equal(q, '(site:gov.uk OR site:bbc.co.uk) tax rules')
	assert.deepEqual(out.sites, ['gov.uk', 'bbc.co.uk'])
	assert.deepEqual(
		out.results.map((x) => x.link),
		['https://www.gov.uk/a', 'https://news.bbc.co.uk/c'],
	)
})

test('search drops results whose link is malformed', async () => {
	const r = rig(
		{},
		{
			env: { SEARXNG_URL: 'http://searxng:8080' },
			http: (async () =>
				Response.json({
					results: [
						{ title: 'bad', url: 'http:///go/v1/abc', content: 'x' },
						{ title: 'bad2', url: 'javascript:alert(1)', content: 'x' },
						{ title: 'ok', url: 'https://virk.dk/', content: 'x' },
					],
				})) as typeof fetch,
		},
	)
	const { result } = await r.web.search({ query: 'acme' })
	const out = asResult(result) as unknown as {
		results: { link: string }[]
		dropped_broken_links: number
	}
	assert.deepEqual(
		out.results.map((x) => x.link),
		['https://virk.dk/'],
	)
	assert.equal(out.dropped_broken_links, 2)
})

test('search asks for Danish when the query is Danish, or when language is given', async () => {
	const seenUrls: string[] = []
	const r = rig(
		{},
		{
			env: { SEARXNG_URL: 'http://searxng:8080' },
			http: (async (url: string) => {
				seenUrls.push(String(url))
				return Response.json({ results: [] })
			}) as typeof fetch,
		},
	)
	await r.web.search({ query: 'CVR virksomheder i Århus' })
	await r.web.search({ query: 'acme', language: 'sv' })
	await r.web.search({ query: 'acme' })
	assert.equal(new URL(seenUrls[0] ?? '').searchParams.get('language'), 'da')
	assert.equal(new URL(seenUrls[1] ?? '').searchParams.get('language'), 'sv')
	assert.equal(new URL(seenUrls[2] ?? '').searchParams.has('language'), false)
	await assert.rejects(() => r.web.search({ query: 'x', language: 'da&x=1' }), /language must be/)
})

test('search with one site uses a plain site filter', async () => {
	const seenUrls: string[] = []
	const r = searxRig([], seenUrls)
	await r.web.search({ query: 'pricing', sites: ['example.com'] })
	assert.equal(new URL(seenUrls[0] ?? '').searchParams.get('q'), 'site:example.com pricing')
})

test('search refuses sites that are not plain domain names before any request', async () => {
	const r = searxRig([])
	for (const bad of [
		'https://example.com/a',
		'example.com OR site:evil.com',
		'localhost',
		'a b.com',
		'',
	]) {
		await assert.rejects(
			() => r.web.search({ query: 'x', sites: [bad] }),
			/sites must be plain domain names/,
			bad,
		)
	}
	await assert.rejects(() => r.web.search({ query: 'x', sites: [] }), /1 to 10 domain names/)
	await assert.rejects(
		() => r.web.search({ query: 'x', sites: Array.from({ length: 11 }, (_, i) => `a${i}.com`) }),
		/1 to 10 domain names/,
	)
	assert.equal(r.httpCalls.length, 0)
})

test('search says blocked when every engine failed', async () => {
	const r = rig(
		{},
		{
			env: { SEARXNG_URL: 'http://searxng:8080' },
			http: (async () =>
				Response.json({
					results: [],
					unresponsive_engines: [['google', 'CAPTCHA']],
				})) as typeof fetch,
		},
	)
	const { result, outcome } = await r.web.search({ query: 'x' })
	assert.equal(asResult(result).blocked, true)
	assert.equal(outcome.ok, false)
	assert.equal(outcome.blocked, true)
	assert.equal(outcome.reason, 'challenge')
})

test('search that every engine refused names the reason, and one that merely found nothing has none', async () => {
	const answer = (unresponsive: [string, string][]) =>
		rig(
			{},
			{
				env: { SEARXNG_URL: 'http://searxng:8080' },
				http: (async () =>
					Response.json({ results: [], unresponsive_engines: unresponsive })) as typeof fetch,
			},
		)
	const limited = await answer([['duckduckgo', 'too many requests']]).web.search({ query: 'x' })
	assert.equal(limited.outcome.reason, 'rate_limit')
	assert.equal(limited.outcome.blocked, true)
	const suspended = await answer([['bing', 'Suspended']]).web.search({ query: 'x' })
	assert.equal(suspended.outcome.reason, 'engine_suspended')
	assert.equal(suspended.outcome.blocked, true)
	const nothing = await answer([]).web.search({ query: 'x' })
	assert.equal(nothing.outcome.blocked, false)
	assert.equal(nothing.outcome.ok, true)
	assert.equal('reason' in nothing.outcome, false)
})

test('search where every engine timed out is a timeout, never blocked, and is retried once', async () => {
	let calls = 0
	const r = rig(
		{},
		{
			env: { SEARXNG_URL: 'http://searxng:8080' },
			http: (async () => {
				calls++
				return Response.json({
					results: [],
					unresponsive_engines: [
						['bing', 'timeout'],
						['brave', 'timeout'],
					],
				})
			}) as typeof fetch,
		},
	)
	const { result, outcome } = await r.web.search({ query: 'x' })
	assert.equal(calls, 2, 'one try and one retry, never more')
	assert.deepEqual(r.waits, [1000])
	assert.equal(outcome.ok, false)
	assert.equal(outcome.blocked, false)
	assert.equal(outcome.reason, 'timeout')
	assert.equal(outcome.enginesFailed, 2)
	const out = asResult(result)
	assert.equal(out.blocked, undefined)
	assert.equal(out.failed, true)
	assert.equal(out.reason, 'timeout')
	assert.match(String(out.note), /not a block/)
})

test('search where an engine refused is blocked and is never retried', async () => {
	let calls = 0
	const r = rig(
		{},
		{
			env: { SEARXNG_URL: 'http://searxng:8080' },
			http: (async () => {
				calls++
				return Response.json({
					results: [],
					unresponsive_engines: [
						['bing', 'timeout'],
						['ddg', 'CAPTCHA'],
					],
				})
			}) as typeof fetch,
		},
	)
	const { result, outcome } = await r.web.search({ query: 'x' })
	assert.equal(calls, 1)
	assert.deepEqual(r.waits, [])
	assert.equal(outcome.blocked, true)
	assert.equal(outcome.reason, 'challenge')
	assert.equal(asResult(result).blocked, true)
})

test('a partial search failure is reported on the answer and on the event, with words only', async () => {
	const r = rig(
		{},
		{
			env: { SEARXNG_URL: 'http://searxng:8080' },
			http: (async () =>
				Response.json({
					results: [{ title: 'A', url: 'https://a.example/', content: 'a', engine: 'brave' }],
					unresponsive_engines: [
						['duckduckgo', 'CAPTCHA'],
						['bing', 'timeout'],
					],
				})) as typeof fetch,
		},
	)
	const { result, outcome } = await r.web.search({ query: 'acme' })
	const out = asResult(result) as unknown as {
		partial: boolean
		unresponsive_engines: { engine: string; reason: string }[]
	}
	assert.equal(out.partial, true)
	assert.deepEqual(
		out.unresponsive_engines.map((e) => [e.engine, e.reason]),
		[
			['duckduckgo', 'challenge'],
			['bing', 'timeout'],
		],
	)
	assert.equal(outcome.ok, true)
	assert.equal(outcome.blocked, false)
	assert.equal(outcome.reason, undefined)
	assert.equal(outcome.enginesFailed, 2)
	assert.equal(outcome.engineReason, 'challenge')
	const sent = JSON.stringify(eventProperties(outcome, {}))
	assert.doesNotMatch(sent, /acme|duckduckgo|a\.example/)
	assert.match(sent, /"engines_failed":2/)
})

test('search without a search server says it is not available yet and calls nothing', async () => {
	const r = rig({})
	await assert.rejects(() => r.web.search({ query: 'acme' }), /Search is not available yet/)
	assert.equal(r.httpCalls.length, 0)
})

test('read returns clean text with url, fetched_on and kind', async () => {
	const r = rig({
		'https://example.com/a': html(
			'<html><head><title>Hello page</title></head><body><nav>menu</nav><article><h1>Hello</h1><p>Some real text about things.</p></article></body></html>',
		),
	})
	const { result, outcome } = await r.web.read({ url: 'https://example.com/a' })
	const out = asResult(result)
	assert.equal(out.url, 'https://example.com/a')
	assert.equal(out.kind, 'page')
	assert.equal(out.fetched_on, '2026-12-01T10:00:00.000Z')
	assert.equal(out.title, 'Hello page')
	assert.match(String(out.text), /Some real text about things/)
	assert.deepEqual(outcome, {
		call: 'read',
		kind: 'page',
		site: undefined,
		ok: true,
		blocked: false,
		reader: 'plain',
		repeat: false,
	})
	assert.equal(out.reader, 'plain')
})

test('read turns a PDF into text and says kind pdf', async () => {
	const r = rig({
		'https://example.com/doc.pdf': {
			status: 200,
			headers: { 'content-type': 'application/pdf' },
			body: PDF,
		},
	})
	const { result } = await r.web.read({ url: 'https://example.com/doc.pdf' })
	assert.equal(asResult(result).kind, 'pdf')
	assert.match(String(asResult(result).text), /Hello PDF world/)
})

test('a script-heavy page falls back to the browser reader when one is set', async () => {
	const calls: string[] = []
	const r = rig(
		{ 'https://spa.example/': html('<html><body><div id="app"></div></body></html>') },
		{
			env: { CRAWL4AI_URL: 'http://crawl4ai:11235' },
			http: (async (url: string) => {
				calls.push(String(url))
				return Response.json({
					results: [
						{
							success: true,
							url: 'https://spa.example/',
							html: '<html><body><p>Rendered by the browser reader</p></body></html>',
							markdown: { raw_markdown: 'Rendered by the browser reader' },
						},
					],
				})
			}) as typeof fetch,
		},
	)
	const { result, outcome } = await r.web.read({ url: 'https://spa.example/' })
	assert.equal(asResult(result).text, 'Rendered by the browser reader')
	assert.equal(asResult(result).reader, 'browser')
	assert.equal(outcome.reader, 'browser')
	assert.deepEqual(calls, ['http://crawl4ai:11235/crawl'])
})

test('LinkedIn returns name, headline, location and first job and nothing else', async () => {
	const r = rig({ 'https://www.linkedin.com/in/jane': html(LINKEDIN_PAGE) })
	const { result, outcome } = await r.web.read({ url: 'https://www.linkedin.com/in/jane' })
	const out = asResult(result)
	assert.equal(out.kind, 'social')
	assert.deepEqual(out.fields, {
		name: 'Jane Doe',
		headline: 'Sales Lead - Acme',
		location: 'Copenhagen, Denmark',
		first_job: 'Sales Lead at Acme',
	})
	assert.equal(JSON.stringify(out).includes('secret profile text'), false)
	assert.equal(outcome.site, 'linkedin')
})

test('Facebook returns Page name, likes and followers only', async () => {
	const r = rig({ 'https://www.facebook.com/acmeshop': html(FACEBOOK_PAGE) })
	const { result } = await r.web.read({ url: 'https://www.facebook.com/acmeshop' })
	assert.deepEqual(asResult(result).fields, { name: 'Acme Shop', likes: 12345, followers: 1200 })
	assert.equal(JSON.stringify(result).includes('posts and comments'), false)
})

test('posts, feeds, groups and people on the social sites are refused before any request', async () => {
	const r = rig({})
	for (const url of [
		'https://www.linkedin.com/feed/',
		'https://www.linkedin.com/posts/jane_123',
		'https://www.linkedin.com/search/results/people/?keywords=a',
		'https://www.facebook.com/groups/123',
		'https://www.facebook.com/acmeshop/posts/123',
		'https://www.facebook.com/profile.php?id=1',
	]) {
		await assert.rejects(() => r.web.read({ url }), RefusedError, url)
	}
	assert.equal(r.seen.length, 0)
})

test('a sign-in wall is blocked with its reason, the archive copy is labelled, and the site closes', async () => {
	const original = 'https://www.linkedin.com/in/wall'
	const r = rig({
		[original]: redirect('https://www.linkedin.com/authwall?trk=x'),
		'https://www.linkedin.com/authwall?trk=x': html(WALL_PAGE),
		...snapshotRoutes(original, html(LINKEDIN_PAGE)),
	})
	const { result, outcome } = await r.web.read({ url: original })
	const out = asResult(result)
	assert.equal(out.blocked, true)
	assert.match(String(out.blocked_reason), /sign-in/)
	assert.equal(out.kind, 'archive')
	assert.equal(out.fetched_on, '2025-11-05T12:00:00Z')
	assert.deepEqual(out.archive, {
		snapshot_date: '2025-11-05T12:00:00Z',
		snapshot_url: `https://web.archive.org/web/${SNAPSHOT}/${original}`,
	})
	assert.deepEqual(outcome, {
		call: 'read',
		kind: 'archive',
		site: 'linkedin',
		ok: false,
		blocked: true,
		reader: 'plain',
		reason: 'login_wall',
		repeat: false,
	})

	// The next LinkedIn read, even for another person, never reaches LinkedIn.
	const before = r.seen.filter((s) => s.url.hostname.endsWith('linkedin.com')).length
	const next = await r.web.read({ url: 'https://www.linkedin.com/in/someone-else' })
	assert.match(String(asResult(next.result).blocked_reason), /site_closed/)
	assert.equal(next.outcome.blocked, true)
	assert.equal(r.seen.filter((s) => s.url.hostname.endsWith('linkedin.com')).length, before)

	r.clock.now += 24 * 3_600_000 + 1000
	const reopened = await r.web.read({ url: 'https://www.linkedin.com/in/someone-else' })
	assert.match(String(asResult(reopened.result).blocked_reason), /sign-in|answered|no public/)
})

test('the 11th LinkedIn read in an hour is blocked without touching LinkedIn', async () => {
	const routes: Record<string, ReturnType<typeof html>> = {}
	for (let i = 0; i < 12; i++) routes[`https://www.linkedin.com/in/p${i}`] = html(LINKEDIN_PAGE)
	const r = rig(routes)
	for (let i = 0; i < 10; i++) {
		const { outcome } = await r.web.read({ url: `https://www.linkedin.com/in/p${i}` })
		assert.equal(outcome.ok, true, `read ${i}`)
	}
	const before = r.seen.length
	const { result, outcome } = await r.web.read({ url: 'https://www.linkedin.com/in/p10' })
	assert.match(String(asResult(result).blocked_reason), /hourly_cap/)
	assert.equal(outcome.blocked, true)
	assert.equal(
		r.seen.slice(before).filter((s) => s.url.hostname.endsWith('linkedin.com')).length,
		0,
	)
})

test('a redirect from another site into LinkedIn counts toward the LinkedIn cap', async () => {
	const routes: Record<string, ReturnType<typeof html>> = {}
	for (let i = 0; i < 12; i++) {
		routes[`https://short.example/p${i}`] = redirect(`https://www.linkedin.com/in/p${i}`)
		routes[`https://www.linkedin.com/in/p${i}`] = html(LINKEDIN_PAGE)
	}
	const r = rig(routes)
	for (let i = 0; i < 10; i++) {
		const { outcome } = await r.web.read({ url: `https://short.example/p${i}` })
		assert.equal(outcome.ok, true, `read ${i}`)
		assert.equal(outcome.site, 'linkedin')
	}
	const before = r.seen.length
	// The 11th read is blocked whether it comes by redirect or directly.
	const viaRedirect = await r.web.read({ url: 'https://short.example/p10' })
	assert.match(String(asResult(viaRedirect.result).blocked_reason), /hourly_cap/)
	assert.equal(viaRedirect.outcome.blocked, true)
	const direct = await r.web.read({ url: 'https://www.linkedin.com/in/p11' })
	assert.match(String(asResult(direct.result).blocked_reason), /hourly_cap/)
	assert.equal(
		r.seen.slice(before).filter((s) => s.url.hostname.endsWith('linkedin.com')).length,
		0,
	)
})

test('a redirect into a closed Facebook is blocked without touching Facebook', async () => {
	const r = rig({
		'https://short.example/acme': redirect('https://www.facebook.com/acmeshop'),
		'https://www.facebook.com/acmeshop': html(FACEBOOK_PAGE),
	})
	r.limiter.markBlocked('facebook')
	const { result, outcome } = await r.web.read({ url: 'https://short.example/acme' })
	assert.match(String(asResult(result).blocked_reason), /site_closed/)
	assert.equal(outcome.blocked, true)
	assert.equal(outcome.site, 'facebook')
	assert.equal(r.seen.filter((s) => s.url.hostname.endsWith('facebook.com')).length, 0)
})

test('a redirect into a LinkedIn page out of scope is refused before it is requested', async () => {
	const r = rig({
		'https://short.example/feed': redirect('https://www.linkedin.com/feed/'),
		'https://www.linkedin.com/feed/': html(LINKEDIN_PAGE),
	})
	await assert.rejects(() => r.web.read({ url: 'https://short.example/feed' }), RefusedError)
	assert.equal(r.seen.filter((s) => s.url.hostname.endsWith('linkedin.com')).length, 0)
})

test('the 21st Facebook read in an hour is blocked', async () => {
	const routes: Record<string, ReturnType<typeof html>> = {}
	for (let i = 0; i < 22; i++) routes[`https://www.facebook.com/page${i}`] = html(FACEBOOK_PAGE)
	const r = rig(routes)
	for (let i = 0; i < 20; i++) {
		assert.equal((await r.web.read({ url: `https://www.facebook.com/page${i}` })).outcome.ok, true)
	}
	const { result } = await r.web.read({ url: 'https://www.facebook.com/page20' })
	assert.match(String(asResult(result).blocked_reason), /hourly_cap/)
})

test('a 403 on an ordinary site is blocked, and no archive copy means none is claimed', async () => {
	const r = rig({ 'https://shop.example/item': { status: 403 } })
	const { result, outcome } = await r.web.read({ url: 'https://shop.example/item' })
	const out = asResult(result)
	assert.equal(out.blocked, true)
	assert.equal(out.kind, 'none')
	assert.equal(out.archive, null)
	assert.match(String(out.blocked_reason), /403/)
	assert.equal(outcome.ok, false)
	assert.equal(outcome.reason, 'login_wall')
})

test('a captcha page is blocked, but a long page that merely has a captcha form is not', async () => {
	const r = rig({
		'https://c.example/': html(
			'<html><head><title>Just a moment...</title></head><body>cf-challenge</body></html>',
		),
		'https://form.example/': html(
			`<html><body><article><p>${'Real content here. '.repeat(80)}</p></article><div class="g-recaptcha"></div></body></html>`,
		),
	})
	assert.equal(asResult((await r.web.read({ url: 'https://c.example/' })).result).blocked, true)
	const fine = await r.web.read({ url: 'https://form.example/' })
	assert.equal(asResult(fine.result).blocked, undefined)
	assert.equal(fine.outcome.ok, true)
})

const PAGE = `<html lang="da"><head><title>Acme ApS</title>
<script type="application/ld+json">{"@type":"Organization","name":"Acme ApS","telephone":"+45 12 34 56 78"}</script></head>
<body><h1>Acme</h1><p>Price: 199 kr</p><a href="tel:+4512345678">Call</a>
<a href="mailto:hello@acme.dk?subject=x">mail</a><a href="/kontakt">Kontakt os</a></body></html>`

test('extract gives candidates with source and date, page data, and says missing when nothing is found', async () => {
	const r = rig({ 'https://acme.example/': html(PAGE) })
	const { result } = await r.web.extract({
		url: 'https://acme.example/',
		fields: ['name', 'phone', 'email', 'price', 'fax'],
	})
	const out = asResult(result) as unknown as {
		fields: { field: string; status: string; candidates: Record<string, string>[] }[]
		page_data: Record<string, unknown>
	}
	const byField = Object.fromEntries(out.fields.map((f) => [f.field, f]))
	assert.equal(byField.name?.status, 'found')
	assert.equal(byField.name?.candidates[0]?.snippet, 'Acme ApS')
	assert.equal(byField.phone?.status, 'found')
	assert.ok(byField.phone?.candidates.some((c) => c.snippet?.includes('45 12 34 56 78')))
	assert.ok(byField.email?.candidates.some((c) => c.snippet === 'hello@acme.dk'))
	assert.ok(byField.price?.candidates.some((c) => c.snippet?.includes('199 kr')))
	assert.equal(byField.fax?.status, 'missing')
	assert.deepEqual(byField.fax?.candidates, [])
	for (const field of out.fields) {
		for (const c of field.candidates) {
			assert.equal(c.source_url, 'https://acme.example/')
			assert.equal(c.fetched_on, '2026-12-01T10:00:00.000Z')
			assert.ok(c.where)
		}
	}
	assert.deepEqual(out.page_data.phone_links, ['+4512345678'])
	assert.deepEqual(out.page_data.email_links, ['hello@acme.dk'])
	assert.deepEqual(out.page_data.contact_links, [
		{ text: 'Kontakt os', href: 'https://acme.example/kontakt' },
	])
})

test('extract on a public LinkedIn page answers from the limited fields only', async () => {
	const r = rig({ 'https://www.linkedin.com/in/jane': html(LINKEDIN_PAGE) })
	const { result } = await r.web.extract({
		url: 'https://www.linkedin.com/in/jane',
		fields: ['name', 'title', 'phone'],
	})
	const fields = asResult(result).fields ?? []
	assert.equal(fields[0]?.status, 'found')
	assert.equal(fields[1]?.status, 'found')
	assert.equal(fields[2]?.status, 'missing')
})

test('internal addresses are refused by read and extract, with no request made', async () => {
	const r = rig({})
	for (const url of [
		'http://localhost/',
		'http://169.254.169.254/',
		'https://intranet/',
		'http://10.1.1.1/',
	]) {
		await assert.rejects(() => r.web.read({ url }), RefusedError, url)
		await assert.rejects(() => r.web.extract({ url, fields: ['name'] }), RefusedError, url)
	}
	assert.equal(r.seen.length, 0)
})

const longPage = () => {
	const filler = Array.from(
		{ length: 60 },
		(_, i) =>
			`<p>Section ${i} talks about weather, gardening and the town fair in some detail, nothing more.</p>`,
	).join('')
	return html(
		`<html><head><title>Long page</title></head><body><article><h1>Everything</h1>${filler}<p>The enterprise plan costs 499 euro a month and includes phone support.</p>${filler}</article></body></html>`,
	)
}

test('read with a query returns the best passages with their position, not the whole page', async () => {
	const r = rig({ 'https://example.com/long': longPage() })
	const { result, outcome } = await r.web.read({
		url: 'https://example.com/long',
		query: 'enterprise plan price',
	})
	const out = asResult(result) as unknown as {
		url: string
		kind: string
		fetched_on: string
		text?: string
		text_length: number
		excerpts: { text: string; start: number; end: number; score: number }[]
	}
	assert.equal(out.url, 'https://example.com/long')
	assert.equal(out.kind, 'page')
	assert.equal(out.fetched_on, '2026-12-01T10:00:00.000Z')
	assert.equal(out.text, undefined)
	assert.ok(out.excerpts.length >= 1 && out.excerpts.length <= 5)
	const best = out.excerpts[0]
	assert.match(best?.text ?? '', /enterprise plan costs 499 euro/)
	assert.ok((best?.start ?? -1) >= 0 && (best?.end ?? 0) > (best?.start ?? 0))
	assert.ok((best?.end ?? Number.MAX_SAFE_INTEGER) <= out.text_length)
	const total = out.excerpts.reduce((n, e) => n + e.text.length, 0)
	assert.ok(total < out.text_length / 4)
	assert.equal(outcome.ok, true)
})

test('read with a query works on a PDF', async () => {
	const r = rig({
		'https://example.com/doc.pdf': {
			status: 200,
			headers: { 'content-type': 'application/pdf' },
			body: PDF,
		},
	})
	const { result } = await r.web.read({ url: 'https://example.com/doc.pdf', query: 'hello world' })
	const out = asResult(result) as unknown as { kind: string; excerpts: { text: string }[] }
	assert.equal(out.kind, 'pdf')
	assert.match(out.excerpts[0]?.text ?? '', /Hello PDF world/)
})

test('read with a query that matches nothing says so plainly', async () => {
	const r = rig({ 'https://example.com/long': longPage() })
	const { result, outcome } = await r.web.read({
		url: 'https://example.com/long',
		query: 'submarine warranty',
	})
	const out = asResult(result) as unknown as {
		excerpts: unknown[]
		note: string
		text?: string
		kind: string
		fetched_on: string
	}
	assert.deepEqual(out.excerpts, [])
	assert.match(out.note, /No passage on this page matches/)
	assert.equal(out.text, undefined)
	assert.equal(out.kind, 'page')
	assert.equal(out.fetched_on, '2026-12-01T10:00:00.000Z')
	assert.equal(outcome.ok, true)
})

test('read without a query, or with a blank one, is the same as before', async () => {
	const r = rig({ 'https://example.com/long': longPage() })
	const plain = asResult((await r.web.read({ url: 'https://example.com/long' })).result)
	const blank = asResult(
		(await r.web.read({ url: 'https://example.com/long', query: '  ' })).result,
	)
	assert.deepEqual(blank, plain)
	assert.equal(typeof plain.text, 'string')
	assert.equal('excerpts' in plain, false)
	assert.equal('note' in plain, false)
})
