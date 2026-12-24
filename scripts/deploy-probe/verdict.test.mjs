import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	COUNTED_PATH,
	classify,
	createFlipTracker,
	longestFailureStreakMs,
	summarize,
	toCsv,
} from './verdict.mjs'

const SHA = 'abc123def'
const DOMAINS = ['https://a.example', 'https://b.example']

function row(domain, sentMs, outcome = 'ok', commit = '', extra = {}) {
	return {
		sentMs,
		domain,
		path: COUNTED_PATH,
		status: outcome === 'ok' ? 200 : 503,
		outcome,
		latency_ms: 20,
		commit,
		via_cf: false,
		...extra,
	}
}

/** Build the rows and trackers a run would have produced: old commit, then new from flipAt. */
function run({ failures = [], flipAt = 1000, start = 0, end = 2000, firstCommit } = {}) {
	const rows = []
	const trackers = {}
	for (const d of DOMAINS) {
		trackers[d] = createFlipTracker(SHA)
		for (let t = start; t <= end; t += 250) {
			const commit =
				firstCommit !== undefined && t === start ? firstCommit : t >= flipAt ? SHA : 'old000'
			const failed = failures.includes(`${d}@${t}`)
			rows.push(row(d, t, failed ? 'http_error' : 'ok', failed ? '' : commit))
			if (!failed) trackers[d].observe(t, commit)
		}
	}
	return { rows, trackers }
}

test('classify: 2xx is ok, other statuses are http_error, 429 is throttled', () => {
	assert.equal(classify({ status: 200, error: null, latencyMs: 30 }), 'ok')
	assert.equal(classify({ status: 502, error: null, latencyMs: 30 }), 'http_error')
	assert.equal(classify({ status: 401, error: null, latencyMs: 30 }), 'http_error')
	assert.equal(classify({ status: 429, error: null, latencyMs: 30 }), 'throttled')
})

test('classify: a connection error, an abort and a slow answer are failures', () => {
	assert.equal(classify({ status: 0, error: 'conn_error', latencyMs: 5 }), 'conn_error')
	assert.equal(classify({ status: 0, error: 'timeout', latencyMs: 2001 }), 'timeout')
	assert.equal(classify({ status: 200, error: null, latencyMs: 2000 }), 'timeout')
})

test('green: no failures and the new commit seen on both domains', () => {
	const { rows, trackers } = run()
	const s = summarize({ runKind: 'deploy', sha: SHA, domains: DOMAINS, rows, trackers })
	assert.equal(s.verdict, 'green')
	assert.equal(s.domains[DOMAINS[0]].failures, 0)
	assert.ok(s.domains[DOMAINS[0]].first_seen_new_commit_ts)
})

test('red: one failure on one domain is enough', () => {
	const { rows, trackers } = run({ failures: [`${DOMAINS[1]}@750`] })
	const s = summarize({ runKind: 'deploy', sha: SHA, domains: DOMAINS, rows, trackers })
	assert.equal(s.verdict, 'red')
	assert.equal(s.domains[DOMAINS[0]].failures, 0)
	assert.equal(s.domains[DOMAINS[1]].failures, 1)
})

test('red: throttled answers count as failures and are labelled', () => {
	const { rows, trackers } = run()
	rows.find((r) => r.domain === DOMAINS[0] && r.sentMs === 500).outcome = 'throttled'
	const s = summarize({ runKind: 'deploy', sha: SHA, domains: DOMAINS, rows, trackers })
	assert.equal(s.verdict, 'red')
	assert.equal(s.domains[DOMAINS[0]].throttled, 1)
})

test('inconclusive: the new commit never showed up', () => {
	const { rows, trackers } = run({ flipAt: 99999 })
	const s = summarize({ runKind: 'deploy', sha: SHA, domains: DOMAINS, rows, trackers })
	assert.equal(s.verdict, 'inconclusive')
	assert.match(s.reasons[0], /not seen/)
})

test('inconclusive: the very first answer already carries the run sha (started late)', () => {
	const { rows, trackers } = run({ flipAt: 0 })
	const s = summarize({ runKind: 'deploy', sha: SHA, domains: DOMAINS, rows, trackers })
	assert.equal(s.verdict, 'inconclusive')
	assert.match(s.reasons[0], /started late/)
})

test('inconclusive, not red: every request failed, so the probe never reached the app', () => {
	const rows = DOMAINS.flatMap((d) => [row(d, 0, 'http_error'), row(d, 250, 'http_error')])
	const trackers = Object.fromEntries(DOMAINS.map((d) => [d, createFlipTracker(SHA)]))
	const s = summarize({ runKind: 'deploy', sha: SHA, domains: DOMAINS, rows, trackers })
	assert.equal(s.verdict, 'inconclusive')
	assert.match(s.reasons[0], /could not reach/)
})

test('the old copy without the commit header is a valid baseline: the flip is the header appearing', () => {
	const t = createFlipTracker(SHA)
	t.observe(0, '')
	t.observe(250, '')
	assert.equal(t.flipTs, null)
	t.observe(500, SHA)
	assert.equal(t.flipTs, 500)
	assert.equal(t.late, false)
})

test('a later commit counts as the flip too, and a short sha matches a long one', () => {
	const later = createFlipTracker(SHA)
	later.observe(0, 'old000')
	later.observe(250, 'newer999')
	assert.equal(later.flipTs, 250)
	const short = createFlipTracker('abc123def4567890')
	short.observe(0, 'old000')
	short.observe(250, 'abc123def')
	assert.equal(short.flipTs, 250)
})

test('context rows on /api/ready never change the verdict', () => {
	const { rows, trackers } = run()
	rows.push(row(DOMAINS[0], 600, 'http_error', '', { path: '/api/ready' }))
	const s = summarize({ runKind: 'deploy', sha: SHA, domains: DOMAINS, rows, trackers })
	assert.equal(s.verdict, 'green')
})

test('longest failure streak: from the first failure to the next good answer', () => {
	const rows = [
		row('d', 0),
		row('d', 250, 'conn_error'),
		row('d', 500, 'conn_error'),
		row('d', 750, 'timeout'),
		row('d', 1000),
		row('d', 1250, 'conn_error'),
		row('d', 1500),
	]
	assert.equal(longestFailureStreakMs(rows), 750)
	assert.equal(longestFailureStreakMs([row('d', 0)]), 0)
	assert.equal(longestFailureStreakMs([row('d', 0), row('d', 250, 'conn_error')]), 250)
})

test('csv has the spec columns, one row per request, oldest first', () => {
	const csv = toCsv([row('d', 500), row('d', 0, 'timeout')], 'deploy')
		.trim()
		.split('\n')
	assert.equal(csv[0], 'ts_utc,domain,path,status,outcome,latency_ms,commit,via_cf,run_kind')
	assert.equal(csv.length, 3)
	assert.match(csv[1], /^1970-01-01T00:00:00.000Z,d,.*timeout.*deploy$/)
})
