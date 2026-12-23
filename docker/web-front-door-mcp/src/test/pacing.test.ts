import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type CallerIds, type Outcome, eventProperties } from '../events.js'
import { networkFailure } from '../fetcher.js'
import { ReadHistory, SearchMemory, retryAfterMs } from '../pacing.js'
import { ReasonError, failureReason } from '../reasons.js'
import { buildTools } from '../tools.js'
import { html, rig } from './helpers.js'

type Result = Record<string, unknown>
const asResult = (value: unknown) => value as Result

const SEARCH = { SEARXNG_URL: 'http://searxng:8080' }
const ARTICLE = `<html><body><p>${'Some real article text here. '.repeat(40)}</p></body></html>`
const timeoutError = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' })
const hit = (name: string) => ({
	title: name,
	url: `https://${name}.example/`,
	content: name,
	engine: 'brave',
})
const tick = () => new Promise((resolve) => setImmediate(resolve))
const sleepReal = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A fake search server. The handler gets the call number, starting at 1. */
function server(handler: (call: number, url: string) => Response | Promise<Response>) {
	const urls: string[] = []
	const http = (async (url: string) => {
		urls.push(String(url))
		return handler(urls.length, String(url))
	}) as typeof fetch
	return { http, urls }
}

function withTools(r: ReturnType<typeof rig>) {
	const events: { outcome: Outcome; ids: CallerIds }[] = []
	const list = buildTools(r.web, (outcome, ids) => events.push({ outcome, ids }))
	const call = (name: string, args: Record<string, unknown>) =>
		list.find((t) => t.name === name)?.handler(args) as Promise<unknown>
	return { events, call }
}

// 1. A timeout is a timeout, never a block

test('a search whose server does not answer in time is a timeout, is retried once, and is not blocked', async () => {
	const s = server(() => {
		throw timeoutError()
	})
	const r = rig({}, { env: SEARCH, http: s.http })
	const { events, call } = withTools(r)
	await assert.rejects(() => call('web_search', { query: 'acme' }), /did not answer/)
	assert.equal(s.urls.length, 2, 'one try and one retry')
	assert.deepEqual(r.waits, [1000])
	assert.equal(events[0]?.outcome.ok, false)
	assert.equal(events[0]?.outcome.blocked, false)
	assert.equal(events[0]?.outcome.reason, 'timeout')
})

test('a read that timed out is answered as a timeout, never as blocked, and is retried once', async () => {
	let pageCalls = 0
	const r = rig({
		'https://slow.example/': () => {
			pageCalls++
			throw new ReasonError('The site took too long to answer', 'timeout')
		},
	})
	const { events, call } = withTools(r)
	await assert.rejects(() => call('web_read', { url: 'https://slow.example/' }), /took too long/)
	assert.equal(pageCalls, 2)
	assert.deepEqual(r.waits, [1000])
	assert.equal(events[0]?.outcome.ok, false)
	assert.equal(events[0]?.outcome.blocked, false)
	assert.equal(events[0]?.outcome.reason, 'timeout')
})

// 2. Every failure carries one word

test('every kind of failed read carries one word, and no address or text', async () => {
	const r = rig(
		{
			'https://boom.example/': { status: 500 },
			'https://big.example/': () => {
				throw new ReasonError('The page is too large to read', 'too_large')
			},
			'https://pic.example/': {
				status: 200,
				headers: { 'content-type': 'image/png' },
				body: new Uint8Array([1, 2, 3]),
			},
			'https://reset.example/': () => {
				throw networkFailure(
					Object.assign(new Error('read ECONNRESET 93.184.216.34:443'), { code: 'ECONNRESET' }),
				)
			},
		},
		{
			resolve: async (host) => {
				if (host === 'nowhere.example') throw new Error('ENOTFOUND')
				return [{ address: '93.184.216.34', family: 4 }]
			},
		},
	)
	const { events, call } = withTools(r)
	const cases: [string, string][] = [
		['https://nowhere.example/', 'dns'],
		['https://boom.example/', 'http_error'],
		['https://big.example/', 'too_large'],
		['https://pic.example/', 'unreadable'],
		['https://reset.example/', 'connection'],
		['http://169.254.169.254/', 'refused'],
	]
	for (const [url] of cases) await assert.rejects(() => call('web_read', { url }))
	assert.deepEqual(
		events.map((e) => [e.outcome.ok, e.outcome.blocked, e.outcome.reason]),
		cases.map(([, word]) => [false, false, word]),
	)
	assert.equal(networkFailure(new Error('plain')).message, 'plain')
	assert.doesNotMatch(
		networkFailure(Object.assign(new Error('x 93.184.216.34'), { code: 'ECONNREFUSED' })).message,
		/93\./,
	)
})

test('a search server that fails outright is backend_down, and a bad answer is not blocked', async () => {
	const down = rig(
		{},
		{ env: SEARCH, http: server(() => new Response('no', { status: 502 })).http },
	)
	const a = withTools(down)
	await assert.rejects(() => a.call('web_search', { query: 'x' }), /answered 502/)
	assert.equal(a.events[0]?.outcome.reason, 'backend_down')
	assert.equal(a.events[0]?.outcome.blocked, false)
	const junk = rig({}, { env: SEARCH, http: server(() => new Response('not json')).http })
	const b = withTools(junk)
	await assert.rejects(() => b.call('web_search', { query: 'x' }), /cannot be read/)
	assert.equal(b.events[0]?.outcome.reason, 'backend_down')
})

// 3. A challenge page is caught whatever its length

test('a long challenge page is blocked with reason challenge, and is not retried', async () => {
	let calls = 0
	const long = `<html><head><title>Just a moment...</title></head><body><p>${'Please wait while we check your connection. '.repeat(40)}</p></body></html>`
	const phrase = `<html><head><title>Example</title></head><body><p>Checking your browser before accessing example.com. ${'Stand by. '.repeat(100)}</p></body></html>`
	const r = rig({
		'https://long.example/': () => {
			calls++
			return html(long)
		},
		'https://phrase.example/': html(phrase),
	})
	for (const url of ['https://long.example/', 'https://phrase.example/']) {
		const { result, outcome } = await r.web.read({ url })
		assert.equal(asResult(result).blocked, true, url)
		assert.equal(outcome.reason, 'challenge', url)
		assert.equal(outcome.ok, false)
	}
	assert.equal(calls, 1, 'a challenge is never retried')
	assert.deepEqual(r.waits, [])
})

test('a challenge marker after the first 5,000 characters does not block a long real page', async () => {
	const late = `<html><head><title>Guide</title></head><body><p>${'Real content here. '.repeat(500)}</p><!-- cf-challenge --></body></html>`
	const r = rig({ 'https://late.example/': html(late) })
	const { result, outcome } = await r.web.read({ url: 'https://late.example/' })
	assert.equal(asResult(result).blocked, undefined)
	assert.equal(outcome.ok, true)
})

// 4. Pacing

test('searches go out one at a time', async () => {
	let active = 0
	let most = 0
	const s = server(async () => {
		active++
		most = Math.max(most, active)
		await sleepReal(15)
		active--
		return Response.json({ results: [hit('a')] })
	})
	const r = rig({}, { env: SEARCH, http: s.http })
	const answers = await Promise.all(['one', 'two', 'three'].map((q) => r.web.search({ query: q })))
	assert.equal(most, 1)
	assert.equal(s.urls.length, 3)
	assert.ok(answers.every((a) => a.outcome.ok))
})

test('there is a gap between the start of two searches', async () => {
	const starts: number[] = []
	const s = server(() => {
		starts.push(Date.now())
		return Response.json({ results: [hit('a')] })
	})
	const r = rig({}, { env: { ...SEARCH, SEARCH_GAP_MS: '80' }, http: s.http })
	await Promise.all(['one', 'two', 'three'].map((q) => r.web.search({ query: q })))
	assert.equal(starts.length, 3)
	assert.ok((starts[1] ?? 0) - (starts[0] ?? 0) >= 75, 'second waited for the gap')
	assert.ok((starts[2] ?? 0) - (starts[1] ?? 0) >= 75, 'third waited for the gap')
})

test('identical searches in flight at once share one answer', async () => {
	const s = server(async () => {
		await sleepReal(20)
		return Response.json({ results: [hit('a')] })
	})
	const r = rig({}, { env: SEARCH, http: s.http })
	const [a, b, c] = await Promise.all([
		r.web.search({ query: 'Acme Denmark' }),
		r.web.search({ query: 'acme denmark ' }),
		r.web.search({ query: 'acme denmark' }),
	])
	assert.equal(s.urls.length, 1)
	assert.deepEqual(a.result, b.result)
	assert.deepEqual(a.result, c.result)
})

test('a repeat search within 15 minutes comes from memory with its original fetched_on', async () => {
	const s = server(() => Response.json({ results: [hit('a')] }))
	const r = rig({}, { env: SEARCH, http: s.http })
	const first = await r.web.search({ query: 'acme' })
	const firstOn = asResult(first.result).fetched_on
	assert.equal(firstOn, '2026-12-01T10:00:00.000Z')
	r.clock.now += 14 * 60_000
	const again = await r.web.search({ query: 'acme' })
	assert.equal(s.urls.length, 1)
	assert.equal(asResult(again.result).from_memory, true)
	assert.equal(asResult(again.result).fetched_on, firstOn)
	const row = (asResult(again.result).results as Result[])[0]
	assert.equal(row?.fetched_on, firstOn)
	assert.equal(again.outcome.cached, true)
	assert.equal(again.outcome.ok, true)
	// A changed question is a new search.
	await r.web.search({ query: 'acme', limit: 5 })
	assert.equal(s.urls.length, 2)
	// After the memory time it is asked again, and the date is new.
	r.clock.now += 2 * 60_000
	const fresh = await r.web.search({ query: 'acme' })
	assert.equal(s.urls.length, 3)
	assert.equal(asResult(fresh.result).from_memory, undefined)
	assert.notEqual(asResult(fresh.result).fetched_on, firstOn)
})

test('what a caller changes in an answer does not change the memory', async () => {
	const s = server(() => Response.json({ results: [hit('a')] }))
	const r = rig({}, { env: SEARCH, http: s.http })
	const first = await r.web.search({ query: 'acme' })
	;(asResult(first.result).results as Result[]).length = 0
	const again = await r.web.search({ query: 'acme' })
	assert.equal((asResult(again.result).results as Result[]).length, 1)
})

test('failed, blocked, empty and social searches are not kept in memory', async () => {
	const answers: Record<string, unknown>[] = [
		{ results: [], unresponsive_engines: [['bing', 'timeout']] },
		{ results: [], unresponsive_engines: [['ddg', 'CAPTCHA']] },
		{ results: [] },
		{ results: [{ title: 'Jane', url: 'https://www.linkedin.com/in/jane', content: 'x' }] },
	]
	for (const answer of answers) {
		const s = server(() => Response.json(answer))
		const r = rig({}, { env: SEARCH, http: s.http })
		await r.web.search({ query: 'jane' })
		const again = await r.web.search({ query: 'jane' })
		assert.equal(asResult(again.result).from_memory, undefined, JSON.stringify(answer))
		assert.ok(s.urls.length >= 2, JSON.stringify(answer))
	}
	// A search that asks for LinkedIn pages by name is not kept either.
	const s = server(() => Response.json({ results: [hit('a')] }))
	const r = rig({}, { env: SEARCH, http: s.http })
	await r.web.search({ query: 'jane', sites: ['linkedin.com'] })
	await r.web.search({ query: 'jane', sites: ['linkedin.com'] })
	assert.equal(s.urls.length, 2)
})

test('the memory has a size cap and the oldest search goes first, and it can be switched off', async () => {
	const m = new SearchMemory<string>(60_000, 2)
	m.set('a', 'A', 0)
	m.set('b', 'B', 1)
	m.set('c', 'C', 2)
	assert.equal(m.size, 2)
	assert.equal(m.get('a', 3), undefined)
	assert.equal(m.get('c', 3), 'C')
	assert.equal(m.get('c', 60_002), undefined)
	const off = new SearchMemory<string>(0, 5)
	off.set('a', 'A', 0)
	assert.equal(off.size, 0)

	const s = server(() => Response.json({ results: [hit('a')] }))
	const r = rig({}, { env: { ...SEARCH, SEARCH_MEMORY_MINUTES: '0' }, http: s.http })
	await r.web.search({ query: 'acme' })
	await r.web.search({ query: 'acme' })
	assert.equal(s.urls.length, 2)
	const capped = rig({}, { env: { ...SEARCH, SEARCH_MEMORY_MAX: '2' }, http: s.http })
	for (const q of ['a', 'b', 'c']) await capped.web.search({ query: q })
	const before = s.urls.length
	await capped.web.search({ query: 'c' })
	await capped.web.search({ query: 'a' })
	assert.equal(s.urls.length, before + 1, 'c is still remembered, a was pushed out')
})

test('when the line is full the answer is busy at once, and the others still finish', async () => {
	let release: () => void = () => {}
	const hold = new Promise<void>((resolve) => {
		release = resolve
	})
	const s = server(async () => {
		await hold
		return Response.json({ results: [hit('a')] })
	})
	const r = rig({}, { env: { ...SEARCH, SEARCH_QUEUE_MAX: '1' }, http: s.http })
	const first = r.web.search({ query: 'one' })
	await tick()
	const second = r.web.search({ query: 'two' })
	await tick()
	const started = Date.now()
	await assert.rejects(
		() => r.web.search({ query: 'three' }),
		(err) => failureReason(err) === 'busy' && /busy/i.test((err as Error).message),
	)
	assert.ok(Date.now() - started < 100, 'busy is answered at once, not after a wait')
	release()
	assert.equal((await first).outcome.ok, true)
	assert.equal((await second).outcome.ok, true)
	assert.equal(s.urls.length, 2)
})

test('a call answers inside its time limit even when queued, with busy or a timeout', async () => {
	let release: () => void = () => {}
	const hold = new Promise<void>((resolve) => {
		release = resolve
	})
	const s = server(async () => {
		await hold
		return Response.json({ results: [hit('a')] })
	})
	const r = rig({}, { env: { ...SEARCH, CALL_BUDGET_MS: '1000' }, http: s.http })
	const startedAt = Date.now()
	const first = r.web.search({ query: 'one' }).then(
		() => 'answered',
		(err) => failureReason(err),
	)
	await tick()
	const second = r.web.search({ query: 'two' }).then(
		() => 'answered',
		(err) => failureReason(err),
	)
	assert.equal(await second, 'busy')
	assert.ok(Date.now() - startedAt < 1000, 'the queued call gave up before its limit')
	assert.equal(await first, 'timeout')
	assert.ok(Date.now() - startedAt < 1500, 'the running call also answered at its limit')
	release()
})

// 5. One retry

test('a read answered 429 with Retry-After is retried once after that wait', async () => {
	let n = 0
	const r = rig({
		'https://shop.example/item': () =>
			++n === 1 ? { status: 429, headers: { 'retry-after': '2' } } : html(ARTICLE),
	})
	const { result, outcome } = await r.web.read({ url: 'https://shop.example/item' })
	assert.equal(n, 2)
	assert.deepEqual(r.waits, [2000])
	assert.equal(asResult(result).blocked, undefined)
	assert.equal(outcome.ok, true)
})

test('a 503 is retried once after the default wait, and a second 503 is a plain failure', async () => {
	let n = 0
	const flaky = rig({
		'https://shop.example/a': () => (++n === 1 ? { status: 503 } : html(ARTICLE)),
	})
	assert.equal((await flaky.web.read({ url: 'https://shop.example/a' })).outcome.ok, true)
	assert.deepEqual(flaky.waits, [1000])

	let m = 0
	const down = rig({
		'https://shop.example/b': () => {
			m++
			return { status: 503 }
		},
	})
	const { events, call } = withTools(down)
	await assert.rejects(() => call('web_read', { url: 'https://shop.example/b' }), /answered 503/)
	assert.equal(m, 2)
	assert.equal(events[0]?.outcome.blocked, false)
	assert.equal(events[0]?.outcome.reason, 'http_error')
})

test('a read that stays 429 after the retry is blocked as rate_limit', async () => {
	let n = 0
	const r = rig({
		'https://shop.example/item': () => {
			n++
			return { status: 429 }
		},
	})
	const { result, outcome } = await r.web.read({ url: 'https://shop.example/item' })
	assert.equal(n, 2)
	assert.equal(asResult(result).blocked, true)
	assert.equal(outcome.reason, 'rate_limit')
})

test('a block (401, 403) and a Retry-After that is too long are never retried', async () => {
	let denied = 0
	let patient = 0
	const r = rig({
		'https://shop.example/denied': () => {
			denied++
			return { status: 403 }
		},
		'https://shop.example/patient': () => {
			patient++
			return { status: 429, headers: { 'retry-after': '120' } }
		},
	})
	const a = await r.web.read({ url: 'https://shop.example/denied' })
	const b = await r.web.read({ url: 'https://shop.example/patient' })
	assert.equal(denied, 1)
	assert.equal(patient, 1)
	assert.equal(asResult(a.result).blocked, true)
	assert.equal(asResult(b.result).blocked, true)
	assert.deepEqual(r.waits, [])
})

test('a read that timed out once and then works is answered normally', async () => {
	let n = 0
	const r = rig({
		'https://slow.example/': () => {
			if (++n === 1) throw new ReasonError('The site took too long to answer', 'timeout')
			return html(ARTICLE)
		},
	})
	const { outcome } = await r.web.read({ url: 'https://slow.example/' })
	assert.equal(n, 2)
	assert.equal(outcome.ok, true)
})

test('LinkedIn and Facebook are never retried', async () => {
	let n = 0
	const r = rig({
		'https://www.linkedin.com/in/jane': () => {
			n++
			return { status: 429 }
		},
	})
	const { result } = await r.web.read({ url: 'https://www.linkedin.com/in/jane' })
	assert.equal(n, 1)
	assert.equal(asResult(result).blocked, true)
	assert.deepEqual(r.waits, [])
})

test('the search server is retried once on 429 or 503 and honours Retry-After', async () => {
	const ok = server((call) =>
		call === 1
			? new Response('slow down', { status: 429, headers: { 'retry-after': '3' } })
			: Response.json({ results: [hit('a')] }),
	)
	const r = rig({}, { env: SEARCH, http: ok.http })
	assert.equal((await r.web.search({ query: 'x' })).outcome.ok, true)
	assert.equal(ok.urls.length, 2)
	assert.deepEqual(r.waits, [3000])

	const stuck = server(() => new Response('no', { status: 429 }))
	const q = rig({}, { env: SEARCH, http: stuck.http })
	const w = withTools(q)
	await assert.rejects(() => w.call('web_search', { query: 'x' }), /answered 429/)
	assert.equal(stuck.urls.length, 2)
	assert.equal(w.events[0]?.outcome.reason, 'rate_limit')
	assert.equal(w.events[0]?.outcome.blocked, false)
})

test('Retry-After reads seconds and dates', () => {
	assert.equal(retryAfterMs('7'), 7000)
	assert.equal(
		retryAfterMs('Wed, 01 Dec 2026 10:00:10 GMT', Date.parse('2026-12-01T10:00:00Z')),
		10_000,
	)
	assert.equal(retryAfterMs('soon'), undefined)
	assert.equal(retryAfterMs(undefined), undefined)
})

// 6. One robots.txt fetch per site

test('reads of one site that start together share one robots.txt fetch', async () => {
	const r = rig({
		'https://one.example/a': html(ARTICLE),
		'https://one.example/b': html(ARTICLE),
		'https://one.example/c': html(ARTICLE),
		'https://one.example/d': html(ARTICLE),
	})
	const answers = await Promise.all(
		['a', 'b', 'c', 'd'].map((p) => r.web.read({ url: `https://one.example/${p}` })),
	)
	assert.equal(r.seen.filter((q) => q.url.pathname === '/robots.txt').length, 1)
	assert.ok(answers.every((a) => a.outcome.ok))
})

test('a robots.txt that does not answer is a timeout for the read, not a blocked site', async () => {
	const r = rig({
		'https://down.example/robots.txt': { status: 503 },
		'https://down.example/a': html(ARTICLE),
		'https://gone.example/robots.txt': () => {
			throw new ReasonError('The site took too long to answer', 'timeout')
		},
		'https://gone.example/a': html(ARTICLE),
	})
	const { events, call } = withTools(r)
	await assert.rejects(() => call('web_read', { url: 'https://down.example/a' }), /robots\.txt/)
	await assert.rejects(() =>
		call('web_extract', { url: 'https://gone.example/a', fields: ['name'] }),
	)
	assert.deepEqual(
		events.map((e) => [e.outcome.ok, e.outcome.blocked, e.outcome.reason]),
		[
			[false, false, 'timeout'],
			[false, false, 'timeout'],
		],
	)
	assert.equal(
		r.seen.some((q) => q.url.pathname === '/a'),
		false,
		'the page is not read without its rules',
	)
	// The failure is remembered for a minute, so the next read does not ask again.
	const asked = r.seen.filter((q) => q.url.pathname === '/robots.txt').length
	await assert.rejects(() => call('web_read', { url: 'https://down.example/a' }))
	assert.equal(r.seen.filter((q) => q.url.pathname === '/robots.txt').length, asked)
	r.clock.now += 61_000
	await assert.rejects(() => call('web_read', { url: 'https://down.example/a' }))
	assert.ok(r.seen.filter((q) => q.url.pathname === '/robots.txt').length > asked)
})

// 7. Reads are paced per site, and repeats are counted

test('reads of one site go out one at a time, and another site is not held up', async () => {
	let active = 0
	let most = 0
	let otherStarted = false
	let release: () => void = () => {}
	const hold = new Promise<void>((resolve) => {
		release = resolve
	})
	const page = async () => {
		active++
		most = Math.max(most, active)
		await sleepReal(15)
		active--
		return html(ARTICLE)
	}
	const r = rig({
		'https://same.example/a': page,
		'https://same.example/b': page,
		'https://elsewhere.example/': async () => {
			otherStarted = true
			await hold
			return html(ARTICLE)
		},
	})
	const a = r.web.read({ url: 'https://same.example/a' })
	await tick()
	const other = r.web.read({ url: 'https://elsewhere.example/' })
	await tick()
	assert.equal(otherStarted, true, 'a read of another site does not wait')
	const b = r.web.read({ url: 'https://same.example/b' })
	const [first, second] = await Promise.all([a, b])
	release()
	assert.equal(most, 1, 'one read in flight to a site')
	assert.equal(first.outcome.ok, true)
	assert.equal(second.outcome.ok, true)
	await other
})

test('there is a gap between the starts of two reads of one site', async () => {
	const starts: number[] = []
	const page = () => {
		starts.push(Date.now())
		return html(ARTICLE)
	}
	const r = rig(
		{
			'https://gap.example/a': page,
			'https://gap.example/b': page,
			'https://gap.example/c': page,
		},
		{ env: { READ_GAP_MS: '80' } },
	)
	await Promise.all(['a', 'b', 'c'].map((p) => r.web.read({ url: `https://gap.example/${p}` })))
	assert.equal(starts.length, 3)
	assert.ok((starts[1] ?? 0) - (starts[0] ?? 0) >= 75, 'second waited for the gap')
	assert.ok((starts[2] ?? 0) - (starts[1] ?? 0) >= 75, 'third waited for the gap')
})

test('when a site has a full line of waiting reads, the answer is busy at once', async () => {
	let release: () => void = () => {}
	const hold = new Promise<void>((resolve) => {
		release = resolve
	})
	const r = rig(
		{
			'https://line.example/a': async () => {
				await hold
				return html(ARTICLE)
			},
			'https://line.example/b': async () => {
				await hold
				return html(ARTICLE)
			},
			'https://line.example/c': html(ARTICLE),
		},
		{ env: { READ_QUEUE_MAX: '1' } },
	)
	const one = r.web.read({ url: 'https://line.example/a' })
	await tick()
	const two = r.web.read({ url: 'https://line.example/b' })
	await tick()
	const started = Date.now()
	await assert.rejects(
		() => r.web.read({ url: 'https://line.example/c' }),
		(err) => failureReason(err) === 'busy' && /site is busy/i.test((err as Error).message),
	)
	assert.ok(Date.now() - started < 100, 'busy is answered at once, not after a wait')
	release()
	assert.equal((await one).outcome.ok, true)
	assert.equal((await two).outcome.ok, true)
})

test('a read that cannot get its turn inside the call limit answers busy', async () => {
	let release: () => void = () => {}
	const hold = new Promise<void>((resolve) => {
		release = resolve
	})
	const r = rig(
		{
			'https://slow.example/a': async () => {
				await hold
				return html(ARTICLE)
			},
			'https://slow.example/b': html(ARTICLE),
		},
		{ env: { CALL_BUDGET_MS: '1000' } },
	)
	const started = Date.now()
	const one = r.web.read({ url: 'https://slow.example/a' })
	await tick()
	const two = r.web.read({ url: 'https://slow.example/b' }).then(
		() => 'answered',
		(err) => failureReason(err),
	)
	assert.equal(await two, 'busy')
	assert.ok(Date.now() - started < 1000, 'the queued read gave up before its limit')
	release()
	assert.equal((await one).outcome.ok, true)
})

test('a repeat read within 10 minutes carries repeat true, and the event never carries the address', async () => {
	const r = rig({
		'https://news.example/story': html(ARTICLE),
		// The fake network matches the whole address, fragment included, though the fragment is
		// never sent on a real request.
		'https://news.example/story#top': html(ARTICLE),
		'https://news.example/other': html(ARTICLE),
	})
	const { events, call } = withTools(r)
	await call('web_read', { url: 'https://news.example/story' })
	r.clock.now += 5 * 60_000
	await call('web_read', { url: 'https://news.example/story#top' })
	await call('web_read', { url: 'https://news.example/other' })
	r.clock.now += 11 * 60_000
	await call('web_read', { url: 'https://news.example/story' })
	assert.deepEqual(
		events.map((e) => e.outcome.repeat),
		[false, true, false, false],
	)
	const sent = events.map((e) => JSON.stringify(eventProperties(e.outcome, e.ids)))
	assert.equal(
		sent.some((props) => /news\.example|story/.test(props)),
		false,
		'never an address or page text',
	)
	assert.equal(Object.hasOwn(eventProperties(events[0]?.outcome as Outcome, {}), 'repeat'), true)
})

test('the repeat count keeps only the newest addresses and forgets the window', () => {
	let now = 0
	const history = new ReadHistory(60_000, 2, () => now)
	assert.equal(history.note('a'), false)
	assert.equal(history.note('b'), false)
	assert.equal(history.note('c'), false)
	assert.equal(history.size, 2)
	assert.equal(history.note('a'), false, 'a was pushed out by the newer addresses')
	now += 61_000
	assert.equal(history.note('b'), false, 'the window has passed')
	assert.equal(history.count('b'), 1)
})
