import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildCrawlRequest, parseCrawlResponse } from '../crawl4ai.js'
import { RefusedError } from '../guard.js'
import { buildTools } from '../tools.js'
import { html, redirect, rig } from './helpers.js'

type Result = Record<string, unknown>
const asResult = (value: unknown) => value as Result

const text = (body: string) => ({
	status: 200,
	headers: { 'content-type': 'text/plain' },
	body: new TextEncoder().encode(body),
})

const ARTICLE = `<html><body><p>${'Some real article text here. '.repeat(40)}</p></body></html>`

// robots.txt

test('a page the robots.txt disallows is blocked with the reason, and never requested', async () => {
	const r = rig({
		'https://shop.example/robots.txt': text('User-agent: *\nDisallow: /private'),
		'https://shop.example/private/a': html(ARTICLE),
		'https://shop.example/public/a': html(ARTICLE),
	})
	const blocked = await r.web.read({ url: 'https://shop.example/private/a' })
	assert.equal(asResult(blocked.result).blocked, true)
	assert.match(String(asResult(blocked.result).blocked_reason), /robots\.txt/)
	assert.equal(asResult(blocked.result).archive, null)
	assert.deepEqual(blocked.outcome, {
		call: 'read',
		kind: 'none',
		site: undefined,
		ok: false,
		blocked: true,
		reason: 'robots',
	})
	assert.equal(
		r.seen.some((req) => req.url.pathname === '/private/a'),
		false,
	)
	const fine = await r.web.read({ url: 'https://shop.example/public/a' })
	assert.equal(asResult(fine.result).blocked, undefined)
})

test('extract is stopped by robots.txt in the same way', async () => {
	const r = rig({
		'https://shop.example/robots.txt': text('User-agent: *\nDisallow: /'),
		'https://shop.example/a': html(ARTICLE),
	})
	const { result } = await r.web.extract({ url: 'https://shop.example/a', fields: ['name'] })
	assert.equal(asResult(result).blocked, true)
	assert.deepEqual(asResult(result).fields, [])
})

test('robots.txt is fetched once an hour per site, a missing file allows and a server error blocks', async () => {
	const r = rig({
		'https://one.example/a': html(ARTICLE),
		'https://one.example/b': html(ARTICLE),
		'https://down.example/robots.txt': { status: 503 },
		'https://down.example/a': html(ARTICLE),
	})
	await r.web.read({ url: 'https://one.example/a' })
	await r.web.read({ url: 'https://one.example/b' })
	assert.equal(r.seen.filter((q) => q.url.pathname === '/robots.txt').length, 1)
	r.clock.now += 3_700_000
	await r.web.read({ url: 'https://one.example/a' })
	assert.equal(r.seen.filter((q) => q.url.pathname === '/robots.txt').length, 2)
	const down = await r.web.read({ url: 'https://down.example/a' })
	assert.equal(asResult(down.result).blocked, true)
})

test('a redirect to another site is checked against that site robots.txt', async () => {
	const r = rig({
		'https://start.example/go': redirect('https://other.example/page'),
		'https://other.example/robots.txt': text('User-agent: *\nDisallow: /page'),
		'https://other.example/page': html(ARTICLE),
	})
	const { result } = await r.web.read({ url: 'https://start.example/go' })
	assert.equal(asResult(result).blocked, true)
	assert.match(String(asResult(result).blocked_reason), /robots\.txt/)
})

test('an internal address is still refused, not reported as a robots.txt block', async () => {
	const r = rig({})
	await assert.rejects(() => r.web.read({ url: 'http://169.254.169.254/' }), RefusedError)
	assert.equal(r.seen.length, 0)
})

// browser reader settings

test('the browser reader is asked for robots.txt checking and nothing about stealth, proxies or login', () => {
	const request = buildCrawlRequest('https://spa.example/')
	assert.deepEqual(request, {
		urls: ['https://spa.example/'],
		crawler_config: {
			type: 'CrawlerRunConfig',
			params: { cache_mode: 'bypass', check_robots_txt: true, stream: false },
		},
	})
	const body = JSON.stringify(request)
	assert.doesNotMatch(
		body,
		/stealth|proxy|magic|simulate|navigator|cookie|header|browser_config|js_code|token/i,
	)
})

test('the crawl answer is read in both markdown shapes, and a failed crawl is nothing', () => {
	assert.equal(
		parseCrawlResponse({ results: [{ success: true, markdown: 'plain' }] })?.markdown,
		'plain',
	)
	assert.equal(
		parseCrawlResponse({ results: [{ markdown: { fit_markdown: '', raw_markdown: 'raw' } }] })
			?.markdown,
		'raw',
	)
	assert.equal(parseCrawlResponse({ results: [{ success: false, error_message: 'robots' }] }), null)
	assert.equal(parseCrawlResponse({ results: [] }), null)
	assert.equal(parseCrawlResponse(null), null)
})

function browserRig(answer: Result, calls: { url: string; init?: RequestInit }[] = []) {
	return rig(
		{ 'https://spa.example/': html('<html><body><div id="app"></div></body></html>') },
		{
			env: { CRAWL4AI_URL: 'http://crawl4ai:11235', CRAWL4AI_TOKEN: 'reader-secret' },
			http: (async (url: string, init?: RequestInit) => {
				calls.push({ url: String(url), init })
				return Response.json(answer)
			}) as typeof fetch,
		},
	)
}

test('the browser reader call carries the fixed settings and its own token', async () => {
	const calls: { url: string; init?: RequestInit }[] = []
	const r = browserRig(
		{ results: [{ success: true, url: 'https://spa.example/', markdown: 'Rendered text' }] },
		calls,
	)
	await r.web.read({ url: 'https://spa.example/' })
	const sent = calls[0]
	assert.equal(sent?.url, 'http://crawl4ai:11235/crawl')
	assert.equal(
		(sent?.init?.headers as Record<string, string>).authorization,
		'Bearer reader-secret',
	)
	assert.deepEqual(JSON.parse(String(sent?.init?.body)), buildCrawlRequest('https://spa.example/'))
})

test('a public address the browser ended on inside our network is dropped, not used', async () => {
	const r = browserRig({
		results: [
			{
				success: true,
				url: 'https://spa.example/',
				redirected_url: 'http://169.254.169.254/latest/meta-data/',
				markdown: 'CLOUD SECRET',
				html: '<html><body>CLOUD SECRET</body></html>',
			},
		],
	})
	const { result } = await r.web.read({ url: 'https://spa.example/' })
	assert.equal(JSON.stringify(result).includes('CLOUD SECRET'), false)
})

// schema (page template)

const LIST_PAGE = `<html><body>
<div class="item" data-id="a1"><h2>Alpha</h2><span class="price">199 kr</span><a href="/alpha">more</a>
  <ul><li>red</li><li>blue</li></ul></div>
<div class="item" data-id="b2"><h2>Beta</h2><a href="/beta">more</a><ul></ul></div>
</body></html>`

const SCHEMA = {
	name: 'items',
	baseSelector: 'div.item',
	baseFields: [{ name: 'id', type: 'attribute', attribute: 'data-id' }],
	fields: [
		{ name: 'title', selector: 'h2', type: 'text' },
		{ name: 'price', selector: '.price', type: 'text', default: 'none' },
		{ name: 'link', selector: 'a', type: 'attribute', attribute: 'href' },
		{ name: 'colours', selector: 'li', type: 'list' },
		{ name: 'notes', selector: '.nope', type: 'text' },
	],
}

function schemaTools(routes: Parameters<typeof rig>[0]) {
	const r = rig(routes)
	const list = buildTools(r.web, () => {})
	return { r, extract: list.find((t) => t.name === 'web_extract') }
}

test('a schema returns one record per match, each with source and date, and names what came back empty', async () => {
	const { r, extract } = schemaTools({ 'https://shop.example/list': html(LIST_PAGE) })
	const out = asResult(
		await extract?.handler({ url: 'https://shop.example/list', schema: SCHEMA }),
	) as unknown as {
		schema_result: {
			status: string
			record_count: number
			empty_fields: string[]
			records: { source_url: string; fetched_on: string; values: Record<string, unknown> }[]
		}
	}
	assert.equal(
		r.seen.some((q) => q.url.pathname === '/list'),
		true,
	)
	const s = out.schema_result
	assert.equal(s.status, 'found')
	assert.equal(s.record_count, 2)
	assert.deepEqual(s.records[0]?.values, {
		id: 'a1',
		title: 'Alpha',
		price: '199 kr',
		link: '/alpha',
		colours: ['red', 'blue'],
		notes: null,
	})
	assert.equal(s.records[1]?.values.price, 'none')
	assert.deepEqual(s.records[1]?.values.colours, [])
	assert.deepEqual(s.empty_fields, ['notes'])
	for (const rec of s.records) {
		assert.equal(rec.source_url, 'https://shop.example/list')
		assert.equal(rec.fetched_on, '2026-12-01T10:00:00.000Z')
	}
})

test('the same schema works on a second page of the same kind with no model call', async () => {
	const { r, extract } = schemaTools({
		'https://shop.example/p1': html(LIST_PAGE),
		'https://shop.example/p2': html(LIST_PAGE.replace('Alpha', 'Gamma')),
	})
	const second = asResult(
		await extract?.handler({ url: 'https://shop.example/p2', schema: SCHEMA }),
	) as unknown as { schema_result: { records: { values: { title: string } }[] } }
	assert.equal(second.schema_result.records[0]?.values.title, 'Gamma')
	assert.equal(r.httpCalls.length, 0)
})

test('nested and nested_list fields read sub-records', async () => {
	const { extract } = schemaTools({
		'https://shop.example/n': html(
			'<div class="card"><h3>Acme</h3><div class="addr"><b>Main St</b><i>2100</i></div><p class="t">a</p><p class="t">b</p></div>',
		),
	})
	const out = asResult(
		await extract?.handler({
			url: 'https://shop.example/n',
			schema: {
				baseSelector: '.card',
				fields: [
					{
						name: 'address',
						selector: '.addr',
						type: 'nested',
						fields: [
							{ name: 'street', selector: 'b', type: 'text' },
							{ name: 'zip', selector: 'i', type: 'text' },
						],
					},
					{
						name: 'tags',
						selector: '.t',
						type: 'nested_list',
						fields: [{ name: 'label', type: 'text' }],
					},
				],
			},
		}),
	) as unknown as { schema_result: { records: { values: Record<string, unknown> }[] } }
	assert.deepEqual(out.schema_result.records[0]?.values, {
		address: { street: 'Main St', zip: '2100' },
		tags: [{ label: 'a' }, { label: 'b' }],
	})
})

test('a schema that matches nothing says missing, and tries the browser reader once on a script page', async () => {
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
							html: LIST_PAGE,
							markdown: 'short',
						},
					],
				})
			}) as typeof fetch,
		},
	)
	const out = await r.web.extract({
		url: 'https://spa.example/',
		template: {
			baseSelector: 'div.item',
			baseFields: [],
			fields: [{ name: 'title', selector: 'h2', type: 'text' }],
		},
	})
	const s = asResult(out.result).schema_result as { status: string; record_count: number }
	assert.equal(s.record_count, 2)
	assert.ok(calls.length >= 1 && calls.every((c) => c.endsWith('/crawl')))
	assert.equal(asResult(out.result).reader, 'browser')
	assert.equal(out.outcome.reader, 'browser')

	const empty = rig({ 'https://plain.example/': html('<html><body>nothing</body></html>') })
	const none = await empty.web.extract({
		url: 'https://plain.example/',
		template: {
			baseSelector: 'div.item',
			baseFields: [],
			fields: [{ name: 'title', selector: 'h2', type: 'text' }],
		},
	})
	const missing = asResult(none.result).schema_result as { status: string; note: string }
	assert.equal(missing.status, 'missing')
	assert.match(missing.note, /matched nothing/)
})

test('a bad schema is refused before any page is fetched, in plain words', async () => {
	const { r, extract } = schemaTools({ 'https://shop.example/list': html(LIST_PAGE) })
	const bad: [unknown, RegExp][] = [
		[{ fields: [] }, /baseSelector/],
		[{ baseSelector: 'a', fields: [] }, /fields must be a list/],
		[{ baseSelector: 'a', fields: [{ name: 'x', type: 'magic' }] }, /type must be one of/],
		[{ baseSelector: 'a', fields: [{ name: 'x', type: 'attribute' }] }, /attribute/],
		[{ baseSelector: 'a', fields: [{ name: 'x', type: 'text' }], cookie: 'x' }, /not a setting/],
		[
			{
				baseSelector: 'a',
				fields: [
					{ name: 'x', type: 'text' },
					{ name: 'x', type: 'text' },
				],
			},
			/different from each other/,
		],
		[
			{ baseSelector: 'a', fields: [{ name: 'x', type: 'nested', selector: 'b' }] },
			/fields must be a list/,
		],
	]
	for (const [schema, message] of bad) {
		await assert.rejects(
			async () => extract?.handler({ url: 'https://shop.example/list', schema }),
			message,
		)
	}
	assert.equal(r.seen.length, 0)
})

test('a selector that is not CSS is named in the error', async () => {
	const { extract } = schemaTools({ 'https://shop.example/list': html(LIST_PAGE) })
	await assert.rejects(
		async () =>
			extract?.handler({
				url: 'https://shop.example/list',
				schema: { baseSelector: 'div[[', fields: [{ name: 'x', type: 'text' }] },
			}),
		/not valid CSS/,
	)
})

test('extract needs fields, a schema or both, and a schema is not allowed on social pages', async () => {
	const { r, extract } = schemaTools({})
	await assert.rejects(
		async () => extract?.handler({ url: 'https://shop.example/list' }),
		/fields, a schema, or both/,
	)
	await assert.rejects(
		async () =>
			extract?.handler({
				url: 'https://www.linkedin.com/in/jane',
				schema: SCHEMA,
			}),
		RefusedError,
	)
	assert.equal(r.seen.length, 0)
})

test('fields and a schema can be asked together', async () => {
	const { extract } = schemaTools({ 'https://shop.example/list': html(LIST_PAGE) })
	const out = asResult(
		await extract?.handler({ url: 'https://shop.example/list', fields: ['price'], schema: SCHEMA }),
	) as unknown as { fields: { field: string }[]; schema_result: { record_count: number } }
	assert.equal(out.fields[0]?.field, 'price')
	assert.equal(out.schema_result.record_count, 2)
})
