import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type CallerIds, type Outcome, eventProperties, posthogSink } from '../events.js'
import { REASONS } from '../reasons.js'
import { buildTools } from '../tools.js'
import { LINKEDIN_PAGE, html, rig } from './helpers.js'

const SESSION = '11111111-2222-4333-8444-555555555555'
const ACTOR = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

function tools(routes: Parameters<typeof rig>[0] = {}, options: Parameters<typeof rig>[1] = {}) {
	const r = rig(routes, options)
	const events: { outcome: Outcome; ids: CallerIds }[] = []
	const list = buildTools(r.web, (outcome, ids) => events.push({ outcome, ids }))
	const byName = Object.fromEntries(list.map((t) => [t.name, t]))
	return { r, events, list, byName }
}

test('there are three tools and none takes a login, cookie or token', () => {
	const { list } = tools()
	assert.deepEqual(
		list.map((t) => t.name),
		['web_search', 'web_read', 'web_extract'],
	)
	for (const tool of list) {
		const schema = tool.inputSchema as {
			properties: Record<string, unknown>
			additionalProperties: boolean
		}
		assert.equal(schema.additionalProperties, false, tool.name)
		for (const name of Object.keys(schema.properties)) {
			assert.doesNotMatch(
				name,
				/cookie|token|auth|login|password|credential|secret|header|key|bearer/i,
				name,
			)
		}
	}
})

test('an unexpected login-style argument is ignored and never reaches the request', async () => {
	const { r, byName } = tools({
		'https://example.com/': html('<html><body><p>hi</p></body></html>'),
	})
	await byName.web_read?.handler({
		url: 'https://example.com/',
		cookie: 'session=abc',
		authorization: 'Bearer abc',
		headers: { cookie: 'x' },
	})
	const sent = JSON.stringify(r.seen[0]?.headers)
	assert.doesNotMatch(sent, /cookie|authorization|bearer|abc/i)
})

test('an event fires on each call, also when the call is refused, and carries no address or text', async () => {
	const { events, byName } = tools(
		{
			'https://www.linkedin.com/in/jane': html(LINKEDIN_PAGE),
			'https://example.com/': html('<p>secret page words</p>'),
		},
		{
			env: { SEARXNG_URL: 'https://search.example' },
			http: (async () =>
				Response.json({
					results: [{ title: 'T', url: 'https://x.example/', content: 'c' }],
				})) as typeof fetch,
		},
	)
	await byName.web_search?.handler({ query: 'my private query' })
	await byName.web_read?.handler({ url: 'https://example.com/' })
	await byName.web_extract?.handler({ url: 'https://www.linkedin.com/in/jane', fields: ['name'] })
	await assert.rejects(
		() => byName.web_read?.handler({ url: 'http://169.254.169.254/' }) as Promise<unknown>,
	)

	assert.equal(events.length, 4)
	assert.deepEqual(
		events.map((e) => [e.outcome.call, e.outcome.kind, e.outcome.ok, e.outcome.blocked]),
		[
			['search', 'search', true, false],
			['read', 'page', true, false],
			['extract', 'social', true, false],
			['read', 'none', false, false],
		],
	)
	assert.equal(events[2]?.outcome.site, 'linkedin')
	for (const e of events) {
		const sent = JSON.stringify(eventProperties(e.outcome, e.ids))
		assert.doesNotMatch(sent, /example\.com|linkedin\.com|private query|secret page words|169\.254/)
	}
})

test('the event properties are a fixed list, and site appears for social reads only', () => {
	const page = eventProperties({ call: 'read', kind: 'page', ok: true, blocked: false }, {})
	assert.deepEqual(Object.keys(page).sort(), [
		'$process_person_profile',
		'actor_type',
		'blocked',
		'call',
		'emitted_from',
		'kind',
		'ok',
		'surface',
	])
	const social = eventProperties(
		{ call: 'read', kind: 'social', site: 'facebook', ok: false, blocked: true },
		{ session_id: SESSION, actor_id: ACTOR },
	)
	assert.equal(social.site, 'facebook')
	assert.equal(social.session_id, SESSION)
	assert.equal(social.actor_id, ACTOR)
})

test('the reader property is sent when a read says which reader ran, and only then', () => {
	const browser = eventProperties(
		{ call: 'read', kind: 'page', ok: true, blocked: false, reader: 'browser' },
		{},
	)
	assert.equal(browser.reader, 'browser')
	const search = eventProperties({ call: 'search', kind: 'search', ok: true, blocked: false }, {})
	assert.equal('reader' in search, false)
})

test('caller ids are kept only when they are real ids, from the arguments or the headers', async () => {
	const { events, byName } = tools({ 'https://example.com/': html('<p>x</p>') })
	await byName.web_read?.handler({
		url: 'https://example.com/',
		session_id: SESSION,
		actor_id: 'free text here',
	})
	assert.equal(events[0]?.ids.session_id, SESSION)
	assert.equal(events[0]?.ids.actor_id, undefined)
	await byName.web_read?.handler({ url: 'https://example.com/' }, { actor_id: ACTOR })
	assert.equal(events[1]?.ids.actor_id, ACTOR)
})

test('every tool asks the caller for its session id and agent id', () => {
	const { list } = tools({})
	for (const tool of list) {
		const required = (tool.inputSchema as { required: string[] }).required
		assert.ok(required.includes('session_id'), tool.name)
		assert.ok(required.includes('actor_id'), tool.name)
	}
})

test('the PostHog sink posts the event name and the fixed properties, and does nothing without a key', async () => {
	const sent: { url: string; body: Record<string, unknown> }[] = []
	const send = (async (url: string, init: RequestInit) => {
		sent.push({ url, body: JSON.parse(String(init.body)) })
		return new Response('{}')
	}) as typeof fetch
	posthogSink({ posthogKey: '', posthogHost: 'https://ph.example' }, send)(
		{ call: 'read', kind: 'page', ok: true, blocked: false },
		{},
	)
	assert.equal(sent.length, 0)
	posthogSink({ posthogKey: 'phc_test', posthogHost: 'https://ph.example' }, send)(
		{ call: 'read', kind: 'page', ok: true, blocked: false },
		{ actor_id: ACTOR },
	)
	assert.equal(sent[0]?.url, 'https://ph.example/capture/')
	assert.equal(sent[0]?.body.event, 'web_read_completed')
	assert.equal(sent[0]?.body.distinct_id, ACTOR)
})

test('web_search takes time_range and sites, and its schema lists both', async () => {
	const seen: string[] = []
	const { byName } = tools(
		{},
		{
			env: { SEARXNG_URL: 'http://searxng:8080' },
			http: (async (url: string) => {
				seen.push(String(url))
				return Response.json({ results: [{ title: 'A', url: 'https://gov.uk/a', content: '' }] })
			}) as typeof fetch,
		},
	)
	const schema = byName.web_search?.inputSchema as { properties: Record<string, unknown> }
	assert.ok('time_range' in schema.properties && 'sites' in schema.properties)
	const out = (await byName.web_search?.handler({
		query: 'tax',
		time_range: 'month',
		sites: ['gov.uk'],
	})) as { time_range: string; sites: string[]; count: number }
	assert.equal(out.time_range, 'month')
	assert.deepEqual(out.sites, ['gov.uk'])
	assert.equal(out.count, 1)
	assert.match(seen[0] ?? '', /time_range=month/)
	await assert.rejects(
		() => byName.web_search?.handler({ query: 'tax', sites: 'gov.uk' }) as Promise<unknown>,
		/sites must be a list/,
	)
})

test('a failed or blocked call carries one word from the fixed list, never the message or the address', async () => {
	const { events, byName } = tools({
		'https://shop.example/item': { status: 429 },
	})
	await byName.web_read?.handler({ url: 'https://shop.example/item' })
	await assert.rejects(
		() => byName.web_read?.handler({ url: 'http://169.254.169.254/' }) as Promise<unknown>,
	)
	await assert.rejects(
		() => byName.web_search?.handler({ query: 'my private query' }) as Promise<unknown>,
	)
	assert.deepEqual(
		events.map((e) => [e.outcome.blocked, e.outcome.reason]),
		[
			[true, 'rate_limit'],
			[false, 'refused'],
			[false, 'not_available'],
		],
	)
	for (const e of events) {
		assert.ok((REASONS as readonly string[]).includes(e.outcome.reason ?? ''))
		const sent = JSON.stringify(eventProperties(e.outcome, e.ids))
		assert.doesNotMatch(sent, /shop\.example|169\.254|private query|Search is not available/)
	}
	assert.equal(eventProperties(events[0]?.outcome as Outcome, {}).reason, 'rate_limit')
})
